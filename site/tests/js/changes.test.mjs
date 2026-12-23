// node --test site/tests/js/changes.test.mjs — Review changes: the line diff (diff.js), and the row and
// dialog (changesview.js) on a small fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as diff from '../../public/js/diff.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
const { diffLines, foldRows, lineEndings, summarize } = diff;

// ---- The diff ----------------------------------------------------------------------------------------
const side = (rows, skip) => rows.filter((r) => r.type !== skip).map((r) => r.text).join('');
const short = (rows) => rows.map((r) => ({ same: ' ', add: '+', del: '-' })[r.type] + r.text.trimEnd());

test('diff: a changed line keeps its context and both line numbers', () => {
  const { rows, simplified } = diffLines('a\nb\nc\n', 'a\nB\nc\nd\n');
  assert.deepEqual(short(rows), [' a', '-b', '+B', ' c', '+d']);
  assert.deepEqual(rows.map((r) => [r.a, r.b]), [[1, 1], [2, null], [null, 2], [3, 3], [null, 4]]);
  assert.equal(simplified, false);
});

test('diff: added, deleted, empty and equal texts; endings and a missing last newline are changes', () => {
  assert.deepEqual(short(diffLines(null, 'x\ny').rows), ['+x', '+y']);
  assert.deepEqual(short(diffLines('x\n', null).rows), ['-x']);
  assert.deepEqual(diffLines('', '').rows, []);
  assert.deepEqual(diffLines('x\n', 'x\n').rows.map((r) => r.type), ['same']);
  assert.deepEqual(diffLines('x', 'x\n').rows.map((r) => r.type), ['del', 'add']);
  assert.deepEqual(diffLines('x\r\n', 'x\n').rows.map((r) => r.type), ['del', 'add']);
  assert.deepEqual(['a\r\nb\r\n', 'a\n', 'a\r\nb\n', 'a', null, '\n'].map(lineEndings), ['crlf', 'lf', 'mixed', null, null, 'lf']);
});

test('diff: many small texts give back both sides, with the fewest edits', () => {
  let seed = 7;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const text = () => Array.from({ length: next(9) }, () => 'abc'[next(3)] + '\n').join('');
  for (let n = 0; n < 400; n++) {
    const x = text(), y = text(), { rows } = diffLines(x, y);
    assert.equal(side(rows, 'add'), x);
    assert.equal(side(rows, 'del'), y);
    const a = x.split('\n').slice(0, -1), b = y.split('\n').slice(0, -1);
    const lcs = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      lcs[i][j] = a[i - 1] === b[j - 1] ? lcs[i - 1][j - 1] + 1 : Math.max(lcs[i - 1][j], lcs[i][j - 1]);
    }
    assert.equal(rows.filter((r) => r.type === 'same').length, lcs[a.length][b.length]);
  }
});

test('diff: bounded; above the edit limit it is simplified but still complete, above the size it is refused', () => {
  const lines = (p, n) => Array.from({ length: n }, (_, i) => p + i + '\n').join('');
  const x = 'top\n' + lines('a', 50) + 'mid\n' + lines('c', 50) + 'end\n', y = 'top\n' + lines('b', 50) + 'mid\n' + lines('d', 50) + 'end\n';
  const r = diffLines(x, y, { ...diff.LIMITS, edits: 20 });
  assert.equal(r.simplified, true);
  assert.equal(side(r.rows, 'add'), x);
  assert.equal(side(r.rows, 'del'), y);
  assert.equal(diffLines(lines('x', 15000), lines('y', 15000)), null);
  assert.equal(diffLines('x'.repeat(diff.LIMITS.chars), 'y'), null);
});

test('folds: three lines of context, short gaps stay open, nothing is lost', () => {
  const lines = Array.from({ length: 40 }, (_, i) => 'l' + i + '\n');
  const now = [...lines]; now[10] = 'x\n'; now[19] = 'y\n';
  const { rows } = diffLines(lines.join(''), now.join(''));
  const folded = foldRows(rows);
  assert.deepEqual(folded.filter((x) => x.fold).map((x) => x.fold.length), [7, 17], 'the gap of eight is not folded');
  assert.deepEqual(folded.flatMap((x) => x.fold || [x]), rows);
});

const file = (path, extra = {}) => ({ path, status: 'modified', member: null, additions: 1, deletions: 1, binary: false, restored: false, ...extra });

test('totals leave out restored and binary files and never show a partial sum', () => {
  assert.deepEqual(summarize([file('a', { additions: 4 }), file('b', { restored: true }), file('c', { binary: true, additions: null, deletions: null })]),
    { files: 3, restored: 1, additions: 4, deletions: 1 });
  assert.equal(summarize([file('a'), file('b', { additions: null })]).additions, null);
});

// ---- The row and the dialog ----------------------------------------------------------------------------
class FakeNode {
  constructor(tag, text) { Object.assign(this, { tag, data: text, childNodes: [], parent: null, attrs: {}, on: {}, className: '', value: '', disabled: false, open: false, scrollTop: 0 }); }
  append(...nodes) { for (const n of nodes) { const c = typeof n === 'string' ? new FakeNode('#text', n) : n; c.remove(); c.parent = this; this.childNodes.push(c); } }
  remove() { if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this); this.parent = null; }
  replaceChildren(...nodes) { for (const c of [...this.childNodes]) c.remove(); this.append(...nodes); }
  replaceWith(...nodes) { const p = this.parent, i = p.childNodes.indexOf(this); p.childNodes.splice(i, 1, ...nodes); this.parent = null; for (const n of nodes) n.parent = p; }
  get textContent() { return this.tag === '#text' ? this.data : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(t) { this.replaceChildren(...(t !== '' ? [String(t)] : [])); }
  get dataset() { return { review: this.attrs['data-review'] }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  fire(type, props = {}) {
    const e = { type, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
    e.results = (this.on[type] || []).map((fn) => fn(e));
    return e;
  }
  get isConnected() { return this === page.body || !!this.parent?.isConnected; }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest() { return null; }
  focus() { if (this.isConnected && !this.disabled) focused = this; }
  walk() { return [this, ...this.childNodes.flatMap((c) => c.walk())]; }
  showModal() { this.open = true; }
  // As in a browser: the focus stays on the hidden element until the next frame.
  close() { this.open = false; queueMicrotask(() => this.fire('close')); }
}
let focused = null;
const page = {
  body: new FakeNode('body'),
  createElement: (t) => new FakeNode(t), createElementNS: (ns, t) => new FakeNode(t), createTextNode: (s) => new FakeNode('#text', String(s)),
  querySelectorAll: () => page.body.walk().filter((n) => n.attrs['data-review']),
  get activeElement() { return focused?.isConnected ? focused : page.body; },
};
Object.assign(globalThis, { Node: FakeNode, document: page });
const dom = await import('../../public/app/js/dom.js');
const { default: changesView } = await import('../../public/app/js/changesview.js');

const refusal = (status, message) => Object.assign(new Error(message), { status, code: 'http_' + status });
const review = (files, extra = {}) => ({ messageId: 'm1', branch: null, partial: false, remote: false, files, ...extra });

/** A page on one conversation. `server` answers: list(), detail(path), undo(body). */
async function setup(files, { extra, ...answers } = {}) {
  const listeners = [], calls = [], toasts = [];
  const conversation = (id, busy = false) => ({ conversation: { id, busy }, messages: [{ id: 'm1', status: 'done' }] });
  const server = {
    list: () => ({ reviews: [review(files, extra)] }),
    detail: (path) => ({ file: files.find((f) => f.path === path), before: 'old\n', after: 'new\n', canUndo: true, reason: null, token: 't-' + path }),
    undo: () => ({ ok: true }), ...answers,
  };
  const state = { category: 'work', current: null, stream: 'open' };
  let busy;
  const client = {
    state,
    subscribe: (fn) => listeners.push(fn),
    addBusyCheck: (f) => { busy = f; },
    categoryPath: (p) => `/api/${state.category}${p}`,
    async api(method, url, body) {
      calls.push({ method, url, body });
      await tick();
      if (method === 'POST') return server.undo(body);
      const q = url.split('?path=')[1];
      return q === undefined ? server.list(url) : server.detail(decodeURIComponent(q));
    },
  };
  const changed = () => listeners.forEach((fn) => fn(state));
  page.body.replaceChildren();
  focused = null;
  let draws = 0, refreshed = 0, inFiles = false;
  const view = changesView({ dom, diff, client, draw: () => draws++, ui: { toast: (t) => toasts.push(t) }, inFiles: () => inFiles, fm: { refresh: () => refreshed++ }, focusFallback() {} });
  const box = page.body.childNodes[0];
  const button = (label) => box.walk().find((n) => n.tag === 'button' && (n.textContent === label || n.attrs['aria-label'] === label));
  state.current = conversation('c1');
  changed();
  await tick(); await tick();
  return {
    server, calls, toasts, state, view, box, button, changed, conversation,
    draws: () => draws, refreshed: () => refreshed, busy: () => busy(), files: (on) => { inFiles = on; },
    posts: () => calls.filter((c) => c.method === 'POST'),
    lists: () => calls.filter((c) => c.url.endsWith('/changes')),
    text: () => box.textContent,
    async open() { const row = view.row('m1'); page.body.append(row); row.fire('click'); await settle(); return row; },
    async click(label) { const b = button(label); assert.ok(b, 'no button: ' + label); assert.equal(b.disabled, false, label + ' is disabled'); b.fire('click'); await settle(); },
    escape: () => box.fire('keydown', { key: 'Escape' }),
  };
}
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

test('row: only under the affected answer, with counts when known; the list is read once', async () => {
  const p = await setup([file('src/a.js', { additions: 12, deletions: 4 }), file('b.js', { restored: true })]);
  assert.equal(p.view.row('other'), null);
  assert.equal(p.view.key('other'), '');
  assert.match(p.view.row('m1').textContent, /Review changes2 files\+12−41 restored/);
  p.changed(); p.changed();
  assert.equal(p.lists().length, 1);
  assert.equal(p.lists()[0].url, '/api/work/conversations/c1/changes');
});

test('list: read again when a run ends; a late answer for a left conversation is dropped; errors stay silent', async () => {
  const p = await setup([file('a')]);
  p.state.current.conversation.busy = true; p.changed();
  p.state.current.messages.push({ id: 'm2', status: 'running' }); p.changed();
  p.state.current.messages[1].status = 'done'; p.changed();
  assert.equal(p.lists().length, 1, 'the run is still going');
  p.state.current.conversation.busy = false; p.changed();
  assert.equal(p.lists().length, 2);
  await settle();

  const slow = Promise.withResolvers();
  p.server.list = (url) => (url.includes('/c2/') ? slow.promise : Promise.reject(refusal(404, 'Not found')));
  p.state.current = p.conversation('c2'); p.changed();
  assert.equal(p.view.row('m1'), null, 'nothing of the last conversation');
  p.state.current = p.conversation('c3'); p.changed();
  slow.resolve({ reviews: [review([file('late')])] });
  await settle();
  assert.equal(p.view.row('m1'), null);
  assert.deepEqual(p.toasts, []);
});

test('dialog: names stay text, the path is encoded, scope notes are shown, Escape closes and returns the focus', async () => {
  const path = 'src/<b>x</b> & y.js';
  const p = await setup([file(path, { member: 'Sam' })], { extra: { branch: 'main', partial: true, remote: true } });
  const row = await p.open();
  assert.equal(p.calls.at(-1).url, '/api/work/conversations/c1/changes/m1?path=' + encodeURIComponent(path));
  for (const words of [/1 file/, /main/, /Sam/, /Local work folder only/, /SSH changes aren’t included\./, /may be incomplete/, /<b>x<\/b>/]) assert.match(p.text(), words);
  assert.equal(p.box.walk().filter((n) => n.tag === 'b').length, 0);
  assert.deepEqual(p.box.walk().filter((n) => n.tag === 'tr').map((n) => n.className), ['del', 'add']);
  const e = p.escape();
  assert.ok(e.prevented && e.stopped);
  assert.equal(p.box.open, false);
  await settle();
  assert.equal(page.activeElement, row);
});

test('dialog: binary, empty, omitted and too large files say so', async () => {
  const cases = [
    [{ binary: true, additions: null, deletions: null }, { before: null, after: null }, /Binary file/],
    [{ status: 'added' }, { before: null, after: '' }, /Empty file/],
    [{ status: 'deleted' }, { before: '', after: null }, /Empty file/],
    [{}, { before: 'x', after: null }, /Contents not available/],
    [{}, { before: 'x'.repeat(diff.LIMITS.chars), after: 'y' }, /Too large to compare/],
  ];
  for (const [summary, texts, words] of cases) {
    const f = file('f', summary);
    const p = await setup([f], { detail: () => ({ file: f, ...texts, canUndo: false, reason: 'Not kept.', token: null }) });
    await p.open();
    assert.match(p.text(), words);
    assert.match(p.text(), /Not kept\./);
    assert.equal(p.button('Undo file change').disabled, true);
  }
});

test('dialog: the answer for a file that was left does not replace the chosen one', async () => {
  const slow = Promise.withResolvers();
  const files = [file('a'), file('b')];
  const p = await setup(files, { detail: (path) => (path === 'a' ? slow.promise : { file: files[1], before: '', after: 'text of b\n', canUndo: true, reason: null, token: 't' }) });
  await p.open();
  p.box.walk().find((n) => n.tag === 'button' && n.attrs.title === 'b').fire('click');
  await settle();
  slow.resolve({ file: files[0], before: '', after: 'text of a\n', canUndo: true, reason: null, token: 't' });
  await settle();
  assert.match(p.text(), /text of b/);
  assert.doesNotMatch(p.text(), /text of a/);
});

test('undo: needs its own yes, Escape means no, and one yes is one request; then the file is restored', async () => {
  const files = [file('a.js', { status: 'added' })];
  const p = await setup(files);
  await p.open();
  await p.click('Undo file change');
  assert.match(p.text(), /Remove a\.js\?.*deletes the file/);
  assert.equal(page.activeElement, p.button('Cancel'));
  p.escape();
  assert.equal(p.box.open, true);
  assert.equal(p.posts().length, 0);
  await p.click('Undo file change');
  const go = p.button('Remove file');
  p.server.list = () => ({ reviews: [review([{ ...files[0], restored: true }])] });
  go.fire('click'); go.fire('click');
  assert.equal(p.busy(), true);
  await settle();
  assert.deepEqual(p.posts().map((c) => [c.url, c.body]), [['/api/work/conversations/c1/changes/m1/undo', { path: 'a.js', token: 't-a.js' }]]);
  assert.match(p.text(), /has been undone/);
  assert.equal(p.button('Undo file change').disabled, true);
  assert.equal(p.lists().length, 2);
  assert.match(p.view.row('m1').textContent, /Restored/);
  assert.equal(p.busy(), false);
});

test('undo: a refusal or a lost connection is shown, read again and never repeated', async () => {
  for (const [error, words] of [[refusal(409, 'The file changed since.'), /a: The file changed since\./], [refusal(0, 'offline'), /unknown whether a was undone/]]) {
    const p = await setup([file('a')], { undo: () => { throw error; } });
    await p.open();
    await p.click('Undo file change');
    const before = p.calls.length;
    await p.click('Revert file');
    assert.match(p.text(), words);
    assert.equal(p.posts().length, 1);
    assert.deepEqual(p.calls.slice(before + 1).map((c) => c.method), ['GET', 'GET']);
    assert.equal(p.box.open, true);
  }
});

test('undo: locked while a run is going, also when the question is already open', async () => {
  const p = await setup([file('a')]);
  await p.open();
  await p.click('Undo file change');
  p.state.current.conversation.busy = true; p.changed();
  assert.equal(p.button('Revert file'), undefined);
  assert.equal(p.button('Undo file change').disabled, true);
  assert.match(p.text(), /when the current run finishes/);
  p.state.current.conversation.busy = false; p.changed();
  assert.equal(p.button('Undo file change').disabled, true, 'the token is read again first');
  await settle();
  assert.equal(p.button('Undo file change').disabled, false);
});

test('undo: closing meanwhile is safe; the result is told and Files is read again when it is on show', async () => {
  const slow = Promise.withResolvers();
  const p = await setup([file('a')], { undo: () => slow.promise });
  await p.open();
  await p.click('Undo file change');
  await p.click('Revert file');
  p.escape();
  p.files(true);
  slow.resolve({ ok: true });
  await settle();
  assert.equal(p.box.open, false);
  assert.deepEqual(p.toasts, ['Undone: a']);
  assert.equal(p.refreshed(), 1);

  await p.open();
  p.state.current = p.conversation('c2'); p.changed();
  assert.equal(p.box.open, false, 'another conversation closes the dialog');
});
