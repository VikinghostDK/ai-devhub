// node --test site/tests/js/files.test.mjs — files.js against a fake client API and a fake XMLHttpRequest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFileManager, previewKind, parentOf, MAX_PROJECT_UPLOAD } from '../../public/js/files.js';

function fakeClient(routes) {
  const calls = [];
  const state = { category: 'work', csrf: 'tok' };
  return {
    calls, state,
    categoryPath: (p) => `/api/${state.category}${p}`,
    fail: (e) => { state.lastError = e; },
    async api(method, path, body) {
      calls.push({ method, path, body });
      const key = `${method} ${path.split('?')[0]}`;
      const h = routes[key];
      if (!h) { const e = new Error(key); e.status = 404; e.code = 'not_found'; throw e; }
      const [status, data] = typeof h === 'function' ? h(path, body) : h;
      if (status >= 400) { const e = new Error(data?.error?.message || 'x'); e.status = status; e.code = data?.error?.code; throw e; }
      return data;
    },
  };
}
const entry = (path, kind = 'file', mime = 'text/plain') => ({ name: path.split('/').at(-1), path, label: null, kind, size: 3, modifiedAt: 1, mime: kind === 'file' ? mime : null });
const tick = () => new Promise((r) => setTimeout(r, 0));

class FakeXHR {
  static all = [];
  constructor() { this.upload = {}; this.headers = {}; FakeXHR.all.push(this); }
  open(m, u) { this.method = m; this.url = u; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(body) { this.body = body; }
  progress(loaded, total) { this.upload.onprogress?.({ lengthComputable: true, loaded, total }); }
  finish(status, json) { this.status = status; this.responseText = JSON.stringify(json); this.onload?.(); }
}

test('preview kinds: HTML and SVG are shown as source text, never rendered', () => {
  assert.equal(previewKind(entry('a/x.html', 'file', 'text/html')), 'text');
  assert.equal(previewKind(entry('a/x.svg', 'file', 'image/svg+xml')), 'text');
  assert.equal(previewKind(entry('a/x.png', 'file', 'image/png')), 'image');
  assert.equal(previewKind(entry('a/x.pdf', 'file', 'application/pdf')), 'pdf');
  assert.equal(previewKind(entry('a/x.py', 'file', null)), 'text');
  assert.equal(previewKind(entry('a/x.bin', 'file', 'application/octet-stream')), 'none');
  assert.equal(previewKind(entry('a/sub', 'folder')), 'none');
  assert.equal(parentOf('projects/a/b'), 'projects/a');
  assert.equal(parentOf('projects'), '');
});

test('browse: open, up, search, selection', async () => {
  const c = fakeClient({
    'GET /api/work/fs': (p) => [200, { path: new URLSearchParams(p.split('?')[1]).get('path'), entries: [entry('projects/P/a.txt'), entry('projects/P/sub', 'folder')] }],
    'GET /api/work/fs/search': [200, { entries: [entry('projects/P/a.txt')], truncated: false }],
  });
  const timers = { q: [], setTimeout(fn) { this.q.push(fn); return 1; }, clearTimeout() {} };
  const fm = createFileManager(c, { timers });
  await fm.open('projects/P');
  assert.equal(fm.state.path, 'projects/P');
  assert.equal(fm.state.entries.length, 2);
  assert.equal(c.calls.at(-1).path, '/api/work/fs?path=projects%2FP');
  fm.select('projects/P/a.txt', true);
  assert.deepEqual(fm.state.selected, ['projects/P/a.txt']);
  await fm.up();
  assert.equal(fm.state.path, 'projects');
  assert.deepEqual(fm.state.selected, [], 'selection cleared when the folder changes');
  fm.search('a.t');
  timers.q.pop()();
  await tick();
  assert.equal(c.calls.at(-1).path, '/api/work/fs/search?q=a.t&path=projects');
  assert.equal(fm.state.search.entries.length, 1);
  fm.clearSearch();
  assert.equal(fm.state.search.entries, null);
});

test('text preview and editing with the version check', async () => {
  let version = 'v1';
  const c = fakeClient({
    'GET /api/work/fs/text': [200, { text: 'hello', version: 'v1', truncated: false }],
    'PUT /api/work/fs/text': (p, b) => (b.version === version ? (version = 'v2', [200, { version: 'v2' }]) : [409, { error: { code: 'changed', message: 'changed' } }]),
  });
  const fm = createFileManager(c);
  await fm.openPreview(entry('projects/P/a.html', 'file', 'text/html'));
  assert.equal(fm.state.preview.kind, 'text');
  assert.equal(fm.state.preview.text, 'hello');
  fm.editText('hello!');
  assert.equal(fm.state.preview.dirty, true);
  assert.equal(await fm.saveText(), true);
  assert.equal(fm.state.preview.version, 'v2');
  assert.equal(fm.state.preview.dirty, false);
  version = 'v3'; // someone else saved meanwhile
  fm.editText('mine');
  assert.equal(await fm.saveText(), false);
  assert.equal(fm.state.preview.conflict, true);
  assert.equal(fm.state.preview.text, 'mine', 'own text kept after a conflict');
  assert.deepEqual(c.calls.at(-1).body, { text: 'mine', version: 'v2' });
});

test('image and PDF previews use the file URL; downloads and zips have their own URLs', async () => {
  const fm = createFileManager(fakeClient({}));
  await fm.openPreview(entry('projects/P/p.png', 'file', 'image/png'));
  assert.equal(fm.state.preview.url, '/api/work/fs/file?path=projects%2FP%2Fp.png&download=0');
  assert.equal(fm.downloadUrl(entry('projects/P/p.png')), '/api/work/fs/file?path=projects%2FP%2Fp.png&download=1');
  assert.equal(fm.downloadUrl(entry('projects/P', 'folder')), '/api/work/fs/zip?path=projects%2FP');
});

test('rename, move, copy, paste, folder, trash, restore, empty: the right calls, then a refresh', async () => {
  const ok = [200, {}];
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }], 'POST /api/work/fs/move': ok, 'POST /api/work/fs/copy': ok,
    'POST /api/work/fs/folder': ok, 'POST /api/work/fs/trash': ok, 'GET /api/work/fs/trash': [200, { entries: [{ id: 't1', name: 'a', from: 'projects/P/a', kind: 'file', size: 1, deletedAt: 1 }] }],
    'POST /api/work/fs/restore': ok, 'DELETE /api/work/fs/trash': [204, null] });
  const fm = createFileManager(c);
  await fm.open('projects/P');
  await fm.rename('projects/P/a.txt', 'b.txt');
  await fm.move(['projects/P/b.txt'], 'projects/Q');
  await fm.copy(['projects/P/c.txt'], 'projects/Q');
  fm.cut(['projects/P/d.txt']);
  await fm.paste();
  await fm.makeFolder('new');
  await fm.trash(['projects/P/e.txt']);
  await fm.loadTrash();
  await fm.restore(['t1']);
  await fm.emptyTrash();
  const writes = c.calls.filter((x) => x.method !== 'GET').map((x) => [x.method, x.path, x.body]);
  assert.deepEqual(writes, [
    ['POST', '/api/work/fs/move', { path: 'projects/P/a.txt', name: 'b.txt' }],
    ['POST', '/api/work/fs/move', { paths: ['projects/P/b.txt'], to: 'projects/Q' }],
    ['POST', '/api/work/fs/copy', { paths: ['projects/P/c.txt'], to: 'projects/Q' }],
    ['POST', '/api/work/fs/move', { paths: ['projects/P/d.txt'], to: 'projects/P' }],
    ['POST', '/api/work/fs/folder', { path: 'projects/P/new' }],
    ['POST', '/api/work/fs/trash', { paths: ['projects/P/e.txt'] }],
    ['POST', '/api/work/fs/restore', { ids: ['t1'] }],
    ['DELETE', '/api/work/fs/trash', undefined],
  ]);
  assert.equal(fm.state.clipboard, null, 'a cut is used up by the paste');
  assert.ok(c.calls.filter((x) => x.method === 'GET' && x.path.startsWith('/api/work/fs?')).length >= 6, 'refreshed after changes');
});

test('uploads: files and whole folders, with progress, CSRF, relative names, a size check first', async () => {
  FakeXHR.all = [];
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }] });
  const fm = createFileManager(c, { XMLHttpRequest: FakeXHR });
  await fm.open('projects/P');
  const files = [{ name: 'a.txt', size: 3, type: 'text/plain', webkitRelativePath: '' }, { name: 'b.txt', size: 5, type: '', webkitRelativePath: 'site/css/b.txt' },
    { name: 'huge.iso', size: MAX_PROJECT_UPLOAD + 1, type: '', webkitRelativePath: '' }];
  const done = fm.upload(files);
  await tick();
  const x1 = FakeXHR.all[0];
  assert.equal(x1.method, 'POST');
  assert.equal(x1.url, '/api/work/fs/upload?path=projects%2FP');
  assert.equal(x1.headers['X-Filename'], 'a.txt');
  assert.equal(x1.headers['X-CSRF-Token'], 'tok');
  x1.progress(1, 3);
  assert.equal(fm.state.uploads[0].loaded, 1);
  x1.finish(200, entry('projects/P/a.txt'));
  await tick();
  const x2 = FakeXHR.all[1];
  assert.equal(x2.headers['X-Filename'], encodeURIComponent('site/css/b.txt'));
  assert.equal(x2.headers['Content-Type'], 'application/octet-stream');
  x2.finish(409, { error: { code: 'busy', message: 'An AI is writing here.' } });
  await done;
  assert.deepEqual(fm.state.uploads.map((u) => u.status), ['done', 'failed', 'too_large']);
  assert.equal(fm.state.uploads[1].error, 'An AI is writing here.');
  assert.equal(FakeXHR.all.length, 2, 'the too-large file was never sent');
});

test('project folders rename and delete through the project routes', async () => {
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects', entries: [] }] });
  const seen = [];
  c.renameProject = async (n, m) => { seen.push(['rename', n, m]); return { name: m }; };
  c.deleteProject = async (n) => { seen.push(['delete', n]); return true; };
  const fm = createFileManager(c);
  assert.equal(fm.isProject(entry('projects/Garden', 'folder')), true);
  assert.equal(fm.isProject(entry('projects/Garden/sub', 'folder')), false);
  await fm.renameProject('Garden', 'Yard');
  await fm.deleteProject('Yard');
  assert.deepEqual(seen, [['rename', 'Garden', 'Yard'], ['delete', 'Yard']]);
});

// ---- Chunked uploads --------------------------------------------------------------------------
class ChunkXHR {
  static all = [];
  static script = [];   // per request: [status, json] or 'drop' (connection lost)
  constructor() { this.upload = {}; this.headers = {}; ChunkXHR.all.push(this); }
  open(m, u) { this.method = m; this.url = u; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(body) {
    this.body = body;
    const step = ChunkXHR.script.shift() || [200, null];
    queueMicrotask(() => {
      if (step === 'drop') return this.onerror?.();
      this.status = step[0];
      const off = Number(new URLSearchParams(this.url.split('?')[1]).get('offset'));
      this.responseText = JSON.stringify(step[1] ?? { offset: off + body.size });
      this.onload?.();
    });
  }
}
const blob = (size) => ({ size, slice(a, b) { return { size: Math.min(b, size) - a, a, b }; }, type: '', name: 'big.iso', webkitRelativePath: '' });

test('files over 90 MB go in pieces; a lost connection or a 409 continues from the right offset', async () => {
  ChunkXHR.all = [];
  const size = 200 * 1000 * 1000;
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }],
    'POST /api/work/fs/upload/start': (p, b) => [200, { id: 'u1', echo: b }],
    'POST /api/work/fs/upload/u1/finish': [200, entry('projects/P/big.iso')] });
  c.whenSignedIn = () => Promise.resolve();
  const waits = [];
  const fm = createFileManager(c, { XMLHttpRequest: ChunkXHR, timers: { setTimeout(fn, ms) { waits.push(ms); fn(); }, clearTimeout() {} } });
  await fm.open('projects/P');
  const piece = 64 * 1024 * 1024;
  // piece 1 ok, piece 2 dropped, retry of piece 2 says 409 (it did arrive), piece 3 ok, piece 4 (end) ok
  ChunkXHR.script = [[200, null], 'drop', [409, { error: { code: 'offset' }, offset: 2 * piece }], [200, null]];
  await fm.upload([blob(size)]);
  const puts = ChunkXHR.all.map((x) => [x.method, x.url.split('?')[1], x.body.size]);
  assert.deepEqual(puts, [
    ['PUT', 'offset=0', piece], ['PUT', `offset=${piece}`, piece], ['PUT', `offset=${piece}`, piece],
    ['PUT', `offset=${2 * piece}`, size - 2 * piece],
  ]);
  assert.equal(ChunkXHR.all[0].url.split('?')[0], '/api/work/fs/upload/u1');
  assert.equal(ChunkXHR.all[0].headers['X-CSRF-Token'], 'tok');
  assert.deepEqual(c.calls.find((x) => x.path === '/api/work/fs/upload/start').body, { path: 'projects/P', name: 'big.iso', size });
  assert.equal(fm.state.uploads[0].status, 'done');
  assert.ok(waits.some((ms) => ms >= 1000), 'waited before retrying');
});

test('a piece answered 401 waits for the sign-in, then continues with the new token', async () => {
  ChunkXHR.all = [];
  const size = 100 * 1000 * 1000;
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }], 'POST /api/work/fs/upload/start': [200, { id: 'u2' }],
    'POST /api/work/fs/upload/u2/finish': [200, entry('projects/P/big.iso')], 'GET /api/session': [200, {}] });
  let signedIn = 0;
  c.whenSignedIn = async () => { signedIn++; c.state.csrf = 'tok2'; };
  const fm = createFileManager(c, { XMLHttpRequest: ChunkXHR, timers: { setTimeout(fn) { fn(); }, clearTimeout() {} } });
  await fm.open('projects/P');
  ChunkXHR.script = [[401, { error: { code: 'signed_out' } }], [200, null], [200, null]];
  await fm.upload([blob(size)]);
  assert.equal(signedIn, 1);
  assert.equal(ChunkXHR.all[1].url.split('?')[1], 'offset=0', 'the refused piece is sent again');
  assert.equal(ChunkXHR.all[1].headers['X-CSRF-Token'], 'tok2');
  assert.equal(fm.state.uploads[0].status, 'done');
});

test('after too many failures the upload stops, keeps its place and can be resumed or given up', async () => {
  ChunkXHR.all = [];
  const size = 100 * 1000 * 1000;
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }], 'POST /api/work/fs/upload/start': [200, { id: 'u3' }],
    'POST /api/work/fs/upload/u3/finish': [200, entry('projects/P/big.iso')], 'DELETE /api/work/fs/upload/u3': [204, null] });
  c.whenSignedIn = () => Promise.resolve();
  const fm = createFileManager(c, { XMLHttpRequest: ChunkXHR, timers: { setTimeout(fn) { fn(); }, clearTimeout() {} } });
  await fm.open('projects/P');
  ChunkXHR.script = [[200, null], ...Array(8).fill('drop')];
  await fm.upload([blob(size)]);
  const u = fm.state.uploads[0];
  assert.equal(u.status, 'failed');
  assert.equal(u.resumable, true);
  ChunkXHR.script = [[200, null]];
  await fm.resumeUpload(u);
  assert.equal(u.status, 'done');
  assert.equal(ChunkXHR.all.at(-1).url.split('?')[1], `offset=${64 * 1024 * 1024}`, 'resumed where it stopped');
  ChunkXHR.script = [[200, null], ...Array(8).fill('drop')];
  await fm.upload([blob(size)]);
  await fm.cancelUpload(fm.state.uploads.at(-1));
  assert.equal(fm.state.uploads.at(-1).status, 'cancelled');
  assert.ok(c.calls.some((x) => x.method === 'DELETE' && x.path === '/api/work/fs/upload/u3'), 'given up at the runner');
});

// ---- a queued file keeps its category and folder ---------------------------------------------
test('switching category during a batch never sends the rest to the new category', async () => {
  FakeXHR.all = [];
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }], 'GET /api/personal/fs': [200, { path: 'projects/P', entries: [] }] });
  const fm = createFileManager(c, { XMLHttpRequest: FakeXHR });
  await fm.open('projects/P');
  const done = fm.upload([{ name: 'a.txt', size: 1, type: '', webkitRelativePath: '' }, { name: 'b.txt', size: 1, type: '', webkitRelativePath: '' }]);
  await tick();
  c.state.category = 'personal';           // the owner switches while a.txt is on its way
  await fm.open('projects/P');          // ...and opens the same folder name in personal
  const before = c.calls.length;
  FakeXHR.all[0].finish(200, entry('projects/P/a.txt'));
  await tick(); await tick();
  FakeXHR.all[1].finish(200, entry('projects/P/b.txt'));
  await done;
  assert.deepEqual(FakeXHR.all.map((x) => x.url), ['/api/work/fs/upload?path=projects%2FP', '/api/work/fs/upload?path=projects%2FP']);
  assert.ok(!c.calls.slice(before).some((x) => x.path.startsWith('/api/personal/fs?')), 'no refresh of personal for work\'s upload');
  assert.deepEqual(fm.state.uploads.map((u) => u.category), ['work', 'work']);
});

test('pieces, retries, finish and cancel of a chunked upload stay in their category', async () => {
  ChunkXHR.all = [];
  const size = 100 * 1000 * 1000;
  const c = fakeClient({ 'GET /api/work/fs': [200, { path: 'projects/P', entries: [] }], 'POST /api/work/fs/upload/start': [200, { id: 'u9' }],
    'POST /api/work/fs/upload/u9/finish': [200, entry('projects/P/big.iso')], 'DELETE /api/work/fs/upload/u9': [204, null] });
  c.whenSignedIn = () => Promise.resolve();
  const fm = createFileManager(c, { XMLHttpRequest: ChunkXHR, timers: { setTimeout(fn) { c.state.category = 'personal'; fn(); }, clearTimeout() {} } });
  await fm.open('projects/P');
  ChunkXHR.script = ['drop', [200, null], [200, null]];   // the retry wait is where the category changes
  await fm.upload([blob(size)]);
  assert.ok(ChunkXHR.all.every((x) => x.url.startsWith('/api/work/fs/upload/u9?')), ChunkXHR.all.map((x) => x.url).join(' '));
  assert.ok(c.calls.some((x) => x.path === '/api/work/fs/upload/u9/finish'));
  assert.equal(fm.state.uploads[0].status, 'done');
  c.state.category = 'work';
  ChunkXHR.script = [[200, null], ...Array(8).fill('drop')];
  ChunkXHR.all = [];
  await fm.upload([blob(size)]);
  c.state.category = 'personal';
  await fm.cancelUpload(fm.state.uploads.at(-1));
  assert.ok(c.calls.some((x) => x.method === 'DELETE' && x.path === '/api/work/fs/upload/u9'), 'given up in its own category');
});

test('a late answer for one file never takes the place of the file opened since', async () => {
  const slow = Promise.withResolvers();
  const c = fakeClient({});
  c.api = async (method, path) => { if (!path.includes('a.txt')) return { text: 'B', version: 'vb' }; await slow.promise; return { text: 'A', version: 'va' }; };
  const fm = createFileManager(c);
  const first = fm.openPreview(entry('projects/P/a.txt'));
  await fm.openPreview(entry('projects/P/b.txt'));
  slow.resolve();
  await first;
  assert.deepEqual([fm.state.preview.entry.name, fm.state.preview.text], ['b.txt', 'B']);
  const again = fm.openPreview(entry('projects/P/a.txt'));
  fm.closePreview();
  await again;
  assert.equal(fm.state.preview, null);
});
