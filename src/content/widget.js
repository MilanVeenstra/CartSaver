/*
 * The small panel shown on cardmarket.com itself (bottom-right corner).
 *
 * - On the cart page it lists saved articles that are no longer in the cart
 *   and offers to put them back.
 * - On other pages it only appears when articles fell out of the cart that you
 *   have not seen yet, while articles are being re-added, or right after.
 * - It keeps small: a pill you can open, or close (then it stays away until
 *   something else falls out). The settings can make it open by itself ("large")
 *   or keep it quiet ("off").
 *
 * Lives in a shadow root so the site's CSS and ours never mix.
 */
(function (root) {
  'use strict';

  const CMCS = (root.CMCS = root.CMCS || {});
  const { cm, store, ui, t } = CMCS;
  const { h } = ui;

  const SUMMARY_TTL_MS = 10 * 60 * 1000;
  /** A result on the cart page counts as seen after this long (the page reloads sooner after a refill). */
  const RESULT_SEEN_MS = 5000;
  /** Articles shown in the open panel this long count as seen. */
  const SEEN_MS = 3000;
  /** Other tabs leave a fresh result this long to the tab that ran it (and its reloaded cart page). */
  const RESULT_OWNER_MS = 12000;

  let loc;
  let host;
  let shadow;
  let panel;
  let state = { items: {}, favorites: {}, job: null, settings: store.DEFAULT_SETTINGS, meta: {}, carts: [], interrupted: false };
  let refreshSeq = 0;
  let pollTimer = null;
  let clockTimer = null;
  let checkTimer = null;
  /** A one-off message (e.g. "favourite not on this page") until the user closes it. */
  let notice = null;
  /** Opened on this page (by you, or because there was news): it stays open here until you close it. */
  let openHere = false;
  let seenTimer = null;
  /** The extension was updated or reloaded underneath this tab. */
  let orphaned = false;
  const deselected = new Set();
  /** The article a replacement is being looked for: { id, loading, offers, error }. */
  let replacing = null;
  /** "Save as list…": the name field while open. */
  let listForm = null;
  /** The "Ignored" list is folded until you open it. */
  let showIgnored = false;
  /** A short message in a strip at the bottom of the panel, optionally with one action (undo). */
  let strip = null;
  let stripTimer = null;
  /** Redraws wait while a mouse button is down in the panel, so a click is never lost. */
  let pointerDown = false;
  let renderLater = false;

  const WIDGET_CSS = `
    :host { all: initial; }
    .cmcs-panel {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
      width: 380px; max-width: calc(100vw - 32px); max-height: min(72vh, 640px);
      display: flex; flex-direction: column;
      background: var(--cmcs-bg); color: var(--cmcs-text);
      border: 1px solid var(--cmcs-border); box-shadow: var(--cmcs-shadow); overflow: hidden;
    }
    .cmcs-head { display: flex; align-items: center; gap: 4px; padding: 10px 8px 6px 14px; }
    .cmcs-head .cmcs-brand { flex: 1; }
    .cmcs-body { padding: 2px 14px 12px; overflow: auto; }
    .cmcs-foot { padding: 10px 14px 12px; border-top: 1px solid var(--cmcs-border); }
    .cmcs-view-title { font-size: 16px; font-weight: 800; margin: 6px 0 4px; }
    .cmcs-panel .cmcs-summary-title { font-size: 20px; }
    .cmcs-lead { margin: 0 0 8px; }
    .cmcs-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
    /* Buttons share the row, and move to a new line rather than break their label. */
    .cmcs-actions .cmcs-btn { flex: 1 1 auto; }
    .cmcs-row-between { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .cmcs-row-between .cmcs-section-title { margin-bottom: 4px; }
    .cmcs-links { display: flex; gap: 14px; flex-wrap: wrap; padding: 8px 0 0; }
    .cmcs-pill {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
      display: inline-flex; align-items: center; gap: 8px; padding: 8px 12px;
      background: var(--cmcs-bg); color: var(--cmcs-text); border: 1px solid var(--cmcs-border);
      box-shadow: var(--cmcs-shadow); cursor: pointer; font: inherit; font-weight: 600;
    }
    .cmcs-pill--split { padding: 0; gap: 0; cursor: default; }
    .cmcs-pill--split .cmcs-pill-open {
      appearance: none; border: 0; background: none; color: inherit; font: inherit; font-weight: 600; cursor: pointer;
      display: inline-flex; align-items: center; gap: 8px; padding: 8px 4px 8px 12px;
    }
    .cmcs-pill--split .cmcs-pill-open:hover span { text-decoration: underline; text-underline-offset: 2px; }
    .cmcs-pill--split .cmcs-icon-btn { margin-right: 4px; }
    .cmcs-hint { margin: 2px 0 6px; font-size: 12px; color: var(--cmcs-muted); }
    .cmcs-pill-count { color: var(--cmcs-red); font-weight: 800; }
    .cmcs-expiry { margin: 0; color: var(--cmcs-muted); font-size: 12px; }
    .cmcs-expiry--soon { color: var(--cmcs-red); font-weight: 700; }
    .cmcs-shipping { margin: 8px 0 2px; }
    .cmcs-shipping-list { margin-top: 4px; }
    .cmcs-shipping-row { padding: 6px 0; border-top: 1px solid var(--cmcs-line); }
    .cmcs-shipping-row .cmcs-item-meta { white-space: normal; }
    .cmcs-replace { margin: -2px 0 8px 40px; padding: 6px 10px; background: var(--cmcs-surface); }
    .cmcs-replace .cmcs-item:first-of-type { border-top: 0; }
    .cmcs-replace .cmcs-item-meta:last-child { white-space: normal; }
    .cmcs-replace-more { display: inline-block; margin: 6px 0 2px; font-size: 12px; }
    .cmcs-replace-title { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--cmcs-muted); margin: 0 -4px 2px 0; }
    .cmcs-result { display: flex; align-items: flex-start; gap: 10px; padding: 10px 6px 10px 12px; margin: 6px 0 4px; background: var(--cmcs-surface); border-left: 3px solid var(--cmcs-text); }
    .cmcs-result--warn { border-left-color: var(--cmcs-red); }
    .cmcs-result-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .cmcs-result .cmcs-link { margin-top: 2px; white-space: nowrap; }
    .cmcs-result .cmcs-icon-btn { margin-top: -4px; }
    .cmcs-list-form { display: flex; gap: 8px; align-items: center; margin: 8px 0 0; }
    .cmcs-input {
      flex: 1; min-width: 0; font: inherit; color: var(--cmcs-text); background: transparent; border: 0; border-radius: 0;
      border-bottom: 1px solid var(--cmcs-border-strong); padding: 6px 0;
    }
    .cmcs-input:focus { outline: none; border-bottom-color: var(--cmcs-text); }
    .cmcs-saved-list { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid var(--cmcs-line); }
    .cmcs-saved-list-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .cmcs-saved-list-name { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cmcs-strip {
      display: flex; align-items: center; gap: 10px; padding: 8px 14px;
      background: var(--cmcs-primary-bg); color: var(--cmcs-primary-text); font-size: 12px;
    }
    .cmcs-strip span { flex: 1; }
    .cmcs-strip button {
      appearance: none; border: 0; background: none; color: inherit; font: inherit; font-weight: 700; cursor: pointer;
      text-decoration: underline; text-underline-offset: 2px; padding: 0;
    }
    .cmcs-strip button:hover { color: var(--cmcs-red); }
    @media (max-width: 480px) {
      .cmcs-panel { right: 8px; left: 8px; bottom: 8px; width: auto; max-width: none; }
      .cmcs-pill { right: 8px; bottom: 8px; }
    }
  `;

  function mount(location) {
    loc = location;
    host = document.createElement('cmcs-cart-saver');
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = ui.STYLES + WIDGET_CSS;
    panel = h('div', { class: 'cmcs-root' });
    shadow.append(style, panel);
    document.documentElement.append(host);
    shadow.addEventListener('pointerdown', () => (pointerDown = true), true);
    const released = () => {
      pointerDown = false;
      // After the click that this release completes, not before it.
      if (renderLater) setTimeout(() => (renderLater = false, render()), 0);
    };
    window.addEventListener('pointerup', released, true);
    window.addEventListener('pointercancel', released, true);

    // Pictures load straight from Cardmarket here; their copies (for the popup) need no redraw.
    const watched = Object.values(store.KEYS).filter((key) => key !== store.KEYS.thumbs);
    store.onChanged((changes) => {
      if (store.isHeartbeatOnly(changes)) return;
      if (Object.keys(changes).some((key) => watched.includes(key))) refresh();
    });
    watchForUpdate();
    // Another language picked: everything again, in that language.
    CMCS.i18n.onChange(() => refresh());
    // "Find a replacement" in the popup opens the cart page at #cmcs-replace=<article>.
    window.addEventListener('hashchange', replaceFromHash);
    return refresh().then(replaceFromHash);
  }

  /**
   * After the extension updated itself this script keeps running in tabs that
   * were already open, but can no longer reach the extension. Notice that and
   * ask for a page reload. Texts are read up front: chrome.i18n is gone too.
   */
  function watchForUpdate() {
    let label = t('updatedPill');
    CMCS.i18n.onChange(() => (label = t('updatedPill')));
    const timer = setInterval(() => {
      let alive = false;
      try {
        alive = Boolean(chrome.runtime && chrome.runtime.id);
      } catch {
        alive = false;
      }
      if (alive) return;
      clearInterval(timer);
      orphaned = true;
      panel.replaceChildren(
        h('button', { type: 'button', class: 'cmcs-pill', title: label, onclick: () => location.reload() }, ui.logo(16), label),
      );
      host.style.display = '';
    }, 3000);
  }

  async function refresh() {
    if (orphaned) return;
    const seq = (refreshSeq += 1);
    const [items, favorites, job, settings, meta, carts, psa, check] = await Promise.all([
      store.getItems(),
      store.getFavorites(),
      store.getJob(),
      store.getSettings(),
      store.getMeta(),
      store.getCarts(),
      store.getPsa(),
      store.getCheck(),
    ]);
    const interrupted = await isInterrupted(job);
    // A slower, older refresh must not paint over a newer one.
    if (seq !== refreshSeq) return;
    ui.setPsa(psa.cards);
    state = { items, favorites, job, settings, meta, carts, interrupted, check };
    render();
  }

  /**
   * A job that says "running" while no tab holds the refill lock lost its tab
   * (closed or navigated away). Without lock support: no heartbeat for 2 min.
   */
  async function isInterrupted(job) {
    if (!job || job.state !== 'running' || job.acknowledged) return false;
    if (store.isJobInterrupted(job)) return true;
    if (CMCS.refill.isRunning()) return false;
    try {
      return navigator.locks && navigator.locks.query ? !(await CMCS.refill.lockHeld()) : false;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  async function refill(ids) {
    if (!ids.length) return;
    const result = await CMCS.refill.start(ids);
    if (!result.ok) showStrip(result.error === 'busy' ? t('errorBusy') : ui.errorText(result.error) || t('errorUnknown'));
  }

  /** A message in the strip at the bottom of the panel; gone after a few seconds. */
  function showStrip(text, action = null) {
    strip = { text, action };
    clearTimeout(stripTimer);
    stripTimer = setTimeout(() => {
      strip = null;
      render();
    }, action ? 8000 : 4000);
    render();
  }

  /** Is there anything the refresh button could look up (saved articles out of the cart, favourites)? */
  const checkable = () => CMCS.check.targetsOf(state.items || {}, state.favorites || {}).length > 0;

  /** The refresh button: are the saved articles and favourites still for sale on Cardmarket? */
  async function startCheck() {
    if (!checkable()) return showStrip(t('checkNothing'));
    const reply = await CMCS.check.start();
    if (!reply.ok) showStrip(reply.error === 'busy' ? t('errorBusy') : reply.error === 'checking' ? t('errorChecking') : t('errorUnknown'));
  }

  /** Continue an interrupted job: the remaining articles become a new job (the cart is checked first). */
  async function continueJob(ids) {
    await store.dismissJob();
    await refill(ids);
  }

  const useThisAccount = (username) =>
    store.updateMeta((meta) => ({ ...meta, account: username, accountMismatch: null }));

  /** What the strip can still bring back: removals right after each other add up. */
  let lastRemoval = null;

  /** Remove from the saved list, with a way back (one undo for removals in a row). */
  async function removeItems(ids) {
    const taken = await store.takeItems(ids);
    if (!taken.length) return;
    const recent = lastRemoval && strip && strip.action && Date.now() - lastRemoval.at < 8000 ? lastRemoval.taken : [];
    const all = [...recent, ...taken];
    lastRemoval = { taken: all, at: Date.now() };
    showStrip(all.length === 1 ? t('removedOne', all[0].name) : t('removedMany', all.length), {
      label: t('undo'),
      onClick: async () => {
        lastRemoval = null;
        strip = null;
        await store.restoreItems(all);
      },
    });
  }

  /** What "Ignored" in the strip can still bring back: ignoring in a row adds up. */
  let lastIgnore = null;

  /** Stop counting articles (the offer is gone, or you do not want it back), with a way back. */
  async function ignoreItems(ids) {
    const before = await store.ignoreItems(ids);
    if (!before.length) return;
    ids.forEach((id) => deselected.delete(id));
    if (ids.includes(openId)) openId = null;
    const recent = lastIgnore && strip && strip.action && Date.now() - lastIgnore.at < 8000 ? lastIgnore.before : [];
    const all = [...recent, ...before];
    lastIgnore = { before: all, at: Date.now() };
    showStrip(all.length === 1 ? t('ignoredOne', all[0].name) : t('ignoredMany', String(all.length)), {
      label: t('undo'),
      onClick: async () => {
        lastIgnore = null;
        strip = null;
        await store.restoreIgnored(all);
      },
    });
  }

  /** ☆ in an opened row, as in the popup. */
  function starButton(article) {
    const on = Boolean(state.favorites[article.articleId]);
    const label = t(on ? 'favRemove' : 'favAdd');
    return h('button', { type: 'button', class: 'cmcs-detail-btn', title: label, 'aria-label': label, onclick: () => store.toggleFavorite(article) }, ui.icon(on ? 'starFilled' : 'star'));
  }

  /** Take the star off a favourite (from a result list), with a way back. */
  async function unstar(articleId) {
    const taken = await store.takeFavorites([articleId]);
    if (taken.length) showStrip(t('favRemoved', taken[0].name), { label: t('undo'), onClick: () => store.restoreFavorites(taken) });
  }

  /** An undo that is running or failed, shown in the result view: { jobId, running, error, detail }. */
  let undoState = null;

  /**
   * Take a refill back. The result view (with its button) stays until the
   * undo worked, so a failed one (session expired, busy) can simply be tried again.
   */
  async function undoJob(job) {
    undoState = { jobId: job.id, running: true };
    render();
    const result = await CMCS.refill.undo(job.id);
    if (result.ok) {
      undoState = null;
      await acknowledgeJob();
      showStrip(CMCS.tn('undoDone', result.removed, result.removed));
      if (loc.isCart && result.removed) setTimeout(() => location.reload(), 1200);
    } else {
      undoState = { jobId: job.id, error: result.error, detail: result.detail };
      render();
    }
  }

  /**
   * With missing articles from several games: one chip per game, to choose
   * which games go back (a chip selects or deselects all its articles).
   */
  function gameChips(missing) {
    const games = [...new Set(missing.map((item) => item.game))];
    if (games.length < 2) return null;
    return h(
      'div',
      { class: 'cmcs-chips', role: 'group', 'aria-label': t('refillGamesLabel') },
      h('span', { class: 'cmcs-chips-label' }, t('refillGamesLabel')),
      games.map((game) => {
        const list = missing.filter((item) => item.game === game);
        const on = list.some((item) => !deselected.has(item.articleId));
        return h(
          'button',
          {
            type: 'button',
            class: 'cmcs-chip',
            'aria-pressed': String(on),
            onclick: () => {
              list.forEach((item) => (on ? deselected.add(item.articleId) : deselected.delete(item.articleId)));
              render();
            },
          },
          `${store.gameName(game)} (${store.copiesToReturn(list)})`,
        );
      }),
    );
  }

  /** Save the list (everything that can still go back, every game) under a name. */
  async function saveList(name) {
    const list = Object.values(state.items).filter((item) => item.status !== store.STATUS.UNAVAILABLE && item.status !== store.STATUS.IGNORED);
    listForm = null;
    if (!list.length) return showStrip(t('cartsNothing'));
    const saved = await store.saveCart(name, list);
    showStrip(saved ? t('cartsSaved', saved.name) : t('cartsFull', String(store.MAX_CARTS)));
  }

  /** Put a saved list back: its articles join the list and what is not in the cart goes in. */
  async function restoreList(cart) {
    await store.ensureItems(cart.items);
    const saved = await store.getItems();
    const ids = cart.items
      .map((item) => saved[item.articleId])
      .filter((item) => item && item.status !== store.STATUS.IN_CART)
      .map((item) => item.articleId);
    if (!ids.length) return showStrip(t('listAllInCart'));
    await refill(ids);
  }

  /** Closing the reminder: you know. It comes back when something else falls out of the cart. */
  async function dismissReminder() {
    openHere = false;
    await store.markSeen(store.unseen(state.items).map((item) => item.articleId));
    render();
  }

  /** Open (or fold) the panel on this page. */
  async function openPanel() {
    openHere = true;
    if (state.meta.collapsed) await setCollapsed(false);
    render();
  }
  async function foldPanel() {
    openHere = false;
    await setCollapsed(true);
    render();
  }

  /** What the open panel shows counts as seen after a few seconds in front of you. */
  function noteSeen(name) {
    clearTimeout(seenTimer);
    // Opening by itself on every page ("large"), it is only seen once you close it or look at the cart.
    const shown = name === 'cart' || (name === 'reminder' && openHere);
    if (!shown || document.visibilityState !== 'visible') return;
    const ids = Object.values(state.items)
      .filter((item) => !item.seenAt && item.status !== store.STATUS.IN_CART && item.status !== store.STATUS.IGNORED)
      .map((item) => item.articleId);
    if (!ids.length) return;
    seenTimer = setTimeout(() => {
      if (document.visibilityState === 'visible') store.markSeen(ids);
    }, SEEN_MS);
  }

  const setCollapsed = (collapsed) => store.updateMeta((meta) => ({ ...meta, collapsed }));

  const acknowledgeJob = () => store.updateJob((job) => (job ? { ...job, acknowledged: true } : undefined));

  /** A refill result that needs you: something did not go back, or it stopped with an error. */
  const resultNeedsYou = (job) => ui.refillFailed(job) || Boolean(job.error && job.error !== 'cancelled');
  /** The last refill's result, while it is worth showing: not closed yet, and recent. */
  const freshResult = (job) => Boolean(job && job.finishedAt && !job.acknowledged && Date.now() - job.finishedAt < SUMMARY_TTL_MS);
  const resultText = (job) => ui.resultText(job);
  /** What did not make it: saved articles, and favourites (which are not on the list). */
  const failedOf = (job) =>
    Object.entries(job.results || {})
      .filter(([, result]) => !result.ok || result.short)
      .map(([id, result]) => ({ item: state.items[id] || state.favorites[id], result, favorite: !state.items[id] }))
      .filter(({ item }) => item);

  /** A result that went fully right, already said on this page (and closed everywhere else). */
  let saidResult = null;
  let resultClosed = false;
  const saidJobs = new Set();
  let waitingToBeSeen = false;
  let ownerTimer = null;
  /**
   * Say a result that went fully right once, as soon as you can see it: in the
   * cart view on the cart page, in a strip elsewhere. Then it is closed, so it
   * does not follow you around the site for ten minutes.
   */
  function sayResultOnce(job) {
    if (saidJobs.has(job.id)) return;
    // The tab that ran it says it (or its cart page, after the reload); another tab only when nobody did.
    const age = Date.now() - (job.finishedAt || 0);
    if (!loc.isCart && !CMCS.refill.ranHere(job) && age < RESULT_OWNER_MS) {
      clearTimeout(ownerTimer);
      ownerTimer = setTimeout(render, RESULT_OWNER_MS - age + 50);
      return;
    }
    if (document.visibilityState !== 'visible') {
      if (!waitingToBeSeen) {
        waitingToBeSeen = true;
        document.addEventListener('visibilitychange', () => { waitingToBeSeen = false; render(); }, { once: true });
      }
      return;
    }
    saidJobs.add(job.id);
    saidResult = job;
    resultClosed = false;
    if (loc.isCart) {
      // The cart page reloads right after a refill: closed once it has really been seen.
      setTimeout(() => {
        if (saidResult && saidResult.id === job.id && document.visibilityState === 'visible') acknowledgeJob();
      }, RESULT_SEEN_MS);
      return;
    }
    acknowledgeJob();
    showStrip(resultText(job), job.added > 0 && !job.undone ? { label: t('undo'), onClick: () => undoJob(job) } : null);
  }
  function closeResult() {
    resultClosed = true;
    acknowledgeJob();
    render();
  }

  /** On the cart page: the last refill's result on top of the panel, with Undo. */
  function resultBanner(job) {
    const undo = undoState && undoState.jobId === job.id ? undoState : null;
    const error = job.error && job.error !== 'cancelled' ? ui.errorText(job.error) : null;
    const favorites = failedOf(job).filter(({ favorite }) => favorite);
    return h(
      'div',
      { class: `cmcs-result ${resultNeedsYou(job) ? 'cmcs-result--warn' : ''}`, role: 'status' },
      h(
        'div',
        { class: 'cmcs-result-text' },
        h('strong', null, resultText(job)),
        error ? h('span', { class: 'cmcs-error' }, error) : null,
        favorites.length ? h('span', { class: 'cmcs-muted' }, t('resultFavoritesFailed', favorites.map(({ item }) => item.name).join(', '))) : null,
        undo && undo.running ? h('span', { class: 'cmcs-muted' }, t('undoRunning')) : null,
        undo && undo.error ? h('span', { class: 'cmcs-error' }, undo.error === 'busy' ? t('errorBusy') : ui.errorText(undo.error) || t('errorUnknown')) : null,
        job.added > 0 && !job.undone
          ? h('span', null, h('button', { type: 'button', class: 'cmcs-link', disabled: Boolean(undo && undo.running), onclick: () => undoJob(job) }, t('undo')))
          : null,
      ),
      ui.iconButton(t('close'), 'close', closeResult),
    );
  }

  async function saveCartNow() {
    const cart = cm.readCartDocument(document, { baseUrl: location.href, lang: loc.lang, game: loc.game });
    await store.syncCart(cart.items, { addNew: true, markMissing: false });
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------

  /**
   * The panel: logo and wordmark on top (with minimise / close), an optional
   * title, the body, and an optional footer (the big black button).
   */
  function shell({ title, onClose, onCollapse, footer, onCheck } = {}, ...body) {
    // The check "still for sale?": its progress or outcome on top, whatever the panel shows.
    const check = ui.checkBox(state.check, {
      onHuman: () => CMCS.human.show(),
      onStop: () => CMCS.check.cancel(),
      onClose: () => store.updateCheck((c) => (c ? { ...c, acknowledged: true } : undefined)),
    });
    return h(
      'section',
      { class: 'cmcs-panel', role: 'region', 'aria-label': 'Cart Saver' },
      h(
        'div',
        { class: 'cmcs-head' },
        ui.brand(20),
        onCheck ? ui.iconButton(t('checkNow'), 'refresh', onCheck, '', { disabled: ui.checkActive(state.check) }) : null,
        onCollapse ? ui.iconButton(t('collapse'), 'minus', onCollapse) : null,
        onClose ? ui.iconButton(t('close'), 'close', onClose) : null,
      ),
      h('div', { class: 'cmcs-body' }, check, title ? h('h2', { class: 'cmcs-view-title' }, title) : null, body),
      strip
        ? h(
            'div',
            { class: 'cmcs-strip', role: 'status' },
            h('span', null, strip.text),
            strip.action ? h('button', { type: 'button', onclick: strip.action.onClick }, strip.action.label) : null,
          )
        : null,
      footer ? h('div', { class: 'cmcs-foot' }, footer) : null,
    );
  }

  const refillValue = (list) => list.reduce((sum, item) => sum + (item.price || 0) * store.refillAmount(item), 0);
  const bySellerName = (a, b) => (a.seller || '').localeCompare(b.seller || '') || a.name.localeCompare(b.name);

  /** The opened row and the sellers folded into one line. */
  let openId = null;
  const closedSellers = new Set();
  const toggleRow = (id) => () => {
    openId = openId === id ? null : id;
    render();
  };

  /** A seller's articles: a header with the subtotal; folded, one line with the pictures. */
  function sellerGroup(seller, list, rowFor) {
    const closed = closedSellers.has(seller);
    const toggle = () => {
      if (closed) closedSellers.delete(seller);
      else closedSellers.add(seller);
      render();
    };
    const subtotal = store.formatPrice(refillValue(list));
    if (closed) {
      const changed = list.some((item) => ui.statusInfo(item).some((line) => line.warn));
      return h(
        'button',
        { type: 'button', class: 'cmcs-seller cmcs-seller--closed', 'aria-expanded': 'false', onclick: toggle },
        h('span', { class: 'cmcs-stack' }, list.slice(0, 3).map((item) => ui.thumbnail(item))),
        h(
          'span',
          { class: 'cmcs-seller-text' },
          h('span', { class: 'cmcs-seller-name' }, seller),
          h('small', null, [CMCS.tn('shippingCopies', store.copiesToReturn(list), store.copiesToReturn(list)), changed ? t('sellerPriceChanged') : null].filter(Boolean).join(' · ')),
        ),
        h('span', { class: 'cmcs-seller-sub' }, subtotal),
        ui.icon('chevronRight'),
      );
    }
    return [
      h(
        'button',
        { type: 'button', class: 'cmcs-seller', 'aria-expanded': 'true', onclick: toggle },
        h('span', { class: 'cmcs-seller-name' }, seller),
        h('span', { class: 'cmcs-seller-sub' }, subtotal),
        ui.icon('chevronDown'),
      ),
      list.map(rowFor),
    ];
  }

  function progressView(job) {
    const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
    return shell(
      { title: t('refillRunningTitle') },
      job.waiting === 'human' ? ui.humanNote(() => CMCS.human.show()) : h('p', { class: 'cmcs-lead cmcs-muted' }, t('refillRunningLead')),
      h('div', { class: 'cmcs-progress' }, h('div', { style: `width:${pct}%` })),
      h(
        'p',
        { class: 'cmcs-muted' },
        t('progressCount', job.done, job.total || job.articleIds.length),
        job.currentName ? ` · ${job.currentName}` : '',
      ),
      h(
        'div',
        { class: 'cmcs-actions' },
        h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', onclick: () => CMCS.refill.cancel() }, t('stop')),
      ),
    );
  }

  function summaryView(job) {
    const failed = failedOf(job);
    const error = ui.errorText(job.error);
    const undo = undoState && undoState.jobId === job.id ? undoState : null;
    return shell(
      { title: error && job.error !== 'cancelled' ? t('refillStoppedTitle') : t('refillDoneTitle'), onClose: acknowledgeJob },
      h('p', { class: 'cmcs-lead' }, resultText(job)),
      ui.jobError(job),
      undo && undo.running ? h('p', { class: 'cmcs-muted' }, t('undoRunning')) : null,
      undo && undo.error
        ? [
            h('p', { class: 'cmcs-error' }, undo.error === 'busy' ? t('errorBusy') : ui.errorText(undo.error) || t('errorUnknown')),
            undo.detail ? h('p', { class: 'cmcs-detail' }, t('errorDetails', undo.detail)) : null,
          ]
        : null,
      failed.length
        ? h(
            'div',
            { class: 'cmcs-list' },
            // Only what is really gone gets the stamp; an unclear refusal stays an ordinary row.
            failed.map(({ item, result, favorite }) => {
              const gone = item.status === store.STATUS.UNAVAILABLE || (favorite && (result.reason === 'sold' || result.reason === 'amount'));
              const remove = favorite ? () => unstar(item.articleId) : () => removeItems([item.articleId]);
              if (gone) return unavailableRow(item, { remove, attempt: { ...result, ok: false } });
              const why = ui.refusal({ ...result, ok: false });
              return ui.itemRow(favorite ? { ...item, status: 'offer' } : item, {
                note: why ? why.text : null,
                noteTitle: why ? why.raw : null,
                // Partly back in the cart: it stays on the list.
                actions: result.ok ? [] : [ui.iconButton(favorite ? t('favRemove') : t('removeFromSaved'), 'close', remove)],
              });
            }),
          )
        : null,
      h(
        'div',
        { class: 'cmcs-actions' },
        !loc.isCart ? h('a', { class: 'cmcs-btn', href: cm.cartUrl(loc.lang, loc.game) }, t('openCart')) : null,
        job.added > 0 && !job.undone
          ? h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', disabled: Boolean(undo && undo.running), onclick: () => undoJob(job) }, t('undo'))
          : null,
        h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', onclick: acknowledgeJob }, t('close')),
      ),
    );
  }

  function interruptedView(job) {
    const ids = CMCS.refill.remainingIds(job, state.items);
    return shell(
      { title: t('interruptedTitle'), onClose: () => store.dismissJob() },
      h('p', { class: 'cmcs-lead' }, t('interruptedLead', ids.length)),
      h(
        'div',
        { class: 'cmcs-actions' },
        ids.length
          ? h('button', { type: 'button', class: 'cmcs-btn', onclick: () => continueJob(ids) }, t('continueRefill', ids.length))
          : null,
        h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', onclick: () => store.dismissJob() }, t('close')),
      ),
    );
  }

  function accountView(saved, current) {
    return shell(
      { title: t('accountTitle') },
      h('p', { class: 'cmcs-lead' }, t('accountLead', saved, current)),
      h(
        'div',
        { class: 'cmcs-actions' },
        h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', onclick: () => useThisAccount(current) }, t('accountUseThis', current)),
      ),
    );
  }

  function replaceFromHash() {
    const match = location.hash.match(/^#cmcs-replace=(\d+)$/);
    const item = match && state.items[match[1]];
    if (!item || (replacing && replacing.id === item.articleId)) return;
    findReplacement(item).then(() => {
      const row = shadow.querySelector(`.cmcs-item[data-article-id="${item.articleId}"]`);
      if (row) row.scrollIntoView({ block: 'nearest' });
    });
  }

  async function findReplacement(item) {
    if (replacing && replacing.id === item.articleId) {
      // A second click closes it, also while it is still searching (that answer is then dropped).
      replacing = null;
      return render();
    }
    replacing = { id: item.articleId, loading: true };
    render();
    try {
      const offers = await CMCS.replace.find(item);
      if (replacing && replacing.id === item.articleId) replacing = { id: item.articleId, offers };
    } catch (err) {
      if (replacing && replacing.id === item.articleId) replacing = { id: item.articleId, error: err.kind || 'unknown' };
    }
    render();
  }

  async function useReplacement(item, offer) {
    replacing = null;
    await acknowledgeJob();
    const result = await CMCS.replace.use(item, offer);
    if (!result.ok) showStrip(result.error === 'busy' ? t('errorBusy') : ui.errorText(result.error) || t('errorUnknown'));
  }

  const REPLACE_REASONS = { sameSeller: 'replaceSameSeller', sellerInCart: 'replaceInCart', cheapest: 'replaceCheapest' };

  /** Suggestions shown under a sold article. */
  function replacementPanel(item) {
    if (!replacing || replacing.id !== item.articleId) return null;
    let body;
    if (replacing.loading) body = h('p', { class: 'cmcs-muted' }, t('replaceSearching'));
    else if (replacing.error) body = h('p', { class: 'cmcs-error' }, ui.errorText(replacing.error) || t('errorUnknown'));
    else if (!replacing.offers.length) body = h('p', { class: 'cmcs-muted' }, t('replaceNone'));
    else {
      body = replacing.offers.map((offer) => {
        const diff = item.price != null ? offer.price - item.price : 0;
        const priceNote =
          Math.abs(diff) < 0.005 ? null : t(diff > 0 ? 'replaceMore' : 'replaceLess', store.formatPrice(Math.abs(diff)));
        return ui.itemRow(
          { ...offer, status: 'offer' },
          {
            href: cm.offerUrl(offer),
            note: null,
            price: store.formatPrice(offer.price),
            extraMeta: [
              offer.seller,
              t(REPLACE_REASONS[offer.reason]),
              priceNote,
              offer.reason === 'cheapest' && offer.shipping != null ? t('replaceShipping', store.formatPrice(offer.shipping)) : null,
            ]
              .filter(Boolean)
              .join(' · '),
            actions: [
              h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--small', onclick: () => useReplacement(item, offer) }, t('replaceAdd')),
            ],
          },
        );
      });
    }
    return h(
      'div',
      { class: 'cmcs-replace' },
      h('div', { class: 'cmcs-replace-title' }, h('span', null, t('replaceTitle')), ui.iconButton(t('close'), 'close', () => findReplacement(item))),
      body,
      // Not what you want: everything like it on Cardmarket (same language, at least this condition).
      cm.alternativesUrl(item)
        ? h('a', { class: 'cmcs-link cmcs-replace-more', href: cm.alternativesUrl(item), target: '_blank', rel: 'noopener' }, t('replaceMoreOnCardmarket'))
        : null,
    );
  }

  /** A sold article: grey, with the SOLD stamp, "Find a replacement" and its suggestions. */
  const unavailableRow = (item, { remove = () => removeItems([item.articleId]), attempt = item.lastAttempt, multiGame = false } = {}) => {
    const alt = cm.alternativesUrl(item);
    // In the interface's words; Cardmarket's own (in the site's language) in the tooltip.
    const why = (attempt && !attempt.ok && ui.refusal(attempt)) || { text: t('notAvailableAnymore'), raw: null };
    const open = replacing && replacing.id === item.articleId;
    return [
      ui.itemRow(item, {
        sold: true,
        withGame: multiGame,
        note: why ? why.text : null,
        noteTitle: why ? why.raw : null,
        open: openId === item.articleId,
        onToggle: toggleRow(item.articleId),
        below: alt
          ? h('button', { type: 'button', class: 'cmcs-link', 'aria-expanded': String(Boolean(open)), onclick: () => findReplacement(item) }, open ? t('replaceHide') : t('replaceFind'))
          : null,
        actions: [ui.iconButton(t('removeFromSaved'), 'close', remove)],
      }),
      replacementPanel(item),
    ];
  };

  /** The folded panel on the cart page. */
  function cartPill(missing, unavailable, inCart) {
    const attention = store.copiesToReturn(missing) + unavailable.length;
    const saved = store.copiesInCart(inCart);
    return h(
      'button',
      { type: 'button', class: 'cmcs-pill', onclick: openPanel },
      ui.logo(16),
      h('span', null, attention ? t('pillAttention', attention) : saved ? t('pillSaved', saved) : 'Cart Saver'),
    );
  }

  /** "3 out of your cart · View", with a cross: seen. */
  function reminderPill(fresh) {
    const copies = store.copiesToReturn(fresh);
    return h(
      'div',
      { class: 'cmcs-pill cmcs-pill--split', role: 'status' },
      h('button', { type: 'button', class: 'cmcs-pill-open', onclick: openPanel }, ui.logo(16), h('span', null, CMCS.tn('pillOut', copies, String(copies)))),
      ui.iconButton(t('pillClose'), 'close', dismissReminder),
    );
  }

  function cartView(missing, unavailable, inCart, ignored, result) {
    const selected = missing.filter((item) => !deselected.has(item.articleId));
    const multiGame = new Set([...missing, ...unavailable, ...ignored].map((item) => item.game)).size > 1;
    const sellers = (list) => new Set(list.map((item) => item.seller || '—')).size;

    // The big picture first.
    const body = [];
    if (result) body.push(resultBanner(result));
    if (missing.length) {
      const emptied = missing.every((item) => item.missingReason === 'emptied');
      body.push(
        h(
          'div',
          { class: 'cmcs-summary' },
          h('h2', { class: 'cmcs-summary-title' }, CMCS.tn('summaryCanReturn', store.copiesToReturn(missing), store.copiesToReturn(missing))),
          h(
            'p',
            { class: 'cmcs-summary-sub' },
            [
              t('summarySub', store.formatPrice(refillValue(missing)), CMCS.tn('countSellers', sellers(missing), sellers(missing))),
              emptied ? t('summaryEmptied') : null,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
          ui.pricesUpLine([...missing, ...inCart]),
          expiryLine(),
        ),
      );
    } else if (!inCart.length && !unavailable.length && !ignored.length) {
      // Nothing saved yet (or a cleared list): say how it works.
      body.push(
        h(
          'div',
          { class: 'cmcs-summary' },
          h('h2', { class: 'cmcs-summary-title' }, t('panelNoItemsTitle')),
          h('p', { class: 'cmcs-summary-sub' }, t(state.settings.autoTrack ? 'panelNoItemsLead' : 'panelNoItemsLeadManual')),
        ),
      );
    } else if (inCart.length) {
      // Everything that is still for sale is in the cart (sold articles may be listed below).
      const copies = store.copiesInCart(inCart);
      body.push(
        h(
          'div',
          { class: 'cmcs-summary' },
          h('h2', { class: 'cmcs-summary-title' }, unavailable.length ? t('summaryAllInForSale') : t('summaryAllIn')),
          h('p', { class: 'cmcs-summary-sub' }, CMCS.tn('cartSavedLead', copies, copies)),
          ui.pricesUpLine(inCart),
          expiryLine(),
        ),
      );
    } else if (unavailable.length) {
      // Only sold articles are left.
      body.push(
        h(
          'div',
          { class: 'cmcs-summary' },
          h('h2', { class: 'cmcs-summary-title' }, t('soldOnlyTitle')),
          h('p', { class: 'cmcs-summary-sub' }, t('soldOnlyLead')),
        ),
      );
    } else {
      // Only what you said to ignore is left.
      body.push(
        h(
          'div',
          { class: 'cmcs-summary' },
          h('h2', { class: 'cmcs-summary-title' }, t('nothingToRefill')),
          h('p', { class: 'cmcs-summary-sub' }, t('ignoredOnlyLead')),
        ),
      );
    }
    body.push(shippingSection(inCart));

    if (missing.length) {
      const allSelected = selected.length === missing.length;
      const row = (item) =>
        ui.itemRow(item, {
          withGame: multiGame,
          open: openId === item.articleId,
          onToggle: toggleRow(item.articleId),
          leading: h('input', {
            type: 'checkbox',
            checked: !deselected.has(item.articleId),
            'aria-label': item.name,
            onchange: (event) => {
              if (event.target.checked) deselected.delete(item.articleId);
              else deselected.add(item.articleId);
              render();
            },
          }),
          // The same as in the popup: put back, open, ignore, star.
          details: [
            ui.detailButton(t('detailRefillOne'), () => { openId = null; refill([item.articleId]); }, { strong: true }),
            ui.detailButton(t('detailOpen'), null, { href: cm.offerUrl(item) || item.productUrl }),
            ui.detailButton(t('detailIgnore'), () => ignoreItems([item.articleId]), { title: t('ignoreHint') }),
            starButton(item),
          ].filter(Boolean),
        });
      const groups = store.groupBy([...missing].sort(bySellerName), (item) => item.seller || '—');
      body.push(
        ui.sectionHead(t('groupMissing', store.copiesToReturn(missing)), [
          ui.sectionLink(allSelected ? t('selectNone') : t('selectAll'), () => {
            missing.forEach((item) => (allSelected ? deselected.add(item.articleId) : deselected.delete(item.articleId)));
            render();
          }),
        ]),
        gameChips(missing),
        h('div', { class: 'cmcs-list' }, [...groups.entries()].map(([seller, list]) => sellerGroup(seller, list, row))),
      );
    }

    if (unavailable.length) {
      body.push(
        ui.sectionHead(t('groupUnavailable', unavailable.length), [
          ui.sectionLink(t('checkShort'), () => startCheck(), { title: t('checkNow'), disabled: ui.checkActive(state.check) }),
          ui.sectionLink(t('clearUnavailable'), () => removeItems(unavailable.map((item) => item.articleId))),
        ]),
        h('div', { class: 'cmcs-list' }, unavailable.map((item) => unavailableRow(item, { multiGame }))),
      );
    }

    if (ignored.length) {
      body.push(
        ui.sectionHead(t('sectionIgnored', String(ignored.length)), [
          showIgnored ? ui.sectionLink(t('clearUnavailable'), () => removeItems(ignored.map((item) => item.articleId))) : null,
          ui.sectionLink(showIgnored ? t('hide') : t('show'), () => {
            showIgnored = !showIgnored;
            render();
          }, { 'aria-expanded': String(showIgnored) }),
        ]),
        showIgnored ? ignoredHint() : null,
        showIgnored
          ? h(
              'div',
              { class: 'cmcs-list' },
              ignored.map((item) =>
                ui.itemRow(item, {
                  withGame: multiGame,
                  href: cm.offerUrl(item) || item.productUrl,
                  below: h('button', { type: 'button', class: 'cmcs-link', onclick: () => store.unignoreItems([item.articleId]) }, t('unignore')),
                  actions: [
                    ui.iconButton(t('refillOne'), 'cart', () => refill([item.articleId])),
                    ui.iconButton(t('removeFromSaved'), 'close', () => removeItems([item.articleId])),
                  ],
                }),
              ),
            )
          : null,
      );
    }

    body.push(listsSection(missing.length + inCart.length));

    if (!state.settings.autoTrack) {
      body.push(
        h(
          'div',
          { class: 'cmcs-actions' },
          h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', onclick: saveCartNow }, t('saveCartNow')),
        ),
      );
    }

    // The selection's two actions together: put back (the big one), or ignore.
    const footer = missing.length
      ? ui.footBar(
          ui.primaryButton(t('refillButton', store.copiesToReturn(selected)), store.formatPrice(refillValue(selected)), () => refill(selected.map((item) => item.articleId)), {
            disabled: !selected.length,
          }),
          selected.length
            ? h(
                'button',
                { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', title: t('ignoreHint'), onclick: () => ignoreItems(selected.map((item) => item.articleId)) },
                t('ignoreCount', String(store.copiesToReturn(selected))),
              )
            : null,
        )
      : null;
    return shell({ onCollapse: foldPanel, onCheck: checkable() ? startCheck : null, footer }, body);
  }

  /** Ignored articles leave by themselves: after how long. */
  function ignoredHint() {
    const days = state.settings.keepReadDays || store.IGNORED_KEEP_DAYS;
    return h('p', { class: 'cmcs-hint' }, CMCS.tn('ignoredLeave', days, String(days)));
  }

  /** Saved lists on the cart page: save the current list under a name, or put a saved one back. */
  function listsSection(savable) {
    const carts = state.carts || [];
    if (!carts.length && !savable && !listForm) return null;
    // One section: its head says how many lists there are, and offers to save one more.
    const parts = [
      ui.sectionHead(t('panelListsTitle', String(carts.length)), [
        savable && !listForm ? ui.sectionLink(t('listsSaveOpen'), () => { listForm = { name: '' }; render(); }) : null,
      ]),
    ];
    if (listForm) {
      parts.push(
        h(
          'form',
          {
            class: 'cmcs-list-form',
            onsubmit: (event) => {
              event.preventDefault();
              saveList(event.target.elements.name.value);
            },
          },
          h('input', {
            name: 'name',
            class: 'cmcs-input',
            type: 'text',
            maxlength: '80',
            value: listForm.name || '',
            placeholder: t('cartsNamePlaceholder'),
            'aria-label': t('cartsNamePlaceholder'),
            oninput: (event) => (listForm.name = event.target.value),
          }),
          h('button', { type: 'submit', class: 'cmcs-btn cmcs-btn--small' }, t('cartsSave')),
          h('button', { type: 'button', class: 'cmcs-link', onclick: () => { listForm = null; render(); } }, t('cancel')),
        ),
      );
    }
    if (carts.length) {
      parts.push(
        carts.map((cart) =>
          h(
            'div',
            { class: 'cmcs-saved-list', dataset: { cartId: cart.id } },
            h(
              'span',
              { class: 'cmcs-saved-list-text' },
              h('span', { class: 'cmcs-saved-list-name', title: cart.name }, cart.name),
              h('small', { class: 'cmcs-muted' }, t('listsFormMeta', String(cart.items.length), cart.game ? store.gameName(cart.game) : t('allGames'))),
            ),
            h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--small cmcs-btn--ghost', onclick: () => restoreList(cart) }, t('cartsRestore')),
          ),
        ),
      );
    }
    return h('div', { class: 'cmcs-lists' }, parts);
  }

  /** "Cardmarket empties your cart at 14:35 (in 23 min)", when the cart page said so. */
  function expiryLine() {
    const at = typeof state.meta.cartExpiry === 'number' ? state.meta.cartExpiry : null;
    if (!at || at <= Date.now()) return null;
    const minutes = Math.max(1, Math.round((at - Date.now()) / 60000));
    const time = new Date(at).toLocaleTimeString(CMCS.locale(), { hour: '2-digit', minute: '2-digit' });
    return h('p', { class: `cmcs-expiry ${minutes <= 10 ? 'cmcs-expiry--soon' : ''}` }, t('expiryLine', time, String(minutes)));
  }

  /** €25: above it, most countries need tracked (dearer) shipping. */
  const TRACKED_FROM_EUR = 25;
  let shippingOpen = false;

  /** Per seller: articles, value, shipping and what that means. Collapsed to one line by default. */
  function shippingSection(inCart) {
    const facts = state.meta.shipping && Array.isArray(state.meta.shipping.shipments) ? state.meta.shipping : null;
    const bySeller = store.groupBy(inCart, (item) => item.seller || '—');
    if (bySeller.size === 0) return null;
    const shippingOf = new Map(((facts && facts.shipments) || []).map((s) => [s.seller, s.shipping]));
    const rows = [...bySeller.entries()].map(([seller, list]) => {
      const value = list.reduce((sum, item) => sum + (item.price || 0) * (item.amount || 1), 0);
      const copies = list.reduce((sum, item) => sum + (item.amount || 1), 0);
      const shipping = shippingOf.has(seller) ? shippingOf.get(seller) : null;
      return { seller, value, copies, shipping };
    });
    rows.sort((a, b) => b.value - a.value);
    const totalShipping = rows.every((r) => r.shipping != null) ? rows.reduce((sum, r) => sum + r.shipping, 0) : null;
    const totalValue = rows.reduce((sum, r) => sum + r.value, 0);
    const summary =
      totalShipping != null
        ? CMCS.tn('shippingSummaryKnown', rows.length, String(rows.length), store.formatPrice(totalShipping), String(Math.round((totalShipping / (totalValue + totalShipping || 1)) * 100)))
        : t('shippingSummary', String(rows.length));
    return h(
      'div',
      { class: 'cmcs-shipping' },
      h(
        'button',
        { type: 'button', class: 'cmcs-link', 'aria-expanded': String(shippingOpen), onclick: () => { shippingOpen = !shippingOpen; render(); } },
        `${shippingOpen ? '▾' : '▸'} ${summary}`,
      ),
      shippingOpen
        ? h(
            'div',
            { class: 'cmcs-shipping-list' },
            rows.map((r) => {
              const notes = [];
              if (r.shipping != null) {
                const share = Math.round((r.shipping / (r.value + r.shipping || 1)) * 100);
                notes.push(t('shippingCost', store.formatPrice(r.shipping), String(share)));
                if (r.shipping > r.value) notes.push(t('shippingMoreThanCards'));
              }
              if (r.value > TRACKED_FROM_EUR) notes.push(t('shippingTracked'));
              else if (r.value > TRACKED_FROM_EUR - 3) notes.push(t('shippingNearTracked', store.formatPrice(TRACKED_FROM_EUR - r.value)));
              return h(
                'div',
                { class: 'cmcs-shipping-row' },
                h('div', { class: 'cmcs-row-between' }, h('strong', null, r.seller), h('span', null, store.formatPrice(r.value))),
                h('div', { class: 'cmcs-item-meta' }, [CMCS.tn('shippingCopies', r.copies, String(r.copies)), ...notes].join(' · ')),
              );
            }),
          )
        : null,
    );
  }

  function showNotice(next) {
    notice = next;
    render();
  }

  function noticeView() {
    const close = () => showNotice(null);
    return shell(
      { title: notice.title !== 'Cart Saver' ? notice.title : null, onClose: close },
      h('p', { class: 'cmcs-lead' }, notice.text),
      notice.detail ? h('p', { class: 'cmcs-detail' }, t('errorDetails', notice.detail)) : null,
      h(
        'div',
        { class: 'cmcs-actions' },
        (notice.links || []).map((link, i) =>
          h('a', { class: `cmcs-btn ${i ? 'cmcs-btn--ghost' : ''}`, href: link.href }, link.label),
        ),
        (notice.actions || []).map((action, i) =>
          h('button', { type: 'button', class: `cmcs-btn ${i || (notice.links || []).length ? 'cmcs-btn--ghost' : ''}`, onclick: action.onClick }, action.label),
        ),
      ),
    );
  }

  function reminderView(missing) {
    const value = refillValue(missing);
    return shell(
      {
        title: t('reminderTitle'),
        onClose: dismissReminder,
        onCheck: checkable() ? startCheck : null,
        footer: ui.primaryButton(t('refillButton', store.copiesToReturn(missing)), store.formatPrice(value), () => refill(missing.map((item) => item.articleId))),
      },
      h('p', { class: 'cmcs-lead cmcs-muted' }, CMCS.tn('reminderLead', store.copiesToReturn(missing), store.copiesToReturn(missing), store.formatPrice(value))),
      onlyGameButtons(missing),
      h(
        'div',
        { class: 'cmcs-links' },
        h('a', { class: 'cmcs-link', href: cm.cartUrl(loc.lang, loc.game) }, t('viewInCart')),
        h('button', { type: 'button', class: 'cmcs-link', title: t('ignoreHint'), onclick: () => ignoreItems(missing.map((item) => item.articleId)) }, t('reminderIgnore')),
      ),
    );
  }

  /** "Or only: Magic (2) · Pokémon (1)" — put back one game. */
  function onlyGameButtons(missing) {
    const games = [...new Set(missing.map((item) => item.game))];
    if (games.length < 2) return null;
    return h(
      'div',
      { class: 'cmcs-chips' },
      h('span', { class: 'cmcs-chips-label' }, t('refillOnlyLabel')),
      games.map((game) => {
        const ids = missing.filter((item) => item.game === game).map((item) => item.articleId);
        const copies = store.copiesToReturn(missing.filter((item) => item.game === game));
        return h('button', { type: 'button', class: 'cmcs-chip', onclick: () => refill(ids) }, `${store.gameName(game)} (${copies})`);
      }),
    );
  }

  /** What identifies a control across redraws: its row, and its label. */
  function controlKey(el) {
    if (!el || !el.tagName || el === shadow.host) return null;
    const row = el.closest('[data-article-id], [data-cart-id]');
    const where = row ? row.dataset.articleId || row.dataset.cartId : '';
    return `${el.tagName}|${where}|${el.getAttribute('aria-label') || el.getAttribute('name') || (el.textContent || '').trim().slice(0, 40)}`;
  }

  function render() {
    if (orphaned) return;
    // A redraw between pressing and releasing the mouse would swallow the click: after it.
    if (pointerDown) {
      renderLater = true;
      return;
    }
    const { items, job, settings, meta } = state;
    const { STATUS } = store;
    // Cardmarket has one cart for all games, so the panel shows every game.
    const forGame = Object.values(items);
    // "Partly in the cart" is both: it is there, and copies can be put back.
    const missing = forGame.filter((item) => item.status === STATUS.MISSING || item.status === STATUS.PARTIAL);
    const unavailable = forGame.filter((item) => item.status === STATUS.UNAVAILABLE);
    const inCart = forGame.filter((item) => item.status === STATUS.IN_CART || item.status === STATUS.PARTIAL);
    const ignored = forGame.filter((item) => item.status === STATUS.IGNORED);
    const otherAccount = meta.account && meta.accountMismatch && cm.readUsername(document) === meta.accountMismatch;

    /** Fell out, and you have not seen it yet. */
    const unseen = store.unseen(items);
    const check = ui.checkBox(state.check);

    missing.sort(bySellerName);
    unavailable.sort(bySellerName);
    ignored.sort(bySellerName);

    // The last refill: what went fully right is said once; what needs you stays until closed.
    const fresh = freshResult(job) ? job : null;
    if (fresh && !resultNeedsYou(fresh)) sayResultOnce(fresh);
    const banner =
      fresh && resultNeedsYou(fresh) ? fresh : saidResult && !resultClosed && (!job || job.id === saidResult.id) ? { ...saidResult, ...(job || {}) } : null;

    let view = null;
    let name = null;
    if (state.interrupted) {
      [view, name] = [interruptedView(job), 'interrupted'];
    } else if (store.isJobActive(job)) {
      [view, name] = [progressView(job), 'progress'];
    } else if (fresh && resultNeedsYou(fresh) && !loc.isCart) {
      [view, name] = [summaryView(fresh), 'summary'];
    } else if (notice) {
      [view, name] = [noticeView(), 'notice'];
    } else if (otherAccount) {
      [view, name] = [accountView(meta.account, meta.accountMismatch), 'account'];
    } else if (loc.isCart && (forGame.length || (state.carts || []).length || !settings.autoTrack)) {
      // Open by itself only with something to tell; and then it stays open on this page.
      const news = Boolean(banner || strip || listForm || replacing || check || !forGame.length) || (settings.reminder !== 'off' && unseen.length > 0);
      const open = !meta.collapsed && (openHere || settings.reminder === 'large' || news);
      if (open) openHere = true;
      [view, name] = open ? [cartView(missing, unavailable, inCart, ignored, banner), 'cart'] : [cartPill(missing, unavailable, inCart), 'pill'];
    } else if (!loc.isCart && missing.length && (openHere || (settings.reminder !== 'off' && unseen.length))) {
      [view, name] = openHere || settings.reminder === 'large' ? [reminderView(missing), 'reminder'] : [reminderPill(unseen), 'pill'];
    } else if (strip) {
      // The view just went away (the last article removed): keep the message and its undo.
      [view, name] = [shell({ onClose: () => { strip = null; render(); } }), 'strip'];
    }

    // Keep your place: the same view keeps its scroll position and the focused control.
    const before = panel.firstElementChild;
    const sameView = before && before.dataset.view === name;
    const scrollTop = sameView && before.querySelector('.cmcs-body') ? before.querySelector('.cmcs-body').scrollTop : 0;
    const focused = sameView ? controlKey(shadow.activeElement) : null;
    if (view) view.dataset.view = name;
    panel.replaceChildren(...(view ? [view] : []));
    host.style.display = view ? '' : 'none';
    if (sameView && view) {
      const body = view.querySelector('.cmcs-body');
      if (body) body.scrollTop = scrollTop;
      if (focused) {
        const tag = focused.split('|')[0].toLowerCase();
        const match = [...view.querySelectorAll(tag)].find((el) => controlKey(el) === focused);
        if (match) match.focus({ preventScroll: true });
      }
    }
    // A redraw while you type a list name keeps you in the field.
    if (listForm) {
      const input = shadow.querySelector('.cmcs-list-form input');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }

    noteSeen(name);

    // The countdown to the emptied cart moves on by itself.
    clearTimeout(clockTimer);
    if (view && typeof meta.cartExpiry === 'number' && meta.cartExpiry > Date.now()) clockTimer = setTimeout(render, 60 * 1000);

    // A job running in another tab: look again now and then, in case that tab closes.
    clearTimeout(pollTimer);
    if (job && job.state === 'running' && !state.interrupted && !CMCS.refill.isRunning()) {
      pollTimer = setTimeout(refresh, 5000);
    }

    // A check running (or waiting) elsewhere: look again now and then. One
    // whose tab closed ends as stopped; one that went quiet frees its buttons.
    clearTimeout(checkTimer);
    if (ui.checkActive(state.check) && !CMCS.check.isRunning()) {
      checkTimer = setTimeout(async () => {
        if (!(await CMCS.check.reapDead().catch(() => false))) render();
      }, 5000);
    }
  }

  // Back in front of you: what the panel shows can be seen again.
  document.addEventListener('visibilitychange', () => {
    const view = panel && panel.firstElementChild;
    if (view) noteSeen(view.dataset.view);
  });

  CMCS.widget = { mount, refresh, showNotice };
})(globalThis);
