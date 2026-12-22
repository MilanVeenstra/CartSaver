(async function popup() {
  'use strict';

  const { store, ui, cm, t } = CMCS;
  const { h } = ui;
  const $ = (id) => document.getElementById(id);

  const style = document.createElement('style');
  style.textContent = ui.STYLES;
  document.head.prepend(style);
  await CMCS.i18n.ready;
  CMCS.localize(document);
  const shownLang = CMCS.lang();
  document.documentElement.lang = shownLang;
  $('brand').append(ui.brand(20));
  $('options').append(ui.icon('settings'));
  $('check-now').append(ui.icon('refresh'));

  // NL | EN in the header. The popup starts over in the new language.
  function paintLanguage() {
    for (const button of $('lang').querySelectorAll('[data-lang]')) {
      button.setAttribute('aria-pressed', String(button.dataset.lang === CMCS.lang()));
    }
  }
  paintLanguage();
  $('lang').addEventListener('click', (event) => {
    const button = event.target.closest('[data-lang]');
    if (button && button.dataset.lang !== CMCS.i18n.chosen()) store.saveSettings({ language: button.dataset.lang });
  });
  CMCS.i18n.onChange((lang) => (lang === shownLang ? paintLanguage() : location.reload()));

  const { STATUS } = store;
  const inCartStatus = (item) => Boolean(item) && (item.status === STATUS.IN_CART || item.status === STATUS.PARTIAL);
  const bySellerName = (a, b) => (a.seller || '').localeCompare(b.seller || '') || a.name.localeCompare(b.name);

  const TAB_KEY = 'cmcs.popupTab';

  let items = {};
  let favorites = {};
  let carts = [];
  let job = null;
  let check = null;
  /** What the clean-up took off the list: { count, at, items }. */
  let pruned = null;
  let seenTimer = null;
  /** The Cart tab open this long: what it lists counts as seen. */
  const SEEN_MS = 2000;
  let checkTimer = null;
  let meta = {};
  /** The game picked in the header; ALL shows every game together (one cart on Cardmarket). */
  const ALL = '*';
  const GAME_KEY = 'cmcs.popupGame';
  let game = null;
  try {
    game = localStorage.getItem(GAME_KEY);
  } catch {
    // Not remembered: pick one below.
  }
  /** The selected game as a filter (undefined = all games). */
  const gameFilter = () => (game === ALL ? undefined : game);
  /** Articles left out of "put back" (unticked, or their game switched off). */
  const deselected = new Set();
  /** Favourites ticked to go to the cart (or into a list) together, and the one unfolded. */
  const favSelected = new Set();
  let favOpenId = null;
  /** Sellers folded into one line, and the opened row. */
  const closedSellers = new Set();
  let openId = null;
  /** The "Ignored" list is folded until you open it. */
  let showIgnored = false;
  /** Ignored articles leave the list after this many days. */
  let leaveDays = store.IGNORED_KEEP_DAYS;
  let notice = null;
  let query = '';
  /** The saved list that is unfolded, and the one being renamed. */
  let openList = null;
  let renamingList = null;
  let tab = 'cart';
  const TABS = ['cart', 'fav', 'carts'];
  try {
    const remembered = localStorage.getItem(TAB_KEY);
    tab = TABS.includes(remembered) ? remembered : 'cart';
  } catch {
    // Storage blocked: just start on the cart tab.
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabLoc =
    activeTab && activeTab.url && activeTab.url.startsWith(cm.ORIGIN) ? cm.parseLocation(activeTab.url) : null;
  const onCardmarket = Boolean(tabLoc && tabLoc.lang && tabLoc.game);

  // In the Favourites tab: the favourites only.
  const checkScope = () => (tab === 'fav' ? 'favorites' : null);
  $('check-now').addEventListener('click', () => startCheck(checkScope()));
  $('options').addEventListener('click', (event) => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
  });
  $('game').addEventListener('change', (event) => {
    game = event.target.value;
    try {
      localStorage.setItem(GAME_KEY, game);
    } catch {
      // Only a convenience.
    }
    render();
  });
  for (const [id, name] of [['tab-cart', 'cart'], ['tab-fav', 'fav'], ['tab-carts', 'carts']]) {
    $(id).addEventListener('click', () => {
      // Another tab is a fresh look: nothing stays unfolded from before.
      if (tab !== name) {
        openId = null;
        favOpenId = null;
      }
      tab = name;
      try {
        localStorage.setItem(TAB_KEY, name);
      } catch {
        // Not remembered, that is fine.
      }
      render();
    });
  }
  $('fav-search').addEventListener('input', (event) => {
    query = event.target.value;
    renderFavorites();
  });
  const STATUS_KEYS = { in_cart: 'statusInCart', partial: 'statusPartial', missing: 'statusMissing', unavailable: 'statusUnavailable', ignored: 'statusIgnored' };
  const exportOptions = {
    header: t('csvHeader').split(';'),
    statusName: (status) => (STATUS_KEYS[status] ? t(STATUS_KEYS[status]) : ''),
    languageName: (item) => ui.languageName(item.languageLabel, item.language),
  };
  $('export-text').addEventListener('click', () => copyText(store.exportText(currentList(), exportOptions)));
  $('export-csv').addEventListener('click', () =>
    download(`cart-saver-${game === ALL ? 'all' : game || 'list'}.csv`, store.exportCsv(currentList(), exportOptions), 'text/csv'),
  );
  // "Save as list…": what the Cart tab shows (the game picked included), under a name.
  const listToSave = () => currentList().filter((item) => item.status !== STATUS.UNAVAILABLE && item.status !== STATUS.IGNORED);
  $('save-list').addEventListener('click', () => {
    const list = listToSave();
    if (!list.length) return showToast(t('cartsNothing'));
    $('list-form-meta').textContent = CMCS.tn('listsFormMeta', list.length, String(list.length), game && game !== ALL ? store.gameName(game) : t('allGames'));
    $('list-form').hidden = false;
    $('list-name').focus();
  });
  // Ticked favourites as a saved list.
  const selectedFavorites = () => Object.values(favorites).filter((fav) => favSelected.has(fav.articleId));
  $('fav-list-cancel').addEventListener('click', () => {
    $('fav-list-form').hidden = true;
    $('fav-list-name').value = '';
  });
  $('fav-list-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const list = selectedFavorites().map((fav) => ({ ...fav, amount: 1, wantedAmount: 1 }));
    if (!list.length) return;
    const saved = await store.saveCart($('fav-list-name').value, list);
    if (!saved) return showToast(t('cartsFull', String(store.MAX_CARTS)));
    $('fav-list-name').value = '';
    $('fav-list-form').hidden = true;
    favSelected.clear();
    showToast(t('cartsSaved', saved.name), {
      label: t('listsView'),
      onClick: () => {
        tab = 'carts';
        openList = saved.id;
        render();
      },
    });
  });
  $('list-cancel').addEventListener('click', () => {
    $('list-form').hidden = true;
    $('list-name').value = '';
  });
  $('list-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const list = listToSave();
    if (!list.length) return showToast(t('cartsNothing'));
    const saved = await store.saveCart($('list-name').value, list);
    if (!saved) return showToast(t('cartsFull', String(store.MAX_CARTS)));
    $('list-name').value = '';
    $('list-form').hidden = true;
    showToast(t('cartsSaved', saved.name), {
      label: t('listsView'),
      onClick: () => {
        tab = 'carts';
        openList = saved.id;
        render();
      },
    });
  });

  // ---------------------------------------------------------------------------

  /** The saved list of the game (or all games) shown in the cart tab. */
  function currentList() {
    return Object.values(items)
      .filter((item) => !gameFilter() || item.game === game)
      .sort(bySellerName);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t('exportCopied'));
    } catch {
      download('cart-saver.txt', text, 'text/plain');
    }
  }

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿', text], { type: `${type};charset=utf-8` }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  let toastTimer = null;
  /** A short message at the bottom, optionally with one action (e.g. undo). */
  function showToast(text, action) {
    const toast = $('toast');
    clearTimeout(toastTimer);
    // Above the big button, never over it.
    toast.style.bottom = `${$('foot').hidden ? 12 : $('foot').offsetHeight + 8}px`;
    toast.replaceChildren(
      ...[
        h('span', null, text),
        action ? h('button', { type: 'button', onclick: () => { toast.hidden = true; action.onClick(); } }, action.label) : null,
      ].filter(Boolean),
    );
    toast.hidden = false;
    toastTimer = setTimeout(() => (toast.hidden = true), action ? 8000 : 3000);
  }

  // ---------------------------------------------------------------------------

  function langFor(list) {
    return (tabLoc && tabLoc.lang) || (list[0] && list[0].lang) || 'en';
  }

  async function openUrl(url) {
    if (onCardmarket) await chrome.tabs.update(activeTab.id, { url });
    else await chrome.tabs.create({ url });
  }

  /**
   * Re-adding has to happen inside a cardmarket.com tab (that is where the
   * session lives). Use the current tab when it is one, otherwise queue the job
   * and open the cart; the content script there picks it up.
   */
  async function refill(list) {
    if (!list.length) return;
    const ids = list.map((item) => item.articleId);
    if (store.isJobActive(job)) return showToast(t('errorBusy'));
    if (onCardmarket) {
      try {
        const response = await chrome.tabs.sendMessage(activeTab.id, { type: 'cmcs.refill', articleIds: ids });
        if (response && response.ok) return;
        if (response && response.error) {
          return showToast(response.error === 'busy' ? t('errorBusy') : ui.errorText(response.error) || t('errorUnknown'));
        }
      } catch {
        // The tab was opened before the extension was (re)loaded: no content
        // script listening. Fall through and reload it via the queue.
      }
    }
    const lang = langFor(list);
    await store.setJob(store.newJob(ids, lang));
    notice = t('refillQueued');
    render();
    await openUrl(cm.cartUrl(lang, list[0].game));
  }

  /**
   * The refresh button: are the saved articles and favourites still for sale?
   * A Cardmarket tab looks them up (that is where the pages can be read): this
   * one, another open one, or else the cart page, opened for it.
   */
  async function startCheck(scope = null) {
    if (!store.checkTargets(items, favorites, Infinity, scope).length) return showToast(t('checkNothing'));
    if (store.isJobActive(job)) return showToast(t('errorBusy'));
    if (ui.checkActive(check)) return showToast(t('errorChecking'));
    const tabs = onCardmarket ? [activeTab] : await chrome.tabs.query({ url: 'https://www.cardmarket.com/*' }).catch(() => []);
    for (const tab of tabs) {
      try {
        const reply = await chrome.tabs.sendMessage(tab.id, { type: 'cmcs.check', scope });
        if (reply && reply.ok) return;
        if (reply && reply.error) return showToast(reply.error === 'busy' ? t('errorBusy') : reply.error === 'checking' ? t('errorChecking') : t('errorUnknown'));
      } catch {
        // No content script in that tab (opened before the extension loaded): the next one.
      }
    }
    await store.setCheck({ state: 'pending', scope, at: Date.now(), heartbeatAt: Date.now() });
    const first = Object.values(items)[0] || Object.values(favorites)[0] || {};
    await openUrl(cm.cartUrl(langFor([first]), first.game || (tabLoc && tabLoc.game) || 'Magic'));
  }

  /** The window with Cloudflare's check to the front. */
  const showHuman = () => chrome.runtime.sendMessage({ type: 'cmcs.challengeShow' }).catch(() => {});

  function renderCheck() {
    const box = ui.checkBox(check, {
      onHuman: showHuman,
      onStop: () => store.cancelCheck(),
      onClose: () => store.updateCheck((c) => (c ? { ...c, acknowledged: true } : undefined)),
    });
    $('check').replaceChildren(...(box ? [box] : []));
    const active = check && (check.state === 'running' || check.state === 'pending') && box;
    $('check-now').hidden = tab === 'carts' || !store.checkTargets(items, favorites, Infinity, checkScope()).length;
    $('check-now').disabled = Boolean(active);
    // A round whose tab went away stops saying so after two quiet minutes: draw again then.
    clearTimeout(checkTimer);
    if (active) checkTimer = setTimeout(load, Math.max(1000, (check.heartbeatAt || check.at || 0) + 2 * 60 * 1000 - Date.now() + 250));
  }

  /** Removals right after each other share one undo. */
  let lastRemoval = null;

  async function removeItems(list) {
    const taken = await store.takeItems(list.map((item) => item.articleId));
    if (!taken.length) return;
    const recent = lastRemoval && !$('toast').hidden && Date.now() - lastRemoval.at < 8000 ? lastRemoval.taken : [];
    const all = [...recent, ...taken];
    lastRemoval = { taken: all, at: Date.now() };
    showToast(all.length === 1 ? t('removedOne', all[0].name) : t('removedMany', all.length), {
      label: t('undo'),
      onClick: () => {
        lastRemoval = null;
        return store.restoreItems(all);
      },
    });
  }

  /** Ignoring right after each other shares one undo, like removing. */
  let lastIgnore = null;

  /** Stop counting articles (the offer is gone, or you do not want it back), with a way back. */
  async function ignoreItems(list) {
    const before = await store.ignoreItems(list.map((item) => item.articleId));
    if (!before.length) return;
    list.forEach((item) => deselected.delete(item.articleId));
    if (list.some((item) => item.articleId === openId)) openId = null;
    const recent = lastIgnore && !$('toast').hidden && Date.now() - lastIgnore.at < 8000 ? lastIgnore.before : [];
    const all = [...recent, ...before];
    lastIgnore = { before: all, at: Date.now() };
    showToast(all.length === 1 ? t('ignoredOne', all[0].name) : t('ignoredMany', String(all.length)), {
      label: t('undo'),
      onClick: () => {
        lastIgnore = null;
        return store.restoreIgnored(all);
      },
    });
  }

  /** Delete a saved cart, with a way back. */
  async function deleteCart(cart) {
    const taken = await store.takeCart(cart.id);
    if (taken) showToast(t('cartsDeleted', taken.name), { label: t('undo'), onClick: () => store.restoreCart(taken) });
  }

  /** Take the star off a favourite, with a way back. */
  async function unstar(fav) {
    const taken = await store.takeFavorites([fav.articleId]);
    if (taken.length) showToast(t('favRemoved', fav.name), { label: t('undo'), onClick: () => store.restoreFavorites(taken) });
  }

  /** Every sold favourite off the list, with a way back. */
  async function clearSoldFavorites(list) {
    const taken = await store.takeFavorites(list.map((fav) => fav.articleId));
    if (taken.length) showToast(CMCS.tn('favCleared', taken.length, String(taken.length)), { label: t('undo'), onClick: () => store.restoreFavorites(taken) });
  }

  /** Put a saved cart back: its articles join the list and go back into the cart. */
  async function restoreCart(cart) {
    await store.ensureItems(cart.items);
    const saved = await store.getItems();
    const todo = cart.items.map((item) => saved[item.articleId]).filter((item) => item && item.status !== STATUS.IN_CART);
    if (!todo.length) return showToast(t('listAllInCart'));
    game = cart.game || ALL;
    tab = 'cart';
    render();
    await refill(todo);
  }

  /** Replace a saved list's articles with what the Cart tab holds now, with a way back. */
  async function updateList(cart) {
    const list = listToSave();
    if (!list.length) return showToast(t('cartsNothing'));
    const before = cart.items;
    await store.updateCart(cart.id, (current) => ({ ...current, items: store.savedCopies(list), updatedAt: Date.now() }));
    showToast(t('cartsUpdated', cart.name), {
      label: t('undo'),
      onClick: () => store.updateCart(cart.id, (current) => ({ ...current, items: before })),
    });
  }

  async function renameList(cart, name) {
    renamingList = null;
    const clean = String(name || '').trim().slice(0, 80);
    if (clean && clean !== cart.name) await store.updateCart(cart.id, (current) => ({ ...current, name: clean }));
    else render();
  }

  /** Favourites go through the same refill job as saved cart articles (amount 1). */
  async function addFavoritesToCart(list) {
    if (store.isJobActive(job)) return showToast(t('errorBusy'));
    await store.ensureItemsFromFavorites(list);
    const saved = await store.getItems();
    await refill(list.map((fav) => saved[fav.articleId]).filter(Boolean));
  }

  function formatDate(ts) {
    return ts ? new Date(ts).toLocaleDateString(CMCS.locale(), { day: 'numeric', month: 'short' }) : '';
  }

  // ---------------------------------------------------------------------------
  // The refill in progress (or just finished)
  // ---------------------------------------------------------------------------

  /**
   * A result that went fully right is shown once by the popup: it stays while
   * this popup is open, and the next time it is not there any more. Only the
   * popup remembers that, so the panel on Cardmarket still says it too.
   */
  const SEEN_KEY = 'cmcs.popupSeenJob';
  let shownJobId = null;
  const seenBefore = (id) => {
    try {
      return localStorage.getItem(SEEN_KEY) === id;
    } catch {
      return false;
    }
  };

  function renderJob() {
    const box = $('job');
    const active = store.isJobActive(job);
    const fresh = Boolean(job && job.finishedAt && !job.acknowledged && Date.now() - job.finishedAt < 10 * 60 * 1000);
    const needsYou = job && (ui.refillFailed(job) || (job.error && job.error !== 'cancelled'));
    if (fresh && !needsYou && shownJobId !== job.id && !seenBefore(job.id)) {
      shownJobId = job.id;
      try {
        localStorage.setItem(SEEN_KEY, job.id);
      } catch {
        // Then it may show once more; no harm.
      }
    }
    const recent = (fresh && (needsYou || shownJobId === job.id)) || Boolean(job && job.finishedAt && job.id === shownJobId);
    const interrupted = store.isJobInterrupted(job) && !job.acknowledged;
    if (!active && !recent && !interrupted) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (interrupted) {
      const ids = (job.articleIds || []).filter((id) => !(job.results || {})[id] && items[id] && items[id].status !== STATUS.IN_CART);
      box.replaceChildren(
        h('p', null, h('strong', null, t('interruptedTitle')), ' — ', t('interruptedLead', ids.length)),
        h(
          'div',
          { class: 'job-row' },
          ids.length
            ? h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--small', onclick: () => continueJob(ids) }, t('continueRefill', ids.length))
            : h('span'),
          h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost cmcs-btn--small', onclick: () => store.dismissJob() }, t('close')),
        ),
      );
      return;
    }
    if (active) {
      const total = job.total || job.articleIds.length;
      const pct = total ? Math.round((job.done / total) * 100) : 0;
      box.replaceChildren(
        job.waiting === 'human' ? ui.humanNote(showHuman) : h('p', null, job.state === 'pending' ? t('refillWaiting') : t('refillRunningLead')),
        h('div', { class: 'cmcs-progress' }, h('div', { style: `width:${pct}%` })),
        h(
          'div',
          { class: 'job-row' },
          h('span', { class: 'cmcs-muted' }, t('progressCount', job.done, total), job.currentName ? ` · ${job.currentName}` : ''),
          h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost cmcs-btn--small', onclick: cancelJob }, t('stop')),
        ),
      );
      return;
    }
    const stopped = job.error && job.error !== 'cancelled';
    // replaceChildren() would turn a null into the text "null", so build the list first.
    const parts = [
      h(
        'p',
        null,
        h('strong', null, stopped ? t('refillStoppedTitle') : t('refillDoneTitle')),
        ' — ',
        ui.resultText(job),
      ),
      ...ui.jobError(job),
      job.undoResult && !job.undoResult.ok
        ? h('p', { class: 'cmcs-error' }, job.undoResult.error === 'busy' ? t('errorBusy') : ui.errorText(job.undoResult.error) || t('errorUnknown'))
        : null,
      h(
        'div',
        { class: 'job-row' },
        job.added > 0 && !job.undone
          ? h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost cmcs-btn--small', disabled: Boolean(job.undoRequested), onclick: undoFromPopup }, t('undo'))
          : h('span'),
        h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--ghost cmcs-btn--small', onclick: () => { shownJobId = null; acknowledgeJob(); render(); } }, t('close')),
      ),
    ];
    box.replaceChildren(...parts.filter(Boolean));
  }

  /**
   * Take a finished refill back. That needs a Cardmarket tab (the session):
   * an open one does it right away, otherwise the cart page opens and does it.
   */
  async function undoFromPopup() {
    const tabs = await chrome.tabs.query({ url: 'https://www.cardmarket.com/*' }).catch(() => []);
    for (const target of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(target.id, { type: 'cmcs.undo', jobId: job.id });
        if (!result) continue;
        if (result.ok) {
          await acknowledgeJob();
          return showToast(CMCS.tn('undoDone', result.removed, result.removed));
        }
        return showToast(result.error === 'busy' ? t('errorBusy') : ui.errorText(result.error) || t('errorUnknown'));
      } catch {
        // A tab from before the extension was (re)loaded: try the next one.
      }
    }
    await store.updateJob((current) => (current && current.id === job.id ? { ...current, undoRequested: true } : undefined));
    showToast(t('undoQueued'));
    const first = items[job.articleIds.find((id) => items[id])] || {};
    await openUrl(cm.cartUrl(job.lang, first.game || (tabLoc && tabLoc.game) || 'Magic'));
  }

  /** A running job stops after its current article; a queued one is dropped. */
  function cancelJob() {
    return store.updateJob((current) => {
      if (!current) return undefined;
      if (current.state === 'pending') {
        return { ...current, state: 'done', error: 'cancelled', finishedAt: Date.now() };
      }
      return { ...current, cancelRequested: true };
    });
  }

  function acknowledgeJob() {
    return store.updateJob((current) => (current ? { ...current, acknowledged: true } : undefined));
  }

  async function continueJob(ids) {
    await store.dismissJob();
    job = await store.getJob();
    await refill(ids.map((id) => items[id]).filter(Boolean));
  }

  // ---------------------------------------------------------------------------
  // Pieces
  // ---------------------------------------------------------------------------

  function starButton(article, asDetail = false) {
    const on = Boolean(favorites[article.articleId]);
    const label = t(on ? 'favRemove' : 'favAdd');
    if (asDetail) {
      return h('button', { type: 'button', class: 'cmcs-detail-btn', title: label, 'aria-label': label, onclick: () => store.toggleFavorite(article) }, ui.icon(on ? 'starFilled' : 'star'));
    }
    return ui.iconButton(label, on ? 'starFilled' : 'star', () => store.toggleFavorite(article), on ? 'cmcs-icon-btn--star' : '');
  }

  const toggleRow = (id) => () => {
    openId = openId === id ? null : id;
    render();
  };

  /** Value of what goes back: price × the copies still missing. */
  const refillValue = (list) => list.reduce((sum, item) => sum + (item.price || 0) * store.refillAmount(item), 0);
  const rowValue = (list) => list.reduce((sum, item) => sum + (item.price || 0) * ui.copiesOf(item), 0);

  /** A seller's articles: a header with the subtotal; folded, one line with the pictures. */
  function sellerGroup(seller, list, rowFor) {
    const closed = closedSellers.has(seller);
    const toggle = () => {
      if (closed) closedSellers.delete(seller);
      else closedSellers.add(seller);
      render();
    };
    const subtotal = store.formatPrice(rowValue(list));
    const copies = list.reduce((sum, item) => sum + ui.copiesOf(item), 0);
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
          h('small', null, [CMCS.tn('shippingCopies', copies, copies), changed ? t('sellerPriceChanged') : null].filter(Boolean).join(' · ')),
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

  function groupBySeller(list, rowFor) {
    const groups = store.groupBy([...list].sort(bySellerName), (item) => item.seller || '—');
    return [...groups.entries()].map(([seller, group]) => sellerGroup(seller, group, rowFor));
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  /** "Cardmarket empties your cart at 14:35 (in 23 min)", when the cart page said so. */
  function expiryLine() {
    const at = typeof meta.cartExpiry === 'number' ? meta.cartExpiry : null;
    if (!at || at <= Date.now()) return null;
    const minutes = Math.max(1, Math.round((at - Date.now()) / 60000));
    const time = new Date(at).toLocaleTimeString(CMCS.locale(), { hour: '2-digit', minute: '2-digit' });
    return h('p', { class: `cmcs-expiry ${minutes <= 10 ? 'cmcs-expiry--soon' : ''}` }, t('expiryLine', time, String(minutes)));
  }

  /** Logged in as someone else than the list belongs to: say so here too, with the way out. */
  function renderAccount() {
    const box = $('account');
    const mismatch = meta.account && meta.accountMismatch;
    box.hidden = !mismatch;
    if (!mismatch) return box.replaceChildren();
    box.replaceChildren(
      h('p', null, h('strong', null, t('accountTitle')), ' — ', t('accountLead', meta.account, meta.accountMismatch)),
      h(
        'div',
        { class: 'job-row' },
        h('span'),
        h(
          'button',
          {
            type: 'button',
            class: 'cmcs-btn cmcs-btn--ghost cmcs-btn--small',
            onclick: () => store.updateMeta((current) => ({ ...current, account: current.accountMismatch, accountMismatch: null })),
          },
          t('accountUseThis', meta.accountMismatch),
        ),
      ),
    );
  }

  function renderTabs() {
    $('tab-fav').textContent = t('tabFavorites', Object.keys(favorites).length);
    $('tab-carts').textContent = t('tabCarts', carts.length);
    for (const name of TABS) {
      $(`tab-${name}`).setAttribute('aria-selected', String(tab === name));
      $(`view-${name}`).hidden = tab !== name;
    }
    $('notice').hidden = !notice;
    $('notice').textContent = notice || '';
    // What the clean-up took off the list: said once, and it can come back.
    const count = pruned && pruned.count;
    $('pruned').hidden = !count;
    $('pruned').replaceChildren(
      ...(count
        ? [
            CMCS.tn('prunedNote', count, String(count)),
            ' ',
            h('button', { type: 'button', class: 'cmcs-link', onclick: () => store.restorePruned() }, t('prunedRestore')),
            ' ',
            h('button', { type: 'button', class: 'cmcs-link', onclick: () => store.clearPruned() }, t('ok')),
          ]
        : []),
    );
  }

  function renderCart() {
    const all = Object.values(items);
    const games = [...new Set(all.map((item) => item.game).filter(Boolean))].sort();

    $('empty').hidden = all.length > 0;
    for (const id of ['summary', 'list', 'export']) $(id).hidden = all.length === 0;
    const foot = $('foot');
    if (tab === 'cart') foot.hidden = all.length === 0;
    if (!all.length) {
      $('refill-games').hidden = true;
      $('game').hidden = true;
      return;
    }

    // Several games: all of them together, unless you picked one.
    if (games.length < 2) game = games[0];
    else if (game !== ALL && !games.includes(game)) game = ALL;
    const select = $('game');
    select.hidden = games.length < 2 || tab !== 'cart';
    select.replaceChildren(
      h('option', { value: ALL, selected: game === ALL }, t('allGames')),
      ...games.map((g) => h('option', { value: g, selected: g === game }, store.gameName(g))),
    );

    const forGame = all.filter((item) => !gameFilter() || item.game === game);
    const multiGame = new Set(forGame.map((item) => item.game)).size > 1;
    const candidates = store.refillCandidates(items, { game: gameFilter() });
    const candidateGames = [...new Set(candidates.map((item) => item.game))];
    // What goes back: everything still ticked (as in the panel on Cardmarket).
    const toRefill = candidates.filter((item) => !deselected.has(item.articleId));
    const unavailable = forGame.filter((item) => item.status === STATUS.UNAVAILABLE);
    const ignored = forGame.filter((item) => item.status === STATUS.IGNORED);
    // In the cart: everything that is there, also when more copies of it could go back.
    const inCart = forGame.filter(inCartStatus);
    const busy = store.isJobActive(job);

    // The big picture first. Counts are copies, like the amounts next to them.
    const sellers = (list) => new Set(list.map((item) => item.seller || '—')).size;
    const sellerCount = (list) => CMCS.tn('countSellers', sellers(list), sellers(list));
    let title;
    let sub;
    if (candidates.length) {
      const copies = store.copiesToReturn(candidates);
      title = CMCS.tn('summaryCanReturn', copies, copies);
      const emptied = candidates.every((item) => item.missingReason === 'emptied');
      sub = [t('summarySub', store.formatPrice(refillValue(candidates)), sellerCount(candidates)), emptied ? t('summaryEmptied') : null]
        .filter(Boolean)
        .join(' · ');
    } else if (inCart.length) {
      title = unavailable.length ? t('summaryAllInForSale') : t('summaryAllIn');
      const copies = store.copiesInCart(inCart);
      const value = inCart.reduce((sum, item) => sum + (item.price || 0) * (item.amount || 1), 0);
      sub = t('summaryAllInSub', CMCS.tn('countArticles', copies, copies), store.formatPrice(value), sellerCount(inCart));
    } else if (unavailable.length) {
      title = t('soldOnlyTitle');
      sub = t('soldOnlyLead');
    } else {
      title = t('nothingToRefill');
      sub = null;
    }
    $('summary').replaceChildren(
      ...[
        h('h2', { class: 'cmcs-summary-title' }, title),
        sub ? h('p', { class: 'cmcs-summary-sub' }, sub) : null,
        ui.pricesUpLine([...candidates, ...inCart]),
        expiryLine(),
        h(
          'button',
          { type: 'button', class: 'cmcs-link open-cart', onclick: () => openUrl(cm.cartUrl(langFor(forGame), gameFilter() || (tabLoc && tabLoc.game) || forGame[0].game)) },
          t('openCart'),
        ),
      ].filter(Boolean),
    );

    // Several games to put back: choose which.
    const chips = $('refill-games');
    chips.hidden = candidateGames.length < 2;
    chips.replaceChildren(
      ...(candidateGames.length < 2
        ? []
        : [
            h('span', { class: 'cmcs-chips-label' }, t('refillGamesLabel')),
            ...candidateGames.map((g) =>
              h(
                'button',
                {
                  type: 'button',
                  class: 'cmcs-chip',
                  'aria-pressed': String(candidates.some((item) => item.game === g && !deselected.has(item.articleId))),
                  onclick: () => {
                    const ofGame = candidates.filter((item) => item.game === g);
                    const on = ofGame.some((item) => !deselected.has(item.articleId));
                    ofGame.forEach((item) => (on ? deselected.add(item.articleId) : deselected.delete(item.articleId)));
                    render();
                  },
                },
                `${store.gameName(g)} (${store.copiesToReturn(candidates.filter((item) => item.game === g))})`,
              ),
            ),
          ]),
    );

    // Articles that can go back, per seller.
    const missingRow = (item) =>
      ui.itemRow(item, {
        open: openId === item.articleId,
        onToggle: toggleRow(item.articleId),
        withGame: multiGame,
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
        details: [
          ui.detailButton(t('detailRefillOne'), () => { openId = null; refill([item]); }, { strong: true }),
          ui.detailButton(t('detailOpen'), null, { href: cm.offerUrl(item) || item.productUrl }),
          ui.detailButton(t('detailIgnore'), () => ignoreItems([item]), { title: t('ignoreHint') }),
          starButton(item, true),
        ].filter(Boolean),
      });
    // Ignored: grey, out of every count; put back after all, or off the list.
    const ignoredRow = (item) =>
      ui.itemRow(item, {
        withGame: multiGame,
        href: cm.offerUrl(item) || item.productUrl,
        below: h('button', { type: 'button', class: 'cmcs-link', onclick: () => store.unignoreItems([item.articleId]) }, t('unignore')),
        actions: [
          ui.iconButton(t('refillOne'), 'cart', () => refill([item])),
          ui.iconButton(t('removeFromSaved'), 'close', () => removeItems([item])),
        ],
      });
    // Shown with the copies that are in the cart (a partly-there article also waits above).
    const inCartRow = (item) =>
      ui.itemRow({ ...item, status: STATUS.IN_CART }, {
        open: openId === item.articleId,
        onToggle: toggleRow(item.articleId),
        withGame: multiGame,
        // No "remove" here: the next look at the cart would save it again. Taking it
        // out of the cart on Cardmarket makes Cart Saver forget it by itself.
        details: [
          ui.detailButton(t('detailOpen'), null, { href: cm.offerUrl(item) || item.productUrl }),
          starButton(item, true),
          h('p', { class: 'row-hint' }, t('removeInCartHint')),
        ],
      });
    const soldRow = (item) => {
      const alt = cm.alternativesUrl(item);
      const why = (item.lastAttempt && !item.lastAttempt.ok && ui.refusal(item.lastAttempt)) || { text: t('notAvailableAnymore'), raw: null };
      return ui.itemRow(item, {
        sold: true,
        hideMeta: false,
        note: why ? why.text : null,
        noteTitle: why ? why.raw : null,
        withGame: multiGame,
        open: openId === item.articleId,
        onToggle: toggleRow(item.articleId),
        // The suggestions themselves need the cart page (Cardmarket's pages are read there).
        below: alt
          ? h(
              'button',
              { type: 'button', class: 'cmcs-link', onclick: () => openUrl(`${cm.cartUrl(item.lang || langFor([item]), item.game)}#cmcs-replace=${item.articleId}`) },
              t('replaceFind'),
            )
          : null,
        actions: [ui.iconButton(t('removeFromSaved'), 'close', () => removeItems([item]))],
      });
    };

    const list = [];
    // Every section the same: "Title (count)" with its own actions on the right.
    if (candidates.length) {
      const allTicked = toRefill.length === candidates.length;
      list.push(
        ui.sectionHead(t('groupMissing', store.copiesToReturn(candidates)), [
          ui.sectionLink(allTicked ? t('selectNone') : t('selectAll'), () => {
            candidates.forEach((item) => (allTicked ? deselected.add(item.articleId) : deselected.delete(item.articleId)));
            render();
          }),
        ]),
        groupBySeller(candidates, missingRow),
      );
    }
    if (unavailable.length) {
      list.push(
        ui.sectionHead(t('groupUnavailable', unavailable.length), [
          ui.sectionLink(t('checkShort'), () => startCheck(), { title: t('checkNow'), disabled: ui.checkActive(check) }),
          ui.sectionLink(t('clearUnavailable'), () => removeItems(unavailable)),
        ]),
        [...unavailable].sort(bySellerName).map(soldRow),
      );
    }
    if (inCart.length) {
      list.push(
        ui.sectionHead(t('sectionInCart', store.copiesInCart(inCart))),
        groupBySeller(inCart.map((item) => ({ ...item, status: STATUS.IN_CART })), inCartRow),
      );
    }
    if (ignored.length) {
      list.push(
        ui.sectionHead(t('sectionIgnored', String(ignored.length)), [
          showIgnored ? ui.sectionLink(t('clearUnavailable'), () => removeItems(ignored)) : null,
          ui.sectionLink(showIgnored ? t('hide') : t('show'), () => {
            showIgnored = !showIgnored;
            render();
          }, { 'aria-expanded': String(showIgnored) }),
        ]),
        showIgnored ? h('p', { class: 'row-hint' }, CMCS.tn('ignoredLeave', leaveDays, String(leaveDays))) : null,
        showIgnored ? [...ignored].sort(bySellerName).map(ignoredRow) : null,
      );
    }
    $('list').replaceChildren(...list.flat(Infinity).filter(Boolean));

    // The one big button; ignoring the same selection next to it.
    if (tab !== 'cart') return;
    foot.replaceChildren(
      toRefill.length
        ? ui.footBar(
            ui.primaryButton(t('refillButton', store.copiesToReturn(toRefill)), store.formatPrice(refillValue(toRefill)), () => refill(toRefill), { disabled: busy }),
            h(
              'button',
              { type: 'button', class: 'cmcs-btn cmcs-btn--ghost', title: t('ignoreHint'), onclick: () => ignoreItems(toRefill) },
              t('ignoreCount', String(store.copiesToReturn(toRefill))),
            ),
          )
        : ui.primaryButton(t('nothingToRefill'), '', null, { disabled: true }),
    );
  }

  function renderFavorites() {
    const all = Object.values(favorites).sort((a, b) => (b.favoritedAt || 0) - (a.favoritedAt || 0));
    $('fav-empty').hidden = all.length > 0;
    $('fav-search').hidden = all.length === 0;
    for (const id of [...favSelected]) if (!favorites[id]) favSelected.delete(id);
    const multiGame = new Set(all.map((fav) => fav.game)).size > 1;
    const visible = all.filter((fav) => store.favoriteMatches(fav, query));
    const inCartFav = (fav) => inCartStatus(items[fav.articleId]);
    const soldFav = (fav) => fav.unavailable && !inCartFav(fav);

    // Ticked favourites: into the cart together (one job, the big button), or kept as a list.
    const ticked = all.filter((fav) => favSelected.has(fav.articleId));
    const openListForm = () => {
      $('fav-list-form-meta').textContent = CMCS.tn('countFavorites', ticked.length, ticked.length);
      $('fav-list-form').hidden = false;
      $('fav-list-name').focus();
    };
    // What is in the cart already (or sold) is skipped, and said so.
    const toCart = ticked.filter((fav) => !inCartFav(fav) && !soldFav(fav));
    const alreadyIn = ticked.filter(inCartFav).length;

    if (tab === 'fav') {
      const foot = $('foot');
      foot.hidden = !ticked.length;
      const value = toCart.reduce((sum, fav) => sum + (fav.price || 0), 0);
      foot.replaceChildren(
        toCart.length
          ? ui.primaryButton(t('favToCart', String(toCart.length)), store.formatPrice(value), async () => {
              favSelected.clear();
              await addFavoritesToCart(toCart);
            }, { disabled: store.isJobActive(job) })
          : ui.primaryButton(t('favAllInCart'), '', null, { disabled: true }),
      );
    }

    // One head, like the cart tab: how many, what is ticked, and what to do with it.
    const allTicked = visible.length > 0 && visible.every((fav) => favSelected.has(fav.articleId));
    const headText = [
      CMCS.tn('countFavorites', visible.length, visible.length),
      ticked.length ? t('favSelected', String(ticked.length)) : null,
      alreadyIn ? t('favInCartCount', String(alreadyIn)) : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const checkable = store.checkTargets(items, favorites, Infinity, 'favorites').length > 0;
    const head = visible.length
      ? ui.sectionHead(headText, [
          ticked.length ? ui.sectionLink(t('listsSaveOpen'), openListForm) : checkable ? ui.sectionLink(t('checkShort'), () => startCheck('favorites'), { title: t('favCheckNow'), disabled: ui.checkActive(check) }) : null,
          ui.sectionLink(allTicked ? t('selectNone') : t('selectAll'), () => {
            visible.forEach((fav) => (allTicked ? favSelected.delete(fav.articleId) : favSelected.add(fav.articleId)));
            render();
          }),
        ])
      : null;
    // Sold ones together at the bottom, to clear away in one go.
    const soldOnes = visible.filter(soldFav);
    const forSale = visible.filter((fav) => !soldFav(fav));
    const soldHead = soldOnes.length
      ? ui.sectionHead(t('groupUnavailable', soldOnes.length), [ui.sectionLink(t('clearUnavailable'), () => clearSoldFavorites(soldOnes))])
      : null;
    $('fav-list').replaceChildren(
      ...(all.length && !visible.length
        ? [h('p', { class: 'cmcs-muted' }, t('favNoMatches'))]
        : [head, ...forSale.map(favRow), soldHead, ...soldOnes.map(favRow)].filter(Boolean)),
    );

    function favRow(fav) {
            const inCart = inCartFav(fav);
            const sold = soldFav(fav);
            const offer = cm.offerUrl(fav);
            const seller = cm.sellerSearchUrl(fav);
            const facts = [
              multiGame ? store.gameName(fav.game) : null,
              fav.seller,
              fav.available ? t('favAvailable', fav.available) : null,
              // When it was last seen on sale says more than when it was starred.
              fav.lastCheck && fav.lastCheck.at && !sold
                ? t(fav.lastCheck.ok ? 'favForSaleOn' : 'favUnsureOn', formatDate(fav.lastCheck.at))
                : t('favSavedOn', formatDate(fav.favoritedAt)),
            ]
              .filter(Boolean)
              .join(' · ');
            const open = favOpenId === fav.articleId;
            return ui.itemRow(inCart ? { ...fav, status: STATUS.IN_CART } : { ...fav, status: 'offer' }, {
              sold,
              open,
              // A click unfolds the row: everything that does not fit on one line, in full.
              onToggle: () => {
                favOpenId = open ? null : fav.articleId;
                render();
              },
              leading: h('input', {
                type: 'checkbox',
                checked: favSelected.has(fav.articleId),
                'aria-label': fav.name,
                onchange: (event) => {
                  if (event.target.checked) favSelected.add(fav.articleId);
                  else favSelected.delete(fav.articleId);
                  render();
                },
              }),
              note: sold ? t('notAvailableAnymore') : inCart ? t('favInCartNote') : undefined,
              noteTitle: sold ? fav.unavailableMessage || null : null,
              extraMeta: open ? null : facts,
              details: [
                h('p', { class: 'row-hint cmcs-wrap' }, facts),
                h(
                  'div',
                  { class: 'cmcs-item-buttons' },
                  [
                    offer ? ui.detailButton(t('detailOpen'), null, { href: offer }) : null,
                    seller ? ui.detailButton(t('favSellerOffers'), null, { href: seller }) : null,
                  ].filter(Boolean),
                ),
              ],
              actions: [
                inCart || sold ? null : ui.iconButton(t('favAddToCart'), 'cart', () => addFavoritesToCart([fav])),
                ui.iconButton(t('favRemove'), 'starFilled', () => unstar(fav), 'cmcs-icon-btn--star'),
              ].filter(Boolean),
            });
    }
  }

  function renderCarts() {
    $('carts-empty').hidden = carts.length > 0;
    const busy = store.isJobActive(job);
    $('carts-list').replaceChildren(
      ...carts.map((cart) => {
        const value = cart.items.reduce((sum, item) => sum + (item.price || 0) * (item.wantedAmount || item.amount || 1), 0);
        const open = openList === cart.id;
        const meta = CMCS.tn(
          'cartsMeta',
          cart.items.length,
          cart.items.length,
          store.formatPrice(value),
          [cart.game ? store.gameName(cart.game) : t('allGames'), formatDate(cart.updatedAt || cart.createdAt)].join(' · '),
        );
        const head =
          renamingList === cart.id
            ? h(
                'form',
                {
                  class: 'cart-form',
                  onsubmit: (event) => {
                    event.preventDefault();
                    renameList(cart, event.target.elements.name.value);
                  },
                },
                h('input', {
                  name: 'name',
                  class: 'search',
                  type: 'text',
                  maxlength: '80',
                  value: cart.name,
                  'aria-label': t('cartsRename'),
                  onkeydown: (event) => {
                    if (event.key === 'Escape') {
                      renamingList = null;
                      render();
                    }
                  },
                }),
                h('button', { type: 'submit', class: 'cmcs-btn cmcs-btn--small' }, t('cartsSave')),
              )
            : h(
                'button',
                {
                  type: 'button',
                  class: 'saved-cart-head',
                  'aria-expanded': String(open),
                  onclick: () => {
                    openList = open ? null : cart.id;
                    render();
                  },
                },
                h('span', { class: 'saved-cart-title' }, h('span', { class: 'saved-cart-name', title: cart.name }, cart.name), h('span', { class: 'saved-cart-meta' }, meta)),
                ui.icon(open ? 'chevronDown' : 'chevronRight'),
              );
        return h(
          'div',
          { class: 'saved-cart', dataset: { cartId: cart.id } },
          head,
          open
            ? h(
                'div',
                { class: 'saved-cart-items' },
                [...cart.items].sort(bySellerName).map((item) =>
                  ui.itemRow({ ...item, status: 'offer' }, {
                    note: null,
                    extraMeta: item.seller || null,
                    price: store.formatPrice(item.price != null ? item.price * (item.wantedAmount || item.amount || 1) : null),
                    href: cm.offerUrl(item) || item.productUrl,
                  }),
                ),
              )
            : null,
          h(
            'div',
            { class: 'saved-cart-actions' },
            h('button', { type: 'button', class: 'cmcs-btn cmcs-btn--small', disabled: busy, onclick: () => restoreCart(cart) }, t('cartsRestore')),
            h('button', { type: 'button', class: 'cmcs-link', onclick: () => copyText(store.exportText(cart.items, exportOptions)) }, t('exportCopy')),
            h('button', { type: 'button', class: 'cmcs-link', onclick: () => download(`${cart.name}.csv`, store.exportCsv(cart.items, exportOptions), 'text/csv') }, 'CSV'),
            h('span', { style: 'flex:1' }),
            ui.iconButton(t('cartsDelete'), 'close', () => deleteCart(cart)),
          ),
          // Changing the list itself: only when it is open.
          open
            ? h(
                'div',
                { class: 'saved-cart-actions' },
                h('button', { type: 'button', class: 'cmcs-link', title: t('cartsUpdateHint'), onclick: () => updateList(cart) }, t('cartsUpdate')),
                h('button', { type: 'button', class: 'cmcs-link', onclick: () => { renamingList = cart.id; render(); } }, t('cartsRename')),
              )
            : null,
        );
      }),
    );
    if (renamingList) {
      const input = $('carts-list').querySelector('input[name="name"]');
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  function render() {
    renderTabs();
    renderAccount();
    renderJob();
    renderCheck();
    renderFavorites();
    renderCart();
    renderCarts();
    if (tab === 'carts') $('foot').hidden = true;
    noteSeen();
  }

  /** What the Cart tab lists as out of the cart has been seen after a moment. */
  function noteSeen() {
    clearTimeout(seenTimer);
    if (tab !== 'cart') return;
    const ids = Object.values(items)
      .filter((item) => !item.seenAt && !(gameFilter() && item.game !== game) && item.status !== STATUS.IN_CART && item.status !== STATUS.IGNORED)
      .map((item) => item.articleId);
    if (ids.length) seenTimer = setTimeout(() => store.markSeen(ids), SEEN_MS);
  }

  async function load() {
    let thumbs;
    let psa;
    let settings;
    [items, favorites, job, carts, thumbs, meta, psa, check, pruned, settings] = await Promise.all([
      store.getItems(),
      store.getFavorites(),
      store.getJob(),
      store.getCarts(),
      store.getThumbs(),
      store.getMeta(),
      store.getPsa(),
      store.getCheck(),
      store.getPruned(),
      store.getSettings(),
    ]);
    leaveDays = settings.keepReadDays || store.IGNORED_KEEP_DAYS;
    ui.setThumbs(thumbs);
    ui.setPsa(psa.cards);
    // "Opening Cardmarket…" only while that job waits to be picked up.
    if (notice && !store.isJobActive(job)) notice = null;
    render();
  }

  store.onChanged((changes) => {
    if (!store.isHeartbeatOnly(changes)) load();
  });
  await load();
})();
