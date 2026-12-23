// node --test site/tests/js/memory.test.mjs — project memory: the rules (memory.js), the requests
// (client.js) and the dialog (memoryview.js) on a small fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../../public/js/client.js';
import * as memory from '../../public/js/memory.js';

const entry = (id, text = 'Text ' + id, extra = {}) => ({ id, kind: 'note', text, enabled: true, ...extra });
const tick = () => new Promise((r) => setTimeout(r, 0));
const refusal = (code, message = code) => ({ error: { code, message } });

// ---- Rules -------------------------------------------------------------------------------------------
test('limits: 2,000 per entry, 12,000 in all with paused entries counted, 40 entries; the edited entry counts once', () => {
  assert.match(memory.problem([], entry('a', '  \n ')), /Write something/);
  assert.equal(memory.problem([], entry('a', ' ' + 'x'.repeat(2000) + ' ')), '', 'trimmed first');
  assert.match(memory.problem([], entry('a', 'x'.repeat(2001))), /2,000 characters by 1\./);
  assert.match(memory.problem([], entry('a', '😀'.repeat(1001))), /2,000 characters by 2\./,'JavaScript code units');
  const full = [1, 2, 3, 4, 5, 6].map((n) => entry('e' + n, 'x'.repeat(2000), { enabled: n % 2 === 0 }));
  assert.match(memory.problem(full, entry('new', 'x')), /12,000 characters by 1\./);
  assert.equal(memory.problem(full, entry('e1', 'y'.repeat(2000))), '');
  const many = Array.from({ length: 40 }, (_, i) => entry('n' + i, 'x'));
  assert.match(memory.problem(many, entry('new', 'x')), /already has 40/);
  assert.equal(memory.problem(many, entry('n3', 'changed')), '');
});

test('put keeps the order, adds new entries last and leaves the given list alone', () => {
  const list = [entry('a'), entry('b')];
  assert.deepEqual(memory.put(list, entry('a', 'new')).map((e) => e.text), ['new', 'Text b']);
  assert.deepEqual(memory.put(list, entry('c')).map((e) => e.id), ['a', 'b', 'c']);
  assert.deepEqual(memory.without(list, 'a').map((e) => e.id), ['b']);
  assert.equal(list[0].text, 'Text a');
});

test('search: every word, any case, in the text or the kind', () => {
  const list = [entry('a', 'Use SQLite for the cache', { kind: 'decision' }), entry('b', 'Cache is on disk')];
  assert.deepEqual(memory.find(list, 'CACHE').map((e) => e.id), ['a', 'b']);
  assert.deepEqual(memory.find(list, ' decision  cache ').map((e) => e.id), ['a']);
  assert.deepEqual(memory.find(list, '.*'), []);
  assert.equal(memory.find(list, ' ').length, 2);
});

test('after a conflict: saved already, removed, changed elsewhere, or only others changed', () => {
  const base = entry('a', 'old'), draft = entry('a', 'mine');
  assert.equal(memory.reconcile(base, draft, entry('a', 'mine')), 'saved');
  assert.equal(memory.reconcile(null, draft, entry('a', 'mine')), 'saved', 'a save whose answer was lost');
  assert.equal(memory.reconcile(base, draft, undefined), 'removed');
  assert.equal(memory.reconcile(base, draft, entry('a', 'theirs')), 'changed');
  assert.equal(memory.reconcile(base, draft, entry('a', 'old', { enabled: false })), 'changed');
  assert.equal(memory.reconcile(base, draft, entry('a', 'old')), 'kept');
  assert.equal(memory.reconcile(null, draft, undefined), 'kept');
  assert.ok(memory.same(entry('a', 'x\r\ny'), entry('a', 'x\ny')), 'line ends are no change');
});

// ---- Requests ----------------------------------------------------------------------------------------
async function opened(routes = {}) {
  const calls = [];
  const all = {
    'GET /api/session': [200, { user: { sub: '7', name: 'owner' }, csrf: 'tok', categories: [{ id: 'personal', title: 'Personal', icon: 'user', order: 0 }, { id: 'work', title: 'Work', icon: 'case', order: 1 }] }],
    ...routes,
  };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    const r = all[method + ' ' + url.split('?')[0]] || (method === 'GET' ? [200, { providers: [] }] : [404, refusal('not_found')]);
    const [status, body] = typeof r === 'function' ? await r(url, init) : r;
    return { ok: status < 300, status, json: async () => body };
  };
  const client = createClient({ fetch, EventSource: null, storage: null, onSignedOut() {}, timers: { setTimeout: () => 1, clearTimeout() {} } });
  await client.start({ category: 'personal' });
  return { client, routes: all, calls: () => calls.filter((c) => c.url.endsWith('/memory')) };
}
const GARDEN = '/api/personal/projects/Garden/memory';

test('memory is never read with the page; the project name is encoded; a save carries revision, CSRF and only the contract\'s fields', async () => {
  const url = '/api/personal/projects/R%C3%B8d%2Fhave/memory';
  const { client, calls } = await opened({
    ['GET ' + url]: [200, { revision: 'r1', entries: [entry('a', 'A', { junk: 1 })] }],
    ['PUT ' + url]: (u, init) => [200, { revision: 'r2', entries: JSON.parse(init.body).entries }],
  });
  assert.equal(calls().length, 0);
  const m = await client.loadMemory('Rød/have');
  assert.deepEqual(m, { category: 'personal', project: 'Rød/have', revision: 'r1', entries: [entry('a', 'A')] });
  const next = await client.saveMemory(m, [{ ...entry('b', 'B'), extra: true }, ...m.entries]);
  const put = calls().at(-1);
  assert.equal(put.headers['X-CSRF-Token'], 'tok');
  assert.deepEqual(put.body, { revision: 'r1', entries: [entry('b', 'B'), entry('a', 'A')] });
  assert.equal(next.revision, 'r2');
  assert.equal(client.state.busy.memory, false);
});

test('a stale revision, a dropped connection and a broken answer are errors for the dialog, not toasts', async () => {
  const { client, routes, calls } = await opened({ ['PUT ' + GARDEN]: [409, refusal('stale_memory')] });
  const m = { category: 'personal', project: 'Garden', revision: 'r1', entries: [] };
  await assert.rejects(client.saveMemory(m, [entry('a')]), { code: 'stale_memory', status: 409 });
  assert.equal(calls().length, 1, 'never repeated by itself');
  routes['PUT ' + GARDEN] = () => { throw new Error('offline'); };
  await assert.rejects(client.saveMemory(m, [entry('a')]), { code: 'network' });
  routes['GET ' + GARDEN] = [200, { entries: [] }];
  await assert.rejects(client.loadMemory('Garden'), { code: 'bad_answer' });
  assert.equal(client.state.error, null);
  assert.equal(client.state.busy.memory, false);
});

test('answers for a tab that was left, and reads overtaken by a newer one, are dropped', async () => {
  const slow = Promise.withResolvers();
  const { client, routes } = await opened({ ['GET ' + GARDEN]: () => slow.promise, 'GET /api/personal/projects/Shed/memory': [200, { revision: 's', entries: [] }] });
  const first = client.loadMemory('Garden');
  assert.equal((await client.loadMemory('Shed')).project, 'Shed');
  slow.resolve([200, { revision: 'g', entries: [] }]);
  assert.equal(await first, null);

  const read = Promise.withResolvers(), write = Promise.withResolvers();
  routes['GET ' + GARDEN] = () => read.promise;
  routes['PUT ' + GARDEN] = () => write.promise;
  const saving = client.saveMemory({ category: 'personal', project: 'Garden', revision: 'g', entries: [] }, []);
  const loading = client.loadMemory('Garden');
  await client.selectCategory('work');
  await client.selectCategory('personal');   // the same tab again is still a new visit
  read.resolve([200, { revision: 'x', entries: [] }]);
  write.resolve([200, { revision: 'y', entries: [] }]);
  assert.equal(await loading, null);
  assert.equal(await saving, null);
});

test('one save at a time, and it goes to the tab the memory was read from', async () => {
  const gate = Promise.withResolvers();
  const { client, calls } = await opened({ ['PUT ' + GARDEN]: () => gate.promise });
  const m = { category: 'personal', project: 'Garden', revision: 'r1', entries: [] };
  await client.selectCategory('work');
  const first = client.saveMemory(m, [entry('a')]);
  await assert.rejects(client.saveMemory(m, [entry('a')]), { code: 'busy' });
  gate.resolve([200, { revision: 'r2', entries: [entry('a')] }]);
  assert.equal((await first).revision, 'r2');
  assert.deepEqual(calls().map((c) => c.url), [GARDEN]);
});

test('a detached conversation does not follow a project that took its name; restoring the project clears the flag', async () => {
  const chat = (id, extra = {}) => ({ id, title: id, project: 'Garden', busy: false, ...extra });
  let gone = true;
  const open = () => chat('c1', gone ? { projectDetached: true } : {});
  const { client } = await opened({
    'GET /api/personal/conversations': () => [200, { conversations: [open(), chat('c2')] }],
    'GET /api/personal/conversations/c1': () => [200, { conversation: open(), messages: [], approvals: [], cursor: 0 }],
    'GET /api/personal/projects': [200, { projects: [{ name: 'Garden' }] }],
    'PATCH /api/personal/projects/Garden': [200, { name: 'Yard' }],
  });
  await client.openConversation('c1');
  assert.equal(client.state.current.conversation.projectDetached, true);
  await client.renameProject('Garden', 'Yard');
  assert.equal(client.state.current.conversation.project, 'Garden');
  assert.deepEqual(client.state.conversations.map((c) => c.project), ['Garden', 'Yard']);

  gone = false;
  client.state.current.conversation.busy = true;
  await client.refreshProjectLinks();
  assert.equal(client.state.current.conversation.projectDetached, false);
  assert.equal(client.state.current.conversation.busy, true, 'only the project is taken from the answer');
  assert.ok(!client.state.conversations.some((c) => c.projectDetached));
});

// ---- The dialog --------------------------------------------------------------------------------------
// Just enough DOM for dom.js and memoryview.js.
class FakeNode {
  constructor(tag, text) { Object.assign(this, { tag, data: text, childNodes: [], parent: null, attrs: {}, on: {}, className: '', value: '', hidden: false, disabled: false, open: false, scrollTop: 0 }); }
  append(...nodes) { for (const n of nodes) { const c = typeof n === 'string' ? new FakeNode('#text', n) : n; c.remove(); c.parent = this; this.childNodes.push(c); } }
  remove() { if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this); this.parent = null; }
  replaceChildren(...nodes) { for (const c of [...this.childNodes]) c.remove(); this.append(...nodes); }
  get textContent() { return this.tag === '#text' ? this.data : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(t) { this.replaceChildren(...(t ? [String(t)] : [])); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  fire(type, props = {}) {
    const e = { type, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
    e.results = (this.on[type] || []).map((fn) => fn(e));
    return e;
  }
  get isConnected() { return this === document.body || !!this.parent?.isConnected; }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest() { return null; }
  focus() { if (this.isConnected) focused = this; }
  walk() { return [this, ...this.childNodes.flatMap((c) => c.walk())]; }
  querySelector(tag) { return this.walk().slice(1).find((n) => n.tag === tag) || null; }
  showModal() { this.open = true; }
  close() { this.open = false; queueMicrotask(() => this.fire('close')); }
}
let focused = null;
const page = {
  body: new FakeNode('body'),
  createElement: (t) => new FakeNode(t), createElementNS: (ns, t) => new FakeNode(t), createTextNode: (s) => new FakeNode('#text', String(s)),
  get activeElement() { return focused?.isConnected ? focused : page.body; },
};
Object.assign(globalThis, { Node: FakeNode, document: page, window: { addEventListener() {} } });
const dom = await import('../../public/app/js/dom.js');
const { default: memoryView } = await import('../../public/app/js/memoryview.js');

/** The dialog against a server that keeps one memory and checks its revision. */
async function dialog(entries, { fail } = {}) {
  const server = { revision: 1, entries, puts: [], reads: 0, fail };
  let busy;
  const client = {
    state: { category: 'personal' },
    addBusyCheck(f) { busy = f; },
    async loadMemory(project) { server.reads++; await tick(); return { category: 'personal', project, revision: 'r' + server.revision, entries: server.entries }; },
    async saveMemory(m, next) {
      server.puts.push(next);
      await tick();
      const error = server.fail?.();
      if (error) throw error;
      if (m.revision !== 'r' + server.revision) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_memory' });
      server.entries = next;
      server.revision++;
      return { ...m, revision: 'r' + server.revision, entries: next };
    },
  };
  page.body.replaceChildren();
  focused = null;
  const view = memoryView({ dom, client, memory, focusFallback() {}, settings: {} });
  const box = page.body.childNodes[0];
  await view.open('Garden');
  const nodes = (tag) => box.walk().filter((n) => n.tag === tag);
  const button = (label) => nodes('button').find((b) => b.textContent === label || b.attrs['aria-label'] === label);
  return {
    server, box, view, nodes, button, busy: () => busy(),
    click(label) { const b = button(label); assert.ok(b, 'no button: ' + label); return Promise.all(b.fire('click').results); },
    submit: () => Promise.all(nodes('form')[0].fire('submit').results),
    field: () => nodes('textarea')[0],
    type(text) { const f = nodes('textarea')[0]; f.value = text; f.fire('input'); },
    escape: () => box.fire('keydown', { key: 'Escape' }),
    text: () => box.textContent,
  };
}

test('dialog: an empty project gives one way in and no search; an added entry is saved once', async () => {
  const d = await dialog([]);
  assert.match(d.text(), /Nothing saved yet/);
  assert.match(d.text(), /0 shared \/ 0 saved/);
  assert.ok(!d.nodes('input').some((i) => i.attrs.type === 'search'));
  assert.equal(d.server.puts.length, 0);
  await d.click('Add entry');
  d.type('  Use SQLite.  ');
  assert.equal(d.busy(), true, 'a draft keeps the page from leaving');
  const first = d.submit(), second = d.submit();
  assert.ok(d.button('Saving…'));
  await Promise.all([first, second]);
  assert.equal(d.server.puts.length, 1, 'no double save');
  const [saved] = d.server.entries;
  assert.match(saved.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...saved, id: 0 }, { id: 0, kind: 'instruction', text: 'Use SQLite.', enabled: true });
  assert.match(d.text(), /1 shared \/ 1 saved/);
  assert.equal(d.busy(), false);
});

test('dialog: text stays text; paused is a word; the switch writes only its own entry', async () => {
  const d = await dialog([entry('a', '<b>**bold**</b>'), entry('b', 'Second', { enabled: false })]);
  assert.match(d.text(), /<b>\*\*bold\*\*<\/b>/);
  assert.equal(d.nodes('b').length, 0);
  assert.match(d.text(), /Paused/);
  assert.match(d.text(), /1 shared \/ 2 saved/);
  await d.click('Shared: Second');
  assert.deepEqual(d.server.entries.map((e) => [e.id, e.enabled]), [['a', true], ['b', true]]);
  assert.equal(page.activeElement, d.button('Shared: Second'), 'the focus stays on the switch');
  assert.match(d.text(), /2 shared \/ 2 saved/);
});

test('dialog: search narrows the list; no match can be cleared; Escape clears before it closes', async () => {
  const d = await dialog([entry('a', 'Apples'), entry('b', 'Pears')]);
  const search = d.nodes('input')[0];
  search.value = 'pear'; search.fire('input');
  assert.equal(d.nodes('li').length, 1);
  search.value = 'plum'; search.fire('input');
  assert.match(d.text(), /No entries match “plum”/);
  const e = d.escape();
  assert.ok(e.prevented && e.stopped, 'the page behind does not act on the key');
  assert.equal(d.nodes('li').length, 2);
  assert.equal(d.box.open, true);
  d.escape();
  assert.equal(d.box.open, false);
  assert.equal(d.server.reads, 1, 'searching asks nothing');
});

test('dialog: Escape and Close ask before a draft is lost; a forced close brings it back', async () => {
  const d = await dialog([entry('a', 'Old')]);
  await d.click('Edit: Old');
  d.type('New text');
  d.escape();
  assert.match(d.text(), /Discard your unsaved changes/);
  assert.equal(d.box.open, true);
  d.escape();
  assert.equal(d.field().value, 'New text');
  assert.ok(d.button('Save entry'), 'Escape on the question keeps editing');
  await d.click('Close project memory');
  assert.equal(d.box.open, true);
  await d.click('Keep editing');
  d.box.close();
  await tick();
  assert.equal(d.box.open, true);
  assert.equal(d.field().value, 'New text');
  await d.click('Close project memory');
  await d.click('Discard');
  assert.equal(d.box.open, false);
  assert.equal(d.busy(), false);
  assert.equal(d.server.puts.length, 0);
});

test('dialog: a failed save keeps the text, and Try again sends the same entry', async () => {
  let down = true;
  const d = await dialog([], { fail: () => down && Object.assign(new Error('The connection to the server failed.'), { status: 0, code: 'network' }) });
  await d.click('Add entry');
  d.type('Keep me');
  await d.submit();
  assert.match(d.text(), /connection to the server failed\. Your text is still here/);
  assert.equal(d.field().value, 'Keep me');
  down = false;
  await d.click('Try again');
  await tick(); await tick();
  assert.equal(d.server.puts[0][0].id, d.server.puts[1][0].id);
  assert.equal(d.server.entries.length, 1);
});

test('dialog: an entry edited elsewhere is shown and never overwritten without a second, explicit save', async () => {
  const d = await dialog([entry('a', 'Old')]);
  await d.click('Edit: Old');
  d.type('Mine');
  d.server.entries = [entry('a', 'Theirs'), entry('b', 'Another')];
  d.server.revision++;
  await d.submit();
  assert.match(d.text(), /changed somewhere else, so nothing was saved/);
  assert.equal(d.server.entries[0].text, 'Theirs');
  await d.click('Load latest');
  assert.equal(d.field().value, 'Mine');
  assert.match(d.text(), /Latest saved version/);
  assert.match(d.text(), /Theirs/);
  assert.equal(d.server.puts.length, 1, 'loading writes nothing');
  assert.ok(d.button('Replace with my version'));
  assert.ok(d.box.walk().some((n) => n.className === 'memoryFoot replacing'), 'the long label has its own layout');
  assert.equal(d.box.scrollTop, 0, 'a short window shows the notice');
  await d.submit();
  assert.deepEqual(d.server.entries.map((e) => e.text), ['Mine', 'Another'], 'the other new entry is kept');
});

test('dialog: the words say when sharing starts and promise nothing about earlier messages', async () => {
  const d = await dialog([]);
  assert.match(d.text(), /Shared entries go to all AIs when you send your next message\./);
  assert.match(d.text(), /Earlier chats may retain shared entries\./);
  assert.doesNotMatch(d.text(), /For example/);
  await d.click('Add entry');
  assert.match(d.text(), /Shared from your next message\./);
  await d.click('Share with every AI in this project');
  assert.match(d.text(), /Paused\. Only you can see this entry here\./);
});

test('dialog: delete asks in place; No keeps the entry', async () => {
  const d = await dialog([entry('a', 'One'), entry('b', 'Two')]);
  await d.click('Edit: One');
  await d.click('Delete');
  assert.match(d.text(), /Delete this entry\?/);
  await d.click('Keep entry');
  assert.equal(d.server.puts.length, 0);
  await d.click('Delete');
  await d.click('Delete entry');
  assert.deepEqual(d.server.entries.map((e) => e.id), ['b']);
  assert.match(d.text(), /1 shared \/ 1 saved/);
});
