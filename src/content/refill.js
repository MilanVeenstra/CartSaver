/*
 * Puts saved articles back into the Cardmarket cart.
 *
 * Runs inside a cardmarket.com tab (so requests use the user's own session),
 * one article at a time with a pause in between, and stops at the first sign
 * that Cardmarket wants us to slow down or shows a security check. Progress is
 * written to chrome.storage so the popup and widget can follow along.
 *
 * Only one tab runs a refill at a time: the runner holds a Web Lock for the
 * whole job. The lock disappears with the tab, so a closed tab never leaves a
 * job "running" for others; such a job shows as interrupted and can continue.
 */
(function (root) {
  'use strict';

  const CMCS = (root.CMCS = root.CMCS || {});
  const { cm, store } = CMCS;

  const RUNNER_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const LOCK_NAME = 'cmcs.refill';
  const MAX_RETRY_AFTER_S = 60;
  /** A token is looked up again at most this often per job (each lookup may fetch pages). */
  const MAX_TOKEN_REFRESHES = 3;

  /** Copies sent one by one at most, for one article. */
  const MAX_SINGLES = 40;

  const humanGuard = (options) => (CMCS.human ? CMCS.human.guard(options) : (url, send) => send());

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A cart page of another account than the one the list belongs to must never change the list. */
  const otherAccount = (meta, username) => Boolean(meta.account && username && username !== meta.account);

  let running = false;

  // ---------------------------------------------------------------------------
  // Lock and ownership
  // ---------------------------------------------------------------------------

  const locks = () => (root.navigator && root.navigator.locks) || null;

  /** Is a refill running in any Cardmarket tab of this browser right now? */
  async function lockHeld() {
    if (running) return true;
    const api = locks();
    if (!api || !api.query) return false;
    const { held = [] } = await api.query();
    return held.some((lock) => lock.name === LOCK_NAME);
  }

  /**
   * Run `fn` while holding the refill lock. Resolves to false, without running
   * it, when another tab holds the lock.
   */
  async function withLock(fn) {
    const api = locks();
    if (!api) {
      if (running) return false;
      await fn();
      return true;
    }
    return api.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await fn();
      return true;
    });
  }

  /** Try to take ownership of a pending job. Resolves to the job or null. */
  async function claim(jobId) {
    const claimed = await store.updateJob((job) => {
      if (!job || job.id !== jobId || !store.isJobActive(job) || job.state !== 'pending') return undefined;
      return { ...job, state: 'running', runner: RUNNER_ID, startedAt: Date.now(), heartbeatAt: Date.now() };
    });
    const job = await store.getJob();
    return claimed && job && job.runner === RUNNER_ID ? job : null;
  }

  /** Take the lock, claim the job and run it. Resolves once it started (or could not). */
  function launch(jobId) {
    return new Promise((resolve) => {
      withLock(async () => {
        const job = await claim(jobId);
        resolve(job ? { ok: true, jobId } : { ok: false, error: 'busy' });
        if (job) await run(job);
      })
        .then((gotLock) => {
          if (!gotLock) resolve({ ok: false, error: 'busy' });
        })
        .catch((err) => resolve({ ok: false, error: err.message || 'unknown' }));
    });
  }

  /** Start re-adding `articleIds` from this tab. */
  async function start(articleIds) {
    if (!articleIds.length) return { ok: false, error: 'nothing' };
    if (otherAccount(await store.getMeta(), cm.readUsername(document))) return { ok: false, error: 'other_account' };
    if (await lockHeld()) return { ok: false, error: 'busy' };
    const current = await store.getJob();
    // A queued job is about to be picked up somewhere. A "running" one without
    // a lock holder is dead (its tab closed) and may be replaced.
    if (current && current.state === 'pending' && store.isJobActive(current)) return { ok: false, error: 'busy' };
    const loc = cm.parseLocation(location.href);
    const job = store.newJob(articleIds, loc.lang);
    await store.setJob(job);
    return launch(job.id);
  }

  let waitingForVisible = false;

  /**
   * Pick up a job the popup queued for "whichever Cardmarket tab loads next":
   * only in a tab you can see, that is signed in (so never a security-check or
   * login page). A hidden tab tries again when it comes to the front.
   */
  async function resumePending() {
    const job = await store.getJob();
    // "Undo" asked from the popup while no Cardmarket tab was open.
    if (job && job.undoRequested && job.finishedAt && !job.undone && document.visibilityState === 'visible' && cm.isSignedIn(document)) {
      await store.updateJob((current) => (current && current.id === job.id ? { ...current, undoRequested: false } : undefined));
      const result = await undo(job.id);
      await store.updateJob((current) =>
        current && current.id === job.id ? { ...current, undoResult: result, acknowledged: Boolean(result.ok) } : undefined,
      );
      if (result.ok && result.removed && cm.parseLocation(location.href).isCart) setTimeout(() => location.reload(), 1200);
      return result.ok;
    }
    if (!job || job.state !== 'pending' || !store.isJobActive(job)) return false;
    if (document.visibilityState !== 'visible') {
      if (!waitingForVisible) {
        waitingForVisible = true;
        document.addEventListener('visibilitychange', function onVisible() {
          if (document.visibilityState !== 'visible') return;
          document.removeEventListener('visibilitychange', onVisible);
          waitingForVisible = false;
          resumePending();
        });
      }
      return false;
    }
    if (!cm.isSignedIn(document)) {
      // Cardmarket's login form: say so instead of letting the job time out silently.
      if (cm.looksLikeLoginPage(document)) {
        await store.updateJob((current) =>
          current && current.id === job.id && current.state === 'pending'
            ? { ...current, state: 'error', error: 'logged_out', finishedAt: Date.now() }
            : undefined,
        );
      }
      return false;
    }
    const result = await launch(job.id);
    return result.ok;
  }

  async function cancel() {
    await store.updateJob((job) => (job && store.isJobActive(job) ? { ...job, cancelRequested: true } : undefined));
  }

  async function patchJob(patch) {
    await store.updateJob((job) => (job && job.runner === RUNNER_ID ? { ...job, ...patch, heartbeatAt: Date.now() } : undefined));
  }

  /** Articles of a job that were never tried (the tab closed, or it stopped early). */
  function remainingIds(job, items) {
    const results = job.results || {};
    return (job.articleIds || []).filter(
      (id) => !results[id] && items[id] && items[id].status !== store.STATUS.IN_CART,
    );
  }

  /** Leaving the page halfway would interrupt the refill: let the browser ask first. */
  function onBeforeUnload(event) {
    event.preventDefault();
    event.returnValue = '';
  }

  // ---------------------------------------------------------------------------
  // The job
  // ---------------------------------------------------------------------------

  /** Run a request, waiting and retrying (twice) when Cardmarket says "too many requests". */
  async function withRateLimitRetry(send) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await send();
      } catch (err) {
        if (err.kind === 'rate_limited' && attempt < 2) {
          await sleep(Math.min(err.retryAfter || 10, MAX_RETRY_AFTER_S) * 1000);
          continue;
        }
        throw err;
      }
    }
    throw new cm.CardmarketError('rate_limited');
  }

  /**
   * Read the live cart of each game, refusing to go on when it cannot be read
   * in full, belongs to another account, or the session is gone.
   * Resolves to { amounts: Map(articleId → copies), token }.
   */
  async function readLiveCart(lang, games, meta, guard = (url, send) => send()) {
    const amounts = new Map();
    let token = null;
    // Cardmarket has one cart for all games: reading it once is enough.
    for (const game of [...games].slice(0, 1)) {
      const cart = await guard(cm.cartUrl(lang, game), () => cm.fetchCart(lang, game));
      // Only Cardmarket's own login form means "not logged in"; any other odd
      // page is reported as unexpected, with details for a bug report.
      if (!cart.signedIn) {
        throw new cm.CardmarketError(cart.loginPage ? 'logged_out' : 'unexpected_page', null, { detail: cart.detail });
      }
      if (!cart.trustworthy) {
        throw new cm.CardmarketError('cart_unreadable', null, { detail: [cart.untrusted, cart.detail].filter(Boolean).join(' · ') });
      }
      if (otherAccount(meta, cart.username)) {
        throw new cm.CardmarketError('other_account', null, { detail: `${cart.username} ≠ ${meta.account}` });
      }
      cart.items.forEach((item) => amounts.set(item.articleId, item.amount || 1));
      token = token || cart.token;
    }
    return { amounts, token };
  }

  async function run(job) {
    if (running) return;
    running = true;
    const heartbeat = setInterval(() => patchJob({}), 5000);
    window.addEventListener('beforeunload', onBeforeUnload);
    const lang = job.lang;
    const results = {};
    let added = 0;
    let failed = 0;
    let copies = null;
    let error = null;
    let errorDetail = null;
    let token = null;
    let tokenRefreshes = 0;

    /** Copies asked for per article, and how many were in the cart before. */
    const asked = new Map();
    let before = new Map();
    /** Cardmarket took one copy where more were sent: from then on one at a time. */
    let oneByOne = false;

    // Cloudflare's "are you human?": a window for you to answer it, then on we go.
    const guard = humanGuard({
      cancelled: async () => {
        const current = await store.getJob();
        return !current || current.runner !== RUNNER_ID || Boolean(current.cancelRequested);
      },
      onWait: (waiting) => patchJob({ waiting: waiting ? 'human' : null }),
    });
    let delayMs = store.DEFAULT_SETTINGS.delayMs;
    const pause = () => sleep(delayMs + Math.random() * 400);

    /** Another token than the refused one, from wherever it can be found. */
    const freshToken = async (item) => {
      const found = await cm.discoverToken({ lang, game: item.game, extraPages: [item.productUrl], exclude: token });
      return found.token;
    };

    /** One request, with a wait-and-retry when Cardmarket says "too many requests". */
    const addOnce = (item, amount) =>
      guard(cm.cartUrl(lang, item.game), () =>
        withRateLimitRetry(() => cm.addArticle({ lang, game: item.game, articleId: item.articleId, amount, token })),
      );

    /**
     * Add one article and handle a refusal sensibly:
     * - a refusal without a known reason may be an expired token → look up a
     *   fresh one and try once more (a few times per job at most);
     * - "sold" → give up on this one.
     */
    const addWithRetries = async (item, amount) => {
      let refreshedForItem = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await addOnce(item, amount);
        if (result.ok) return { ok: true, amount, message: result.message || '' };
        const reason = result.reason || cm.classifyRefusal(result.message);
        if (reason === 'unknown' && !refreshedForItem && tokenRefreshes < MAX_TOKEN_REFRESHES) {
          refreshedForItem = true;
          tokenRefreshes += 1;
          const fresh = await freshToken(item).catch(() => null);
          if (fresh && fresh !== token) {
            token = fresh;
            continue;
          }
        }
        return { ok: false, reason, message: result.message || '' };
      }
      return { ok: false, reason: 'unknown', message: '' };
    };

    /**
     * Add `amount` copies of one article. When the seller has fewer left, as
     * many as there are: after "not enough" for all of them, 8, 4, 2 and 1 at a
     * time (so any number is reached in a few requests, never one per copy).
     */
    const addCopies = async (item, amount) => {
      if (oneByOne && amount > 1) return addSteps(item, Array(Math.min(amount, MAX_SINGLES)).fill(1), amount);
      const all = await addWithRetries(item, amount);
      if (all.ok || all.reason !== 'amount' || amount < 2) return all;
      const steps = [];
      for (let step = 2 ** Math.floor(Math.log2(amount - 1)); step >= 1; step /= 2) steps.push(step);
      const some = await addSteps(item, steps, amount - 1);
      return some.ok ? { ...some, reason: 'amount', message: some.message || all.message } : { ...all, message: some.message || all.message };
    };

    /** Add copies in these steps, never more than `most`. A refused step is skipped; sold (or unclear) ends it. */
    const addSteps = async (item, steps, most) => {
      let got = 0;
      let refused = null;
      for (const step of steps) {
        if (got + step > most) continue;
        await pause();
        const result = await addWithRetries(item, step);
        if (result.ok) got += step;
        else {
          refused = result;
          if (result.reason !== 'amount' || step === 1) break;
        }
      }
      if (!got) return refused || { ok: false, reason: 'unknown', message: '' };
      return { ok: true, amount: got, message: refused ? refused.message : '', reason: refused ? refused.reason : null };
    };

    try {
      const [items, settings, meta] = await Promise.all([store.getItems(), store.getSettings(), store.getMeta()]);
      delayMs = settings.delayMs;
      const todo = job.articleIds.map((id) => items[id]).filter(Boolean);
      if (meta.addEndpoint) cm.endpointPreference.set(meta.addEndpoint);

      // Look at the live cart first: add only what is still missing (an
      // article already in it would get a higher quantity), and never act on
      // a cart page we cannot read in full.
      const live = await readLiveCart(lang, new Set(todo.map((item) => item.game)), meta, guard);
      token = live.token;
      before = live.amounts;
      let plan = [];
      for (const item of todo) {
        const wanted = item.wantedAmount || item.amount || 1;
        const amount = wanted - (live.amounts.get(item.articleId) || 0);
        if (amount > 0) {
          plan.push({ item, amount });
          asked.set(item.articleId, amount);
        }
      }

      // The token from the cart page just read is fresh; this page's may be hours old.
      token = token || (cm.isSignedIn(document) && cm.findToken(document)) || null;
      await patchJob({ total: plan.length });
      if (plan.length && !token) {
        // Current Cardmarket pages do not always print the token; look further.
        const first = plan[0].item;
        const found = await guard(cm.cartUrl(lang, first.game), () => cm.discoverToken({ lang, game: first.game, extraPages: [first.productUrl] }));
        if (!found.token) throw new cm.CardmarketError('no_token', null, { detail: found.detail });
        token = found.token;
      }

      /** Stop when the user pressed stop, or another tab took over (then without a word). */
      const shouldStop = async () => {
        const current = await store.getJob();
        if (!current || current.runner !== RUNNER_ID) return true;
        if (current.cancelRequested) {
          error = 'cancelled';
          return true;
        }
        return false;
      };
      let done = 0;
      let stopped = false;

      // Round 1: one request per seller that has several articles to go back.
      // Afterwards the cart tells what arrived; the rest goes one by one below.
      const sellerOf = ({ item }) => `${item.game}|${item.sellerId || item.sellerUrl || item.seller || item.articleId}`;
      const batches = [...store.groupBy(plan, sellerOf).values()].filter((group) => group.length > 1);
      if (batches.length) {
        for (let b = 0; b < batches.length && !stopped; b += 1) {
          stopped = await shouldStop();
          if (stopped) break;
          const group = batches[b];
          await patchJob({ currentName: group[0].item.seller || group[0].item.name });
          const sendBatch = () =>
            guard(cm.cartUrl(lang, group[0].item.game), () =>
              withRateLimitRetry(() =>
                cm.addArticles({
                  lang,
                  game: group[0].item.game,
                  articles: group.map(({ item, amount }) => ({ articleId: item.articleId, amount })),
                  token,
                }),
              ),
            );
          try {
            const answer = await sendBatch();
            // Refused without a reason: perhaps the token. Look for a fresh one once and send it again.
            if (!answer.ok && (answer.reason || cm.classifyRefusal(answer.message)) === 'unknown' && tokenRefreshes < MAX_TOKEN_REFRESHES) {
              tokenRefreshes += 1;
              const fresh = await freshToken(group[0].item).catch(() => null);
              if (fresh && fresh !== token) {
                token = fresh;
                await sleep(settings.delayMs);
                await sendBatch();
              }
            }
          } catch (err) {
            // An answer we do not understand: the one-by-one round finds out what is wrong.
            if (err.kind !== 'unexpected_response' && err.kind !== 'no_endpoint') throw err;
          }
          await sleep(settings.delayMs + Math.random() * 400);
        }
        const batched = new Set(batches.flat().map(({ item }) => item.articleId));
        const after = await readLiveCart(lang, new Set(plan.map(({ item }) => item.game)), meta, guard);
        const rest = [];
        for (const { item, amount } of plan) {
          const id = item.articleId;
          const wanted = (live.amounts.get(id) || 0) + amount;
          const now = after.amounts.get(id) || 0;
          if (batched.has(id) && now >= wanted) {
            results[id] = { ok: true, amount, message: '', batch: true, viaFavorite: Boolean(item.viaFavorite) };
            added += 1;
            done += 1;
          } else if (wanted - now > 0) {
            // Some copies went in, not all: Cardmarket may only take one per request.
            rest.push({ item, amount: wanted - now });
          } else {
            done += 1;
          }
        }
        plan = rest;
        await patchJob({ done, added, failed, results });
      }

      // Round 2: one article at a time.
      for (let i = 0; i < plan.length && !stopped; i += 1) {
        stopped = await shouldStop();
        if (stopped) break;
        const { item, amount } = plan[i];
        await patchJob({ currentName: item.name });
        const result = { ...(await addCopies(item, amount)), viaFavorite: Boolean(item.viaFavorite) };
        results[item.articleId] = result;
        if (result.ok) added += 1;
        else failed += 1;
        done += 1;
        await patchJob({ done, added, failed, results });
        if (i < plan.length - 1) await pause();
      }

      // Round 3: Cardmarket said yes to several copies, but fewer arrived.
      // The rest again, one copy at a time.
      const several = plan.filter(({ item, amount }) => amount > 1 && results[item.articleId] && results[item.articleId].ok && results[item.articleId].amount > 1);
      if (several.length && !stopped) {
        const after = await readLiveCart(lang, new Set(several.map(({ item }) => item.game)), meta, guard);
        oneByOne = true;
        for (const { item, amount } of several) {
          const id = item.articleId;
          const target = (before.get(id) || 0) + asked.get(id);
          const now = after.amounts.get(id) || 0;
          const said = target - amount + results[id].amount;
          if (now >= said || now === 0) continue;
          stopped = await shouldStop();
          if (stopped) break;
          await patchJob({ currentName: item.name });
          await pause();
          const more = await addCopies(item, said - now);
          if (!more.ok) results[id] = { ...results[id], reason: more.reason, message: more.message };
        }
      }
    } catch (err) {
      error = err.kind || 'unknown';
      errorDetail = err.detail || (err.kind ? null : String(err.message || err));
      console.warn('[Cart Saver] refill stopped:', err);
    } finally {
      // Whatever happened above: check the cart, update every status, release the job.
      try {
        const verified = await verify(job, results, lang, { asked, before });
        if (verified) ({ added, failed, copies } = verified);
      } catch (err) {
        console.warn('[Cart Saver] could not verify cart after refill:', err);
      }
      try {
        if (added > 0) {
          const addEndpoint = cm.endpointPreference.get();
          await store.updateMeta((meta) => (meta.addEndpoint === addEndpoint ? undefined : { ...meta, addEndpoint }));
        }
      } catch {
        // Only a preference.
      }
      clearInterval(heartbeat);
      window.removeEventListener('beforeunload', onBeforeUnload);
      await patchJob({
        state: error && error !== 'cancelled' ? 'error' : 'done',
        error,
        errorDetail,
        added,
        failed,
        ...(copies || {}),
        results,
        waiting: null,
        currentName: null,
        finishedAt: Date.now(),
      }).catch(() => {});
      running = false;
    }

    if (added > 0 && cm.parseLocation(location.href).isCart) {
      setTimeout(() => location.reload(), 1200);
    }
  }

  /**
   * Read the cart again and give every article of the job its real status.
   * What arrived is counted in copies: what the cart holds now, less what was
   * in it before (`before`), next to what was asked for (`asked`).
   * Resolves to { added, failed } (articles) and copies: { addedCopies, failedCopies }.
   */
  async function verify(job, results, lang, { asked = new Map(), before = new Map() } = {}) {
    const items = await store.getItems();
    const settings = await store.getSettings();
    const meta = await store.getMeta();
    const games = [...new Set(job.articleIds.map((id) => items[id] && items[id].game).filter(Boolean))];
    const inCart = new Map();
    const readGames = new Set();
    // One cart for all games: one reading covers every game of the job.
    for (const game of games.slice(0, 1)) {
      const cart = await cm.fetchCart(lang, game);
      // Another account's cart says nothing about this list (and must not end up in it).
      if (!cart.signedIn || otherAccount(meta, cart.username)) continue;
      games.forEach((g) => readGames.add(g));
      cart.items.forEach((item) => inCart.set(item.articleId, item.amount || 1));
      await store.syncCart(cart.items, { addNew: settings.autoTrack, markMissing: cart.trustworthy });
      await store.updateMeta((meta) => ({
        ...meta,
        cartSync: { at: Date.now(), headerCount: cart.headerCount },
      }));
    }

    const now = Date.now();
    const patches = {};
    const favoritePatches = {};
    const dropped = [];
    const replaced = [];
    let added = 0;
    let failed = 0;
    let addedCopies = 0;
    let failedCopies = 0;
    for (const [id, wanted] of asked) {
      const read = items[id] && readGames.has(items[id].game);
      const arrived = read ? Math.max(0, (inCart.get(id) || 0) - (before.get(id) || 0)) : results[id] && results[id].ok ? results[id].amount || 1 : 0;
      // Stopped halfway, but some of it did go in (a batch): that counts, also for undo.
      if (!results[id] && arrived) results[id] = { ok: true, message: '', viaFavorite: Boolean(items[id].viaFavorite) };
      if (!results[id]) continue;
      if (read && arrived) results[id].ok = true;
      if (results[id].ok) results[id].amount = arrived || results[id].amount || 1;
      results[id].short = Math.max(0, wanted - arrived);
      if (results[id].ok && results[id].short && !results[id].reason) results[id].reason = 'amount';
      addedCopies += arrived;
      failedCopies += results[id].short;
    }
    // Did Cardmarket accept anything in this job? If it refused everything, the
    // trouble is general (session, token, a new check), not these articles.
    const jobHadSuccess = Object.values(results).some((result) => result.ok);
    for (const [id, result] of Object.entries(results)) {
      const prev = items[id] || {};
      const lastAttempt = { at: now, ok: result.ok, message: result.message, reason: result.reason || null, jobHadSuccess };
      if (result.ok && !readGames.has(prev.game)) {
        // Could not look: believe Cardmarket's "added".
        added += 1;
        patches[id] = { lastAttempt };
        continue;
      }
      if (inCart.has(id) && result.ok) {
        added += 1;
        // Fewer copies than wanted: it stays "partly", and says why.
        patches[id] = { lastAttempt: result.short ? { ...lastAttempt, ok: false } : { ...lastAttempt, ok: true }, replaces: null };
        favoritePatches[id] = { unavailable: false, unavailableMessage: null };
        // A replacement that made it: the sold original leaves the list.
        if (prev.replaces && prev.replaces !== id) replaced.push(prev.replaces);
        continue;
      }
      if (inCart.has(id)) {
        // Extra copies of an article that is partly in the cart were refused:
        // it stays "partly", with Cardmarket's message.
        failed += 1;
        patches[id] = { lastAttempt: { ...lastAttempt, message: result.message || CMCS.t('refusedUnknown') }, replaces: null };
        continue;
      }
      failed += 1;
      if (result.ok) {
        patches[id] = {
          status: store.STATUS.MISSING,
          lastAttempt: { ...lastAttempt, ok: false, message: CMCS.t('addedButNotInCart') },
        };
        continue;
      }
      // Only a clear "sold" (or no copies left at all) means gone. A refusal
      // without a known reason keeps the article missing, with the message;
      // the second one in a row counts as gone too — but only when Cardmarket
      // accepted other articles meanwhile, so a general failure (everything
      // refused) never writes the whole list off.
      const repeated = prev.lastAttempt && !prev.lastAttempt.ok && prev.lastAttempt.reason === 'unknown';
      const singledOut = jobHadSuccess || Boolean(prev.lastAttempt && prev.lastAttempt.jobHadSuccess);
      const gone =
        result.reason === 'sold' ||
        result.reason === 'amount' ||
        (result.reason === 'unknown' && singledOut && (repeated || prev.status === store.STATUS.UNAVAILABLE));
      const message = result.message || CMCS.t(gone ? 'notAvailableAnymore' : 'refusedUnknown');
      if (gone) favoritePatches[id] = { unavailable: true, unavailableMessage: message };
      // A favourite (or suggested replacement) that never made it into the
      // cart does not join the list.
      if (prev.viaFavorite || prev.replaces) dropped.push(id);
      else {
        patches[id] = {
          status: gone ? store.STATUS.UNAVAILABLE : store.STATUS.MISSING,
          lastAttempt: { ...lastAttempt, message },
        };
      }
    }
    // Favourites queued for this job but never tried (stopped early) go too.
    for (const id of job.articleIds) {
      if (!results[id] && items[id] && (items[id].viaFavorite || items[id].replaces) && !inCart.has(id)) dropped.push(id);
    }
    await store.patchItems(patches);
    if (dropped.length || replaced.length) await store.removeItems([...dropped, ...replaced]);
    await store.patchFavorites(favoritePatches);
    return { added, failed, copies: { addedCopies, failedCopies } };
  }

  /**
   * Take back what a finished job added: the same number of copies of the
   * same articles, never more than the cart holds now. Favourites that came
   * in with the job leave the saved list again. Resolves to
   * { ok, removed } (copies) or { ok: false, error, detail }.
   */
  async function undo(jobId) {
    let outcome = { ok: false, error: 'busy' };
    await withLock(async () => {
      const job = await store.getJob();
      if (!job || job.id !== jobId || !job.finishedAt || job.undone) {
        outcome = { ok: false, error: 'nothing' };
        return;
      }
      running = true;
      try {
        const [items, settings, meta] = await Promise.all([store.getItems(), store.getSettings(), store.getMeta()]);
        const added = Object.entries(job.results || {}).filter(([id, result]) => result.ok && items[id]);
        const games = new Set(added.map(([id]) => items[id].game));
        const guard = humanGuard();
        const live = await readLiveCart(job.lang, games, meta, guard);
        let token = live.token || (cm.isSignedIn(document) && cm.findToken(document)) || null;
        if (!token && added.length) {
          const found = await cm.discoverToken({ lang: job.lang, game: items[added[0][0]].game });
          if (!found.token) throw new cm.CardmarketError('no_token', null, { detail: found.detail });
          token = found.token;
        }
        for (const [id, result] of added) {
          const item = items[id];
          const amount = Math.min(result.amount || 1, live.amounts.get(id) || 0);
          if (amount <= 0) continue;
          await guard(cm.cartUrl(job.lang, item.game), () =>
            withRateLimitRetry(() => cm.removeArticle({ lang: job.lang, game: item.game, articleId: id, sellerId: item.sellerId, amount, token })),
          );
          await sleep(settings.delayMs + Math.random() * 400);
        }
        // The cart decides the statuses again (and what really left it); favourites from this job go.
        const now = new Map();
        for (const game of [...games].slice(0, 1)) {
          const cart = await cm.fetchCart(job.lang, game);
          if (!cart.signedIn || otherAccount(meta, cart.username)) continue;
          cart.items.forEach((item) => now.set(item.articleId, item.amount || 1));
          await store.syncCart(cart.items, { addNew: false, markMissing: cart.trustworthy });
        }
        const removed = added.reduce((sum, [id]) => sum + Math.max(0, (live.amounts.get(id) || 0) - (now.get(id) || 0)), 0);
        const after = await store.getItems();
        const fromFavorites = added
          .filter(([id, result]) => result.viaFavorite && after[id] && after[id].status !== store.STATUS.IN_CART)
          .map(([id]) => id);
        if (fromFavorites.length) await store.removeItems(fromFavorites);
        await store.updateJob((current) => (current && current.id === jobId ? { ...current, undone: true } : undefined));
        outcome = { ok: true, removed };
      } catch (err) {
        console.warn('[Cart Saver] undo stopped:', err);
        outcome = { ok: false, error: err.kind || 'unknown', detail: err.detail || null };
      } finally {
        running = false;
      }
    });
    return outcome;
  }

  CMCS.refill = { start, resumePending, cancel, undo, lockHeld, remainingIds, isRunning: () => running, ranHere: (job) => Boolean(job && job.runner === RUNNER_ID) };
})(globalThis);
