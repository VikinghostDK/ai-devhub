// node --test site/tests/js/workspace.test.mjs — the rules of the workspace beside the chat (js/workspace.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ws from '../../public/js/workspace.js';

const entry = (path, kind = 'file') => ({ name: path.split('/').at(-1), path, kind, size: 1 });
const folder = (path) => entry(path, 'folder');
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), all: m }; };
const TOKEN = 'A'.repeat(40) + '_-9';

test('settings: closed at first, remembered on the device, and damaged or missing storage is no problem', () => {
  const store = memory(), a = ws.createSettings(store);
  assert.deepEqual(a.state, { open: false, width: null, tab: 'files' });
  a.set({ open: true, width: 500, tab: 'output' });
  assert.deepEqual(ws.createSettings(store).state, { open: true, width: 500, tab: 'output' });
  store.setItem('aiws:workspace', '{"open":"yes","width":-4,"tab":"terminal"}');
  assert.deepEqual(ws.createSettings(store).state, { open: false, width: null, tab: 'files' });
  store.setItem('aiws:workspace', '{broken');
  assert.equal(ws.createSettings(store).state.open, false);
  const none = ws.createSettings({ getItem() { throw new Error('off'); }, setItem() { throw new Error('full'); } });
  none.set({ open: true });
  assert.equal(none.state.open, true);
  assert.equal(ws.createSettings(null).state.tab, 'files');
});

test('settings: internet is off for every folder until it is allowed there, and only there', () => {
  const store = memory(), a = ws.createSettings(store);
  assert.equal(a.internet('work:projects/a'), false);
  a.setInternet('work:projects/a', true);
  a.setInternet('work:projects/a', true);
  const b = ws.createSettings(store);
  assert.deepEqual([b.internet('work:projects/a'), b.internet('personal:projects/a'), b.internet('work:projects/b')], [true, false, false]);
  b.setInternet('work:projects/a', false);
  assert.equal(ws.createSettings(store).internet('work:projects/a'), false);
  store.setItem('aiws:workspace:internet', '{"work:projects/a":true}');
  assert.equal(ws.createSettings(store).internet('work:projects/a'), false);
});

test('width: both sides keep their smallest width, whatever was chosen in a larger window', () => {
  assert.deepEqual(ws.panelWidth(null, 1000), { min: 360, max: 580, now: 460 });
  assert.equal(ws.panelWidth(2000, 1000).now, 580);
  assert.equal(ws.panelWidth(10, 1000).now, 360);
  assert.equal(ws.panelWidth(500.4, 1000).now, 500);
  assert.deepEqual(ws.panelWidth(500, 700), { min: 360, max: 360, now: 360 });
});

test('tree: folders are read when opened, sorted, and an older or foreign answer changes nothing', () => {
  const t = ws.createTree();
  assert.deepEqual(t.rows(), []);
  t.reset('p');
  const first = t.ask('p'), second = t.ask('p');
  assert.equal(t.got('p', first, [entry('p/old')]), false);
  assert.equal(t.rows()[0].note, 'loading');
  assert.equal(t.got('p', second, [entry('p/b10.js'), entry('p/b2.js'), folder('p/src'), folder('p/empty')]), true);
  assert.deepEqual(t.rows().map((r) => [r.entry.name, r.level, r.pos, r.size, r.open]), [['empty', 1, 1, 4, false], ['src', 1, 2, 4, false], ['b2.js', 1, 3, 4, null], ['b10.js', 1, 4, 4, null]]);
  assert.equal(t.toggle('p/src'), true);
  const turn = t.ask('p/src');
  assert.equal(t.rows()[2].note, 'loading');
  t.got('p/src', turn, [entry('p/src/a.js')]);
  assert.equal(t.rows()[2].parent, 'p/src');
  assert.equal(t.toggle('p/src'), false);
  assert.equal(t.toggle('p/src'), false);                 // known already: open without another read
  assert.deepEqual(t.shown(), ['p', 'p/src']);
  const late = t.ask('p');
  t.reset('q');
  assert.equal(t.got('p', late, [entry('p/x')]), false);
  assert.equal(t.rows().length, 1);
});

test('tree: empty and unreadable folders say so; a folder that is gone is forgotten with what was in it', () => {
  const t = ws.createTree();
  t.reset('p');
  t.got('p', t.ask('p'), [folder('p/a'), folder('p/b')]);
  t.toggle('p/a'); t.got('p/a', t.ask('p/a'), []);
  t.toggle('p/b'); t.failed('p/b', t.ask('p/b'), 'No access.');
  assert.deepEqual(t.rows().map((r) => r.note || r.entry.name), ['a', 'empty', 'b', 'error']);
  assert.equal(t.rows()[3].text, 'No access.');
  // What was read stays when reading it again fails.
  t.failed('p', t.ask('p'), 'x');
  assert.equal(t.rows().length, 4);
  t.got('p', t.ask('p'), [folder('p/b')]);
  assert.deepEqual(t.shown(), ['p', 'p/b']);
  assert.equal(t.folder('p/a'), null);
});

test('tree: a file further down is shown by opening the folders above it', () => {
  const t = ws.createTree();
  t.reset('p');
  assert.deepEqual(t.reveal('p/a/b/c.js'), ['p/a', 'p/a/b']);
  assert.deepEqual(t.reveal('p/a/b', true), ['p/a', 'p/a/b']);
  assert.deepEqual(t.reveal('other/a.js'), []);
});

test('tree keys: arrows, Home, End, Enter, letters, and steps into and out of folders', () => {
  const t = ws.createTree();
  t.reset('p');
  t.got('p', t.ask('p'), [folder('p/lib'), folder('p/src'), entry('p/a.js'), entry('p/b.js')]);
  t.toggle('p/src'); t.got('p/src', t.ask('p/src'), [entry('p/src/x.js')]);
  const key = (at, k) => ws.treeKey(t.rows(), at, k);
  assert.deepEqual(key('p/lib', 'ArrowDown'), { focus: 'p/src' });
  assert.deepEqual(key('p/lib', 'ArrowUp'), { focus: 'p/lib' });
  assert.deepEqual(key('p/b.js', 'ArrowDown'), { focus: 'p/b.js' });
  assert.deepEqual(key('p/a.js', 'Home'), { focus: 'p/lib' });
  assert.deepEqual(key('p/lib', 'End'), { focus: 'p/b.js' });
  assert.deepEqual(key('p/lib', 'ArrowRight'), { open: 'p/lib' });
  assert.deepEqual(key('p/src', 'ArrowRight'), { focus: 'p/src/x.js' });
  assert.deepEqual(key('p/src/x.js', 'ArrowLeft'), { focus: 'p/src' });
  assert.deepEqual(key('p/src', 'ArrowLeft'), { close: 'p/src' });
  assert.equal(key('p/lib', 'ArrowLeft'), null);
  assert.equal(key('p/a.js', 'ArrowRight'), null);
  assert.deepEqual(key('p/a.js', 'Enter'), { go: 'p/a.js' });
  assert.deepEqual(key('p/a.js', 'l'), { focus: 'p/lib' });
  assert.deepEqual(key('p/a.js', 'B'), { focus: 'p/b.js' });
  assert.equal(key('p/a.js', 'z'), null);
  assert.equal(key('p/a.js', 'F5'), null);
  assert.equal(ws.treeKey([], null, 'Home'), null);
  // An open folder that is empty or still loading: the note is no row to stand on.
  t.toggle('p/lib'); t.got('p/lib', t.ask('p/lib'), []);
  assert.equal(key('p/lib', 'ArrowRight'), null);
  t.failed('p/src', t.ask('p/src'), 'x');
  assert.deepEqual(key('p/lib', 'ArrowDown'), { focus: 'p/src' });
});

test('preview: index.html at the top, then in the usual folders in their order, else nothing', async () => {
  const project = (tree) => { const asked = []; return { asked, list: async (p) => { asked.push(p); return tree[p] || []; } }; };
  const top = project({ '': [entry('index.html'), folder('dist')] });
  assert.equal(await ws.findPage(top.list), 'index.html');
  assert.deepEqual(top.asked, ['']);
  const built = project({ '': [folder('public'), folder('dist'), folder('build'), folder('src')], dist: [entry('dist/app.js')], build: [], public: [entry('public/index.html')] });
  assert.equal(await ws.findPage(built.list), 'public/index.html');
  assert.deepEqual(built.asked, ['', 'dist', 'build', 'public']);
  assert.equal(await ws.findPage(project({ '': [folder('index.html'), entry('dist')] }).list), null);
});

test('preview: what is typed must stay a path in the folder', () => {
  for (const [text, page] of [['about.html', 'about.html'], ['/dist/', 'dist/index.html'], ['', 'index.html'], ['./a b/c.html', 'a b/c.html'], ['docs', 'docs/index.html'],
    ['../x.html', null], ['a/../../x', null], ['a//b.html', null], ['https://example.com/', null], ['javascript:alert(1)', null], ['a\\b.html', null], ['a\nb', null]]) assert.equal(ws.cleanPage(text), page, text);
  assert.deepEqual(ws.splitPage('dist/a/index.html'), { base: 'dist', rest: 'a/index.html' });
  assert.deepEqual(ws.splitPage('docs/index.html'), { base: '', rest: 'docs/index.html' });
  assert.deepEqual(ws.splitPage('index.html'), { base: '', rest: 'index.html' });
});

test('preview: only an address of exactly /preview/<token>/ on this site is used', () => {
  assert.equal(ws.previewToken(`/preview/${TOKEN}/`), TOKEN);
  for (const bad of [`https://evil.example/preview/${TOKEN}/`, `//evil.example/preview/${TOKEN}/`, `/preview/${TOKEN}`, `/preview/${TOKEN}/x`, `/preview/${TOKEN}/?a`, `/preview/${TOKEN}/#a`, `/preview/${TOKEN}/\n`, ` /preview/${TOKEN}/`,
    '/preview/short/', `/preview/../${TOKEN}/`, `/api/${TOKEN}/`, null, undefined, {}, ['/preview/' + TOKEN + '/']]) assert.equal(ws.previewToken(bad), null, String(bad));
  assert.equal(ws.pageAddress('T', 'a b/c?d#e.html'), '/preview/T/a%20b/c%3Fd%23e.html');
});

test('preview: when a token is over, in any of the usual forms', () => {
  assert.equal(ws.endsAt(1_800_000_000), 1_800_000_000_000);
  assert.equal(ws.endsAt(1_800_000_000_000), 1_800_000_000_000);
  assert.equal(ws.endsAt('2027-01-15T08:00:00Z'), 1_800_000_000_000);
  assert.deepEqual([ws.endsAt(undefined), ws.endsAt('x'), ws.endsAt(NaN)], [0, 0, 0]);
  assert.equal(ws.alive(null), false);
  assert.equal(ws.alive({ expires: 100_000 }, 30_000), true);
  assert.equal(ws.alive({ expires: 100_000 }, 45_000), false);
});

test('news: what a conversation opens with is not news; each later answer counts once', () => {
  const n = ws.createNews(), a = {}, b = {};
  assert.equal(n.answers(a, null), false);
  assert.equal(n.answers(a, ['1']), false);
  assert.equal(n.answers(a, ['1']), false);
  assert.equal(n.answers(a, ['1', '2']), true);
  assert.equal(n.answers(a, ['1', '2']), false);
  assert.equal(n.answers(a, null), false);
  assert.equal(n.answers(a, ['2', '3', '4']), true);
  assert.equal(n.answers(b, null), false);
  assert.equal(n.answers(b, ['9']), false);
  assert.equal(n.answers(a, ['1', '2', '3', '4', '5']), false);
  n.forget();
  assert.equal(n.answers(a, ['6']), false);
});

test('output: commands only, oldest first, what was cut in numbers, and the failed ones', () => {
  const tool = (id, status, output = '', kind = 'command') => ({ id, kind, title: 'run ' + id, status, output });
  const list = ws.commands([{ id: 'm1', tools: [tool('1', 'done', 'ok\n[... 1204 more bytes not kept]'), tool('2', 'done', '', 'file')] }, { id: 'm2' }, { id: 'm3', tools: [tool('1', 'failed', 'no'), tool('3', 'refused'), { id: '4', kind: 'command', status: 'running' }] }]);
  assert.deepEqual(list.map((c) => [c.key, c.title, c.status, c.text, c.cut]), [['m1\n1', 'run 1', 'done', 'ok', 1204], ['m3\n1', 'run 1', 'failed', 'no', 0], ['m3\n3', 'run 3', 'refused', '', 0], ['m3\n4', 'Command', 'running', '', 0]]);
  assert.deepEqual(ws.shownCommands(list, { failed: true }).list.map((c) => c.key), ['m3\n1', 'm3\n3']);
  const last = ws.shownCommands(list, { limit: 1 });
  assert.deepEqual([last.list.map((c) => c.key), last.earlier], [['m3\n4'], 3]);
  assert.deepEqual(ws.commands(undefined), []);
  assert.deepEqual(ws.splitOutput('a [... 5 more bytes not kept] b'), { text: 'a [... 5 more bytes not kept] b', cut: 0 });
});
