/*
 * Cloudflare's "are you human?" check, when it comes up while Cart Saver is
 * putting articles back or looking them up (both only after your own click).
 *
 * Only you can answer it, and only in a page you can see: the background opens
 * that page in a small window, you tick the box there, and what was going on
 * continues where it was. The window closes by itself once the real page
 * loads. Closing it yourself (or Stop) ends the work, as before.
 *
 * The window's state lives in cmcs.challenge: { id, url, at, windowId,
 * state: 'open' | 'passed' | 'closed' } (see src/background/service-worker.js).
 */
(function (root) {
  'use strict';

  const CMCS = (root.CMCS = root.CMCS || {});
  const { cm, store } = CMCS;

  /** Nobody answered for this long: stop waiting. */
  const WAIT_MS = 5 * 60 * 1000;
  /** At most this many windows per job: when passing it does not help, more of them will not either. */
  const MAX_WINDOWS = 2;

  /** Resolves at the next change of the challenge (or after a second). */
  function nextLook() {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        chrome.storage.onChanged.removeListener(changed);
        resolve();
      };
      const changed = (changes) => {
        if (changes[store.KEYS.challenge]) done();
      };
      const timer = setTimeout(done, 1000);
      chrome.storage.onChanged.addListener(changed);
    });
  }

  /** Show the check for `url` and wait for you: 'passed', 'closed', 'cancelled', 'timeout' or 'failed'. */
  async function ask(url, cancelled) {
    const reply = await chrome.runtime.sendMessage({ type: 'cmcs.challenge', url }).catch(() => null);
    if (!reply || !reply.ok) return 'failed';
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until) {
      const now = await store.getChallenge();
      if (!now || now.id !== reply.id) return 'closed';
      if (now.state !== 'open') return now.state;
      if (await cancelled()) {
        chrome.runtime.sendMessage({ type: 'cmcs.challengeClose' }).catch(() => {});
        return 'cancelled';
      }
      await nextLook();
    }
    chrome.runtime.sendMessage({ type: 'cmcs.challengeClose' }).catch(() => {});
    return 'timeout';
  }

  /**
   * For one job: a function that runs a request, and when Cloudflare stops it
   * asks you and runs it again. Safe for adding articles too: a request that
   * Cloudflare stopped never reached Cardmarket.
   */
  function guard({ cancelled = async () => false, onWait = async () => {} } = {}) {
    let windows = 0;
    return async function run(url, send) {
      for (;;) {
        try {
          return await send();
        } catch (err) {
          if (!err || err.kind !== 'challenge' || windows >= MAX_WINDOWS) throw err;
          windows += 1;
          await onWait(true);
          const outcome = await ask(url, cancelled).finally(() => onWait(false));
          if (outcome !== 'passed') throw err;
        }
      }
    };
  }

  /** On every Cardmarket page that loads: when it is the real site, a waiting check is passed. */
  async function report() {
    const now = await store.getChallenge();
    if (!now || now.state !== 'open') return;
    const html = document.documentElement ? document.documentElement.outerHTML : '';
    if (cm.isChallenge(200, html, null) || !document.querySelector('#cart, #account-dropdown, input[name="__cmtkn"], header, nav')) return;
    await chrome.runtime.sendMessage({ type: 'cmcs.challengePassed' }).catch(() => {});
  }

  /** Bring the window to the front again. */
  const show = () => chrome.runtime.sendMessage({ type: 'cmcs.challengeShow' }).catch(() => {});

  CMCS.human = { guard, report, show };
})(globalThis);
