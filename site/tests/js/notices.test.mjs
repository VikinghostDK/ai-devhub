// node --test site/tests/js/notices.test.mjs — notifications: what is news, permission, and one telling
// for several open pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWatcher, createNotices, shownState, wording } from '../../public/js/notices.js';
import { createClient } from '../../public/js/client.js';

const chat = (id, state = 'working', since = 200, title = 'Harbor dashboard') => ({ id, state, since, title, providers: [], members: [] });
const kinds = (r) => r.events.map((e) => e.kind + ' ' + e.id + (e.seen ? ' seen' : ''));

// ---- What is news ----------------------------------------------------------------------------------------
test('what was so when the page loaded is no news, also when the first read came back empty', () => {
  const w = createWatcher({ loadedAt: 100 });
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting', 50)], home: [] })), []);
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting', 50)], home: [chat('b', 'waiting', 50)] })), []);
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting', 50), chat('c', 'waiting')], home: [chat('b', 'waiting', 50)] })), ['decision c']);
});

test('a decision is news every time the state turns; finished needs two reads', () => {
  const w = createWatcher({ loadedAt: 100 });
  w.read({ work: [chat('a')] });
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting')] })), ['decision a']);
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting')] })), []);
  w.read({ work: [chat('a')] });
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting')] })), ['decision a']);
  const gone = w.read({ work: [] });
  assert.deepEqual([kinds(gone), gone.missing], [[], true]);
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting')] })), [], 'a slow runner had answered with nothing');
  w.read({ work: [] });
  assert.deepEqual(kinds(w.read({ work: [] })), ['finished a']);
  assert.deepEqual(kinds(w.read({ work: [] })), []);
});

test('an answer that ended and a new one that began between two reads', () => {
  const w = createWatcher({ loadedAt: 100 });
  w.read({ work: [chat('a', 'waiting', 200)] });
  assert.deepEqual(kinds(w.read({ work: [chat('a', 'waiting', 300)] })), ['finished a', 'decision a']);
});

test('what the person saw happen is marked, and only for that answer', () => {
  const w = createWatcher({ loadedAt: 100 });
  w.read({ work: [chat('a')] });
  w.look('work', 'a', 'working');
  assert.equal(w.look('work', 'a', 'idle').kind, 'finished');
  assert.equal(w.look('work', 'a', 'idle'), null);
  w.read({ work: [] });
  assert.deepEqual(kinds(w.read({ work: [] })), ['finished a seen']);
  w.look('work', 'a', 'idle');
  w.read({ work: [chat('a', 'working', 300)] });
  w.read({ work: [] });
  assert.deepEqual(kinds(w.read({ work: [] })), ['finished a'], 'idle was seen before this answer began');
});

test('what the open conversation shows', () => {
  const cur = (x) => ({ conversation: { busy: false }, messages: [], approvals: [], ...x });
  assert.equal(shownState(cur()), 'idle');
  assert.equal(shownState(cur({ conversation: { busy: true } })), 'working');
  assert.equal(shownState(cur({ conversation: { busy: true }, approvals: [{ state: 'pending' }] })), 'waiting');
});

test('the words: the tab and the title, nothing else', () => {
  assert.deepEqual(wording({ kind: 'decision', title: 'Harbor dashboard' }, 'Work'), { title: 'Decision needed', body: 'Work · Harbor dashboard' });
  assert.deepEqual(wording({ kind: 'finished', title: '' }, 'Work'), { title: 'Answer finished', body: 'Work · New conversation' });
});

// ---- Settings and telling ----------------------------------------------------------------------------------
/** One browser: shared storage, locks and permission; page() opens a page in it. */
function browser({ permission = 'default', answer = 'granted', locks = true, throws = false } = {}) {
  const store = new Map(), told = [], held = new Map(), b = { asked: 0, told, clock: 1000, permission };
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } };
  const lockApi = { async request(name, opts, fn) {
    if (typeof opts === 'function') return opts({});
    if (opts.ifAvailable) return fn(held.get(name) ? null : {});
    held.set(name, (held.get(name) || 0) + 1);
    try { return await fn({}); } finally { held.set(name, held.get(name) - 1); }
  } };
  class Notification { constructor(title, o) { if (throws) throw new TypeError('Illegal constructor'); Object.assign(this, { title, ...o }); told.push(this); } close() { this.closed = true; }
    static get permission() { return b.permission; } static async requestPermission() { b.asked++; if (b.permission === 'default') b.permission = answer; return b.permission; } }
  b.page = (extra = {}) => {
    const p = { view: null, opened: [], refreshed: 0 };
    p.notices = createNotices({ storage, locks: locks ? lockApi : null, Notification, secure: true, now: () => b.clock, setTimeout: (f) => f(),
      viewing: () => p.view, tabTitle: () => 'Work', open: (...a) => p.opened.push(a), refresh: () => { p.refreshed++; }, ...extra });
    return p;
  };
  return b;
}
const looking = (id, state = 'working') => ({ category: 'work', id, current: { conversation: { busy: state !== 'idle' }, messages: [], approvals: state === 'waiting' ? [{ state: 'pending' }] : [] } });

test('permission is asked only by the click, once; the choice is kept on the device', async () => {
  const b = browser(), p = b.page();
  await p.notices.read({ work: [] });
  assert.deepEqual([b.asked, p.notices.isOn('finished'), p.notices.problem()], [0, false, '']);
  assert.equal(await p.notices.turn('finished', true), '');
  assert.equal(b.asked, 1);
  await p.notices.turn('decision', true);
  assert.equal(b.asked, 1);
  await p.notices.turn('finished', false);
  const again = b.page().notices;
  assert.deepEqual([again.isOn('finished'), again.isOn('decision')], [false, true]);
  b.permission = 'denied';
  assert.equal(again.isOn('decision'), false, 'taken back in the browser');
  assert.match(again.problem(), /blocks/);
});

test('blocked, dismissed, plain HTTP and unsupported are said in a sentence and stay off', async () => {
  const sentence = async (b, extra) => { const n = b.page(extra).notices, s = await n.turn('finished', true); return [s, n.isOn('finished')]; };
  let r = await sentence(browser({ answer: 'denied' }));
  assert.match(r[0], /blocks/); assert.equal(r[1], false);
  r = await sentence(browser({ answer: 'default' }));
  assert.match(r[0], /choose Allow/); assert.equal(r[1], false);
  const plain = browser();
  r = await sentence(plain, { secure: false });
  assert.match(r[0], /HTTPS/); assert.deepEqual([r[1], plain.asked], [false, 0]);
  assert.match((await sentence(browser(), { Notification: undefined }))[0], /cannot show/);
  assert.match((await sentence(browser(), { userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/145 Mobile' }))[0], /cannot show/);
});

for (const locks of [true, false]) test('several pages tell an event once' + (locks ? '' : ', also without Web Locks'), async () => {
  const b = browser({ permission: 'granted', locks }), pages = [b.page(), b.page()];
  await pages[0].notices.turn('finished', true); await pages[0].notices.turn('decision', true);
  const read = async (list) => { b.clock += 10; for (const p of pages) await p.notices.read({ work: list }, b.clock); };
  await read([chat('a')]);
  await read([chat('a', 'waiting')]);
  await read([chat('a', 'waiting')]);
  assert.deepEqual(b.told.map((n) => n.title + ' ' + n.body), ['Decision needed Work · Harbor dashboard']);
  await read([chat('a')]);
  await read([chat('a', 'waiting')]);
  assert.equal(b.told.length, 2, 'the next decision of the same answer is news again');
  await read([]);
  assert.equal(pages[0].refreshed, 1, 'one more look instead of a new rhythm');
  await read([]);
  assert.deepEqual(b.told.map((n) => n.title).slice(2), ['Answer finished']);
  b.told[2].onclick();
  assert.deepEqual([...pages[0].opened, ...pages[1].opened], [['work', 'a']]);
});

test('nothing while a page shows the conversation, or when the person saw it happen', async () => {
  const b = browser({ permission: 'granted' }), one = b.page(), two = b.page();
  await one.notices.turn('finished', true); await one.notices.turn('decision', true);
  const read = async (p, list) => p.notices.read({ work: list }, b.clock += 10);
  await read(one, [chat('a')]); await read(two, [chat('a')]);
  two.view = looking('a'); two.notices.look();
  await read(one, [chat('a', 'waiting')]);
  assert.deepEqual(b.told, [], 'the other page is looked at');
  // Finished in view, then the person leaves before any page has read the activity again.
  two.view = looking('a', 'idle'); two.notices.look();
  two.view = null; two.notices.look();
  await read(one, []); await read(one, []); await read(two, []); await read(two, []);
  assert.deepEqual(b.told, []);
  await read(one, [chat('b', 'waiting', 5000)]);
  assert.equal(b.told.length, 1);
});

test('off means silent; a browser that refuses the constructor is found out', async () => {
  const b = browser({ permission: 'granted' }), p = b.page();
  await p.notices.read({ work: [chat('a')] });
  await p.notices.read({ work: [chat('a', 'waiting')] });
  assert.deepEqual(b.told, []);
  const bad = browser({ permission: 'granted', throws: true }), q = bad.page();
  await q.notices.turn('decision', true);
  await q.notices.read({ work: [chat('a')] });
  await q.notices.read({ work: [chat('a', 'waiting')] });
  assert.equal(q.notices.status(), 'unsupported');
});

test('client: readers hear every read of the activity, and no request is added', async () => {
  let asked = 0;
  const fetch = async (url) => { if (url === '/api/activity') asked++;
    return { ok: true, status: 200, json: async () => (url === '/api/session' ? { user: {}, csrf: 't', categories: [{ id: 'work', order: 0 }] } : url === '/api/activity' ? { activity: { work: [] } } : {}) }; };
  const c = createClient({ fetch, EventSource: null, storage: null, document: null, timers: { setTimeout: () => 1, clearTimeout() {} }, pollTimers: { setTimeout: () => 1, clearTimeout() {} } });
  const reads = [];
  c.onActivity((list) => reads.push(list));
  await c.start({});
  await c.refreshActivity();
  assert.ok(asked >= 1);
  assert.equal(reads.length, asked);
  assert.deepEqual(reads.at(-1), { work: [] });
});
