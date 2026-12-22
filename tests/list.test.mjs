/*
 * The saved list without a browser: how many copies you want, what you have
 * seen, and when it leaves the list by itself (the real store.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const STORE = fs.readFileSync(new URL('../src/shared/store.js', import.meta.url), 'utf8');
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function open(items, { settings = {}, job = null } = {}) {
  const local = new Map([['cmcs.items', items], ['cmcs.settings', settings], ['cmcs.job', job]]);
  const chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries((keys == null ? [...local.keys()] : [].concat(typeof keys === 'object' && !Array.isArray(keys) ? Object.keys(keys) : keys)).filter((k) => local.has(k)).map((k) => [k, clone(local.get(k))])),
        set: async (entries) => Object.entries(entries).forEach(([k, v]) => local.set(k, clone(v))),
        remove: async (keys) => [].concat(keys).forEach((k) => local.delete(k)),
      },
      onChanged: { addListener() {} },
    },
    i18n: { getMessage: () => '' },
    permissions: { contains: async () => false },
  };
  const context = vm.createContext({ chrome, console, URL, setTimeout, clearTimeout, navigator: {} });
  vm.runInContext(STORE, context, { filename: 'store.js' });
  return { store: context.CMCS.store, items: () => local.get('cmcs.items') };
}
const card = (extra) => ({ articleId: '1', name: 'Bog', game: 'Magic', amount: 1, wantedAmount: 1, status: 'missing', ...extra });

describe('how many copies you want', () => {
  it('a list with more copies than in the cart: the rest goes in too', async () => {
    const t = open({ 1: card({ status: 'in_cart' }) });
    await t.store.ensureItems([card({ amount: 4, wantedAmount: 4 })]);
    const item = t.items()[1];
    assert.deepEqual([item.status, item.amount, item.wantedAmount], ['partial', 1, 4]);
    assert.equal(t.store.refillAmount(item), 3);
  });

  it('a list with fewer never lowers it; a missing article takes the most', async () => {
    const t = open({ 1: card({ status: 'in_cart', amount: 4, wantedAmount: 4 }), 2: card({ articleId: '2' }) });
    await t.store.ensureItems([card({ amount: 2, wantedAmount: 2 }), card({ articleId: '2', amount: 3, wantedAmount: 3 })]);
    assert.deepEqual([t.items()[1].status, t.items()[1].wantedAmount], ['in_cart', 4]);
    assert.equal(t.store.refillAmount(t.items()[2]), 3);
  });

  it('a favourite stays one copy', async () => {
    const t = open({ 1: card({ status: 'in_cart' }) });
    await t.store.ensureItems([card({ wantedAmount: 4 }), card({ articleId: '2', wantedAmount: 4 })], { viaFavorite: true });
    assert.equal(t.items()[1].wantedAmount, 1);
    assert.equal(t.items()[2].wantedAmount, 1);
  });
});

describe('what you have seen leaves by itself', () => {
  const run = async (items, options) => {
    const t = open(items, options);
    const removed = await t.store.expireSeen(NOW);
    return { removed: Array.from(removed, (item) => item.articleId), left: t.items() };
  };

  it('a week after you saw it, not before, and not what you did not see', async () => {
    const { removed, left } = await run({
      1: card({ seenAt: NOW - 8 * DAY }),
      2: card({ articleId: '2', seenAt: NOW - 6 * DAY }),
      3: card({ articleId: '3', missingSince: NOW - 90 * DAY }),
      4: card({ articleId: '4', status: 'in_cart', seenAt: NOW - 90 * DAY }),
      5: card({ articleId: '5', seenAt: NOW - 8 * DAY, lastAttempt: { at: NOW - DAY, ok: false } }),
      6: card({ articleId: '6', status: 'ignored', ignoredAt: NOW - 8 * DAY }),
    });
    assert.deepEqual(removed, ['1', '6']);
    assert.deepEqual(Object.keys(left), ['2', '3', '4', '5']);
  });

  it('partly in the cart: it stays, with the copies that are there', async () => {
    const { removed, left } = await run({ 1: card({ status: 'partial', amount: 2, wantedAmount: 4, seenAt: NOW - 8 * DAY }) });
    assert.deepEqual(removed, []);
    assert.deepEqual([left[1].status, left[1].wantedAmount], ['in_cart', 2]);
  });

  it('can be brought back, and then stays as long again', async () => {
    const t = open({ 1: card({ seenAt: NOW - 8 * DAY }) });
    await t.store.notePruned(await t.store.expireSeen(NOW), NOW);
    assert.deepEqual(Object.keys(t.items()), []);
    assert.equal((await t.store.getPruned()).count, 1);
    assert.equal(await t.store.restorePruned(NOW), 1);
    assert.equal(t.items()[1].seenAt, NOW);
    assert.equal(await t.store.getPruned(), null);
  });

  it('never, when you chose that; and never under a running refill', async () => {
    const items = { 1: card({ seenAt: NOW - 90 * DAY }) };
    assert.deepEqual((await run(items, { settings: { keepReadDays: 0 } })).removed, []);
    assert.deepEqual((await run(items, { job: { id: 'j', state: 'running', articleIds: ['1'], startedAt: NOW, heartbeatAt: NOW } })).removed, []);
  });
});

it('the old on/off reminder setting: off stays off, on becomes the small one', async () => {
  assert.equal((await open({}, { settings: { showReminder: false } }).store.getSettings()).reminder, 'off');
  assert.equal((await open({}, { settings: { showReminder: true } }).store.getSettings()).reminder, 'small');
});
