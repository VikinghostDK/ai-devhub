// node --test site/tests/js/  — client.js without a browser: fake fetch, fake EventSource, fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, markdown, renderMarkdown, safeHref, isInlineImage, MAX_UPLOAD } from '../../public/js/client.js';

// ---- A tiny DOM, enough for renderMarkdown ----------------------------------------------------
class Node_ {
  constructor(tag, text) { this.tagName = tag; this.text = text; this.children = []; this.attrs = {}; this.dataset = {}; }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { for (const c of cs) this.appendChild(typeof c === 'string' ? new Node_('#text', c) : c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  set textContent(v) { this.children = [new Node_('#text', String(v))]; }
  get textContent() { return this.tagName === '#text' ? this.text : this.children.map((c) => c.textContent).join(''); }
}
const fakeDoc = {
  createElement: (t) => new Node_(t.toUpperCase()),
  createTextNode: (s) => new Node_('#text', s),
  createDocumentFragment: () => new Node_('#fragment'),
};
function walk(n, f) { f(n); for (const c of n.children) walk(c, f); }

// ---- Markdown safety ----------------------------------------------------------------------------
test('raw HTML from a model is text, never markup', () => {
  const frag = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)> **<b>bold</b>**', fakeDoc);
  const tags = [];
  walk(frag, (n) => tags.push(n.tagName));
  assert.ok(!tags.includes('SCRIPT') && !tags.includes('IMG') && !tags.includes('B'));
  assert.match(frag.textContent, /<script>alert\(1\)<\/script>/);
  walk(frag, (n) => assert.ok(Object.keys(n.attrs).every((k) => !/^on/i.test(k))));
});

test('links: only http, https and mailto become links', () => {
  assert.equal(safeHref('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(safeHref('http://example.com'), 'http://example.com/');
  assert.equal(safeHref('mailto:a@example.com'), 'mailto:a@example.com');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>', 'vbscript:x', '/relative', '//evil.example', 'file:///etc/passwd', 'blob:https://x/1']) {
    assert.equal(safeHref(bad), null, bad);
  }
  const frag = renderMarkdown('[ok](https://example.com) [bad](javascript:alert(1)) <https://auto.example> https://bare.example/x.', fakeDoc);
  const links = [];
  walk(frag, (n) => n.tagName === 'A' && links.push(n));
  assert.deepEqual(links.map((a) => a.attrs.href), ['https://example.com/', 'https://auto.example/', 'https://bare.example/x']);
  for (const a of links) assert.equal(a.attrs.rel, 'noopener noreferrer nofollow');
  assert.match(frag.textContent, /\[bad\]\(javascript:alert\(1\)\)/);
});

test('images in markdown become plain links, never image loads', () => {
  const frag = renderMarkdown('![cat](https://example.com/cat.png) ![x](javascript:alert(1))', fakeDoc);
  const tags = [];
  walk(frag, (n) => tags.push(n.tagName));
  assert.ok(!tags.includes('IMG'));
  assert.ok(tags.includes('A'));
});

test('markdown structure: headings, lists, code, quotes, tables, emphasis', () => {
  const md = '# Title\n\nSome *em* and **strong** and `code` and ~~gone~~.\nNext line\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n```js\nconst a = "<b>";\n```\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n---';
  const blocks = markdown(md);
  assert.deepEqual(blocks.map((b) => b.t), ['h', 'p', 'ul', 'ol', 'quote', 'code', 'table', 'hr']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[5].lang, 'js');
  assert.equal(blocks[5].text, 'const a = "<b>";');
  assert.equal(blocks[2].items[1][1].t, 'ul', 'nested list');
  assert.equal(blocks[6].align[1], 'center');
  const frag = renderMarkdown(md, fakeDoc);
  const tags = new Set();
  walk(frag, (n) => tags.add(n.tagName));
  for (const t of ['H1', 'P', 'EM', 'STRONG', 'CODE', 'DEL', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'TH', 'TD', 'HR', 'BR']) assert.ok(tags.has(t), t);
});

test('an unfinished code fence (still streaming) renders as code', () => {
  const b = markdown('text\n```py\nprint(1)\n');
  assert.equal(b[1].t, 'code');
  assert.equal(b[1].text, 'print(1)');
  assert.equal(markdown('```"><script>\nx\n```')[0].lang, '');
});

test('only raster images show inline', () => {
  for (const m of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) assert.ok(isInlineImage({ mime: m }));
  for (const m of ['image/svg+xml', 'text/html', 'application/pdf']) assert.ok(!isInlineImage({ mime: m }));
});

// ---- The store against a fake server ------------------------------------------------------------
class FakeES {
  static all = [];
  constructor(url) { this.url = url; this.readyState = 0; this.handlers = {}; FakeES.all.push(this); }
  addEventListener(name, fn) { (this.handlers[name] ||= []).push(fn); }
  close() { this.readyState = 2; this.closed = true; }
  fire(name, data, id) { for (const fn of this.handlers[name] || []) fn({ data: JSON.stringify(data), lastEventId: String(id) }); }
  open() { this.readyState = 1; this.onopen?.(); }
  fail() { this.readyState = 2; this.onerror?.(); }
}

function fakeServer(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, headers: init.headers || {}, body: init.body });
    const key = `${method} ${url.split('?')[0]}`;
    const h = routes[key];
    if (!h) return { ok: false, status: 404, json: async () => ({ error: { code: 'not_found', message: key } }) };
    const [status, body] = typeof h === 'function' ? await h(url, init) : h;
    return { ok: status < 300, status, json: async () => body };
  };
  return { fetch, calls };
}

const conv = { id: 'c1', title: 'T', mode: 'solo', rounds: 1, participants: [{ provider: 'claude', model: 'opus', effort: null }], archived: false, createdAt: 1, updatedAt: 1, busy: false };
const msg = (id, extra = {}) => ({ id, conversationId: 'c1', author: 'claude', model: 'opus', text: '', thinking: '', tools: [], files: [], status: 'running', note: null, createdAt: 2, finishedAt: null, ...extra });
const baseRoutes = () => ({
  'GET /api/session': [200, { user: { sub: '7', name: 'personal' }, csrf: 'tok', categories: [{ id: 'personal', title: 'Personal', icon: 'user', order: 1 }, { id: 'work', title: 'Work', icon: 'case', order: 0 }] }],
  'GET /api/personal/state': [200, { category: 'personal', providers: [{ id: 'claude', label: 'Claude', signedIn: true, detail: null, models: [], defaultModel: null, limits: [] }], mcp: [] }],
  'GET /api/work/state': [200, { category: 'work', providers: [], mcp: [] }],
  'GET /api/personal/conversations': [200, { conversations: [conv] }],
  'GET /api/work/conversations': [200, { conversations: [] }],
  'GET /api/personal/conversations/c1': [200, { conversation: conv, messages: [msg('m1', { text: 'Hel' })], approvals: [], cursor: 10 }],
});
const tick = () => new Promise((r) => setTimeout(r, 0));
const timers = () => { const q = []; return { q, setTimeout: (fn, ms) => (q.push({ fn, ms }), q.length), clearTimeout: () => {} }; };

async function opened(extraRoutes = {}) {
  FakeES.all = [];
  const routes = { ...baseRoutes(), ...extraRoutes };
  const srv = fakeServer(routes);
  const lost = [];
  const t = timers();
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: t, onSignedOut: () => lost.push(1) });
  await c.start({ category: 'personal', conversationId: 'c1' });
  return { c, srv, lost, t, routes, es: FakeES.all.at(-1) };
}

test('start: session, category state and list, then snapshot, then stream from the cursor', async () => {
  const { c, es } = await opened();
  const s = c.state;
  assert.equal(s.user.name, 'personal');
  assert.equal(s.category, 'personal');
  assert.equal(s.providers[0].id, 'claude');
  assert.equal(s.conversations[0].id, 'c1');
  assert.equal(s.current.messages[0].text, 'Hel');
  assert.equal(es.url, '/live/personal/conversations/c1/events?after=10');
});

test('stream events are applied, old ones ignored', async () => {
  const { c, es } = await opened();
  es.open();
  assert.equal(c.state.stream, 'open');
  es.fire('text', { messageId: 'm1', delta: 'lo' }, 11);
  es.fire('text', { messageId: 'm1', delta: 'lo' }, 11); // duplicate after a reconnect
  es.fire('text', { messageId: 'm1', delta: 'stale' }, 9);
  es.fire('thinking', { messageId: 'm1', delta: 'hmm' }, 12);
  es.fire('tool', { messageId: 'm1', tool: { id: 't1', kind: 'command', title: 'ls', status: 'running', output: '' } }, 13);
  es.fire('tool', { messageId: 'm1', tool: { id: 't1', kind: 'command', title: 'ls', status: 'done', output: 'a' } }, 14);
  es.fire('file', { messageId: 'm1', file: { id: 'f1', name: 'a.png', mime: 'image/png', size: 3 } }, 15);
  es.fire('approval', { id: 'a1', conversationId: 'c1', messageId: 'm1', provider: 'claude', kind: 'command', title: 'npm install', detail: '', state: 'pending', createdAt: 3 }, 16);
  es.fire('message', msg('m2', { author: 'user', status: 'done' }), 17);
  es.fire('conversation', { ...conv, title: 'Renamed', busy: true }, 18);
  es.fire('limits', { provider: 'claude', limits: [{ label: '5 h', usedPercent: 40, resetsAt: null }] }, 19);
  const m = c.state.current.messages.find((x) => x.id === 'm1');
  assert.equal(m.text, 'Hello');
  assert.equal(m.thinking, 'hmm');
  assert.deepEqual(m.tools.map((t) => t.status), ['done']);
  assert.equal(m.files[0].id, 'f1');
  assert.equal(c.state.current.approvals[0].state, 'pending');
  assert.equal(c.state.current.messages.length, 2);
  assert.equal(c.state.current.conversation.title, 'Renamed');
  assert.equal(c.state.conversations[0].title, 'Renamed');
  assert.equal(c.state.providers[0].limits[0].usedPercent, 40);
  assert.equal(c.state.current.cursor, 19);
  es.fire('message', msg('m1', { text: 'Hello!', status: 'done' }), 20);
  assert.equal(c.state.current.messages.find((x) => x.id === 'm1').text, 'Hello!');
});

test('a dropped stream reconnects from the last seen event', async () => {
  const { c, es, t } = await opened();
  es.open();
  es.fire('text', { messageId: 'm1', delta: 'lo' }, 11);
  es.fail();
  assert.ok(es.closed);
  await tick(); await tick();
  assert.equal(c.state.stream, 'retrying');
  t.q.shift().fn();
  assert.equal(FakeES.all.at(-1).url, '/live/personal/conversations/c1/events?after=11');
});

test('a stream refused because the session ended signs out instead of retrying', async () => {
  const { es, lost, routes, t } = await opened();
  routes['GET /api/session'] = [401, { error: { code: 'signed_out', message: '' } }];
  const before = t.q.length;
  es.fail();
  await tick(); await tick();
  assert.equal(lost.length, 1);
  assert.equal(t.q.length, before, 'no retry scheduled');
});

test('any 401 from the API calls onSignedOut once', async () => {
  FakeES.all = [];
  const routes = baseRoutes();
  routes['GET /api/personal/state'] = [401, { error: { code: 'signed_out', message: 'x' } }];
  routes['GET /api/personal/conversations'] = [401, { error: { code: 'signed_out', message: 'x' } }];
  const srv = fakeServer(routes);
  const lost = [];
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: timers(), onSignedOut: () => lost.push(1) });
  await c.start({ category: 'personal' });
  assert.equal(lost.length, 1);
});

test('writes carry the CSRF token and JSON; reads do not', async () => {
  const { c, srv } = await opened({
    'POST /api/personal/conversations/c1/messages': [202, { message: msg('m9', { author: 'user', status: 'done', text: 'hi' }) }],
    'POST /api/personal/conversations/c1/stop': [202, {}],
    'POST /api/personal/approvals/a1': [200, { id: 'a1', conversationId: 'c1', messageId: 'm1', provider: 'claude', kind: 'command', title: 'x', detail: '', state: 'allowed', createdAt: 3 }],
    'PATCH /api/personal/conversations/c1': (url, init) => [200, { ...conv, ...JSON.parse(init.body) }],
  });
  await c.send('hi @chatgpt', { image: 'chatgpt' });
  await c.stop();
  await c.respond('a1', true);
  await c.updateConversation({ mode: 'round', rounds: 2 });
  const writes = srv.calls.filter((x) => x.method !== 'GET');
  assert.equal(writes.length, 4);
  for (const w of writes) {
    assert.equal(w.headers['X-CSRF-Token'], 'tok');
    assert.equal(w.headers['Content-Type'], 'application/json');
  }
  assert.deepEqual(JSON.parse(writes[0].body), { text: 'hi @chatgpt', files: [], when: 'break', image: 'chatgpt' });
  for (const r of srv.calls.filter((x) => x.method === 'GET')) assert.equal(r.headers['X-CSRF-Token'], undefined);
  assert.equal(c.state.current.messages.find((m) => m.id === 'm9').text, 'hi');
  assert.equal(c.state.current.approvals.length, 1);
  assert.equal(c.state.current.conversation.mode, 'round');
});

test('waiting messages: sent with when, shown from the stream, sent now, and taken back once', async () => {
  const w = { id: 'w1', text: 'also this', files: [{ id: 'f1', name: 'a.txt', mime: 'text/plain', size: 1 }], image: null, state: 'waiting', note: 'Sent when Claude has finished.', createdAt: 5 };
  let gone = false;
  const { c, srv, es } = await opened({
    'POST /api/personal/conversations/c1/messages': [202, { waiting: w }],
    'POST /api/personal/conversations/c1/waiting/w1/send': [202, {}],
    'DELETE /api/personal/conversations/c1/waiting/w1': () => gone ? [404, { error: { code: 'not_found', message: 'That message no longer waits.' } }] : (gone = true, [200, { waiting: w }]),
  });
  es.open();
  assert.deepEqual(c.state.current.waiting, [], 'a snapshot without the list is an empty one');
  const sent = await c.send('also this', { when: 'now' });
  assert.equal(sent.id, 'w1');
  assert.equal(JSON.parse(srv.calls.find((x) => x.method === 'POST').body).when, 'now');
  assert.ok(!c.state.current.messages.some((m) => m.text === 'also this'), 'it is no message yet');
  es.fire('waiting', { waiting: [w] }, 11);
  assert.deepEqual(c.state.current.waiting.map((x) => x.id), ['w1']);
  assert.equal(await c.sendWaiting('w1'), true);
  assert.deepEqual(c.state.attachments, []);
  const back = await c.removeWaiting('w1', true);
  c.attach(back.files);
  c.attach(back.files);
  assert.deepEqual(c.state.attachments.map((f) => f.id), ['f1']);
  assert.deepEqual(c.state.current.waiting, []);
  assert.equal(await c.removeWaiting('w1', true), null, 'a second click gets nothing');
});

test('uploads: raw body, URI-encoded name, CSRF; attached to the next message; 2 GB limit checked first', async () => {
  const { c, srv } = await opened({
    'POST /api/personal/conversations/c1/files': (url, init) => [200, { id: 'f9', name: decodeURIComponent(init.headers['X-Filename']), mime: init.headers['Content-Type'], size: 5 }],
    'POST /api/personal/conversations/c1/messages': [202, { message: msg('m9', { author: 'user', status: 'done' }) }],
  });
  const file = { name: 'Rød fil.txt', type: 'text/plain', size: 5 };
  await c.upload([file, { name: 'huge.bin', type: '', size: MAX_UPLOAD + 1 }]);
  const up = srv.calls.find((x) => x.url.endsWith('/files'));
  assert.equal(up.body, file);
  assert.equal(up.headers['X-Filename'], encodeURIComponent('Rød fil.txt'));
  assert.equal(up.headers['X-CSRF-Token'], 'tok');
  assert.deepEqual(c.state.attachments.map((f) => f.id), ['f9']);
  assert.equal(c.state.uploads.find((u) => u.name === 'huge.bin').status, 'too_large');
  assert.equal(srv.calls.filter((x) => x.url.endsWith('/files')).length, 1);
  await c.send('see file');
  assert.deepEqual(JSON.parse(srv.calls.at(-1).body).files, ['f9']);
  assert.deepEqual(c.state.attachments, []);
});

test('a large attachment goes in pieces, goes on where the server says, and can be cancelled', async () => {
  const MB = 1024 * 1024, puts = [];
  let gate = null;
  const { c, srv } = await opened({
    'POST /api/personal/fs/upload/start': [200, { id: 'u1' }],
    'PUT /api/personal/fs/upload/u1': async (url, init) => {
      const offset = Number(url.split('offset=')[1]);
      puts.push([offset / MB, init.body / MB]);
      if (gate) await gate;
      if (puts.length === 2) return [409, { error: { code: 'offset', message: 'x' }, offset: 8 * MB }];
      return [200, { offset: offset + init.body }];
    },
    'POST /api/personal/fs/upload/u1/finish': [200, { id: 'f7', name: 'big.zip', mime: 'application/zip', size: 60 * MB }],
    'DELETE /api/personal/fs/upload/u1': [204, null],
  });
  const big = { name: 'big.zip', type: 'application/zip', size: 60 * MB, slice: (a, b) => b - a };
  await c.upload([big]);
  assert.deepEqual(JSON.parse(srv.calls.find((x) => x.url.endsWith('/start')).body), { conversation: 'c1', name: 'big.zip', size: 60 * MB, type: 'application/zip' });
  assert.deepEqual(puts, [[0, 16], [16, 16], [8, 16], [24, 16], [40, 16], [56, 4]]);
  assert.deepEqual(c.state.attachments.map((f) => f.id), ['f7']);
  assert.equal(c.state.uploads[0].status, 'done');

  let open; gate = new Promise((r) => { open = r; });
  const going = c.upload([big]);
  await new Promise((r) => setImmediate(r));
  assert.equal(c.state.uploads.at(-1).percent, 0);
  c.dropUpload(c.state.uploads.at(-1));
  open(); await going;
  assert.deepEqual(c.state.attachments.map((f) => f.id), ['f7'], 'nothing was attached');
  assert.ok(srv.calls.some((x) => x.method === 'DELETE'));
  assert.ok(!c.state.uploads.some((u) => u.status === 'uploading' || u.status === 'failed'));
});

test('pasted pictures preview while queued, block early sends and release their temporary URLs', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let id = 0;
  const { c, srv } = await opened({
    'POST /api/personal/conversations/c1/files': async (url, init) => {
      await gate;
      return [200, { id: String(++id), name: init.body.name, mime: init.body.type, size: init.body.size }];
    },
  });
  const pic = new File(['image'], 'pasted.png', { type: 'image/png' });
  const upload = c.upload([pic, pic, new File([''], 'drawing.svg', { type: 'image/svg+xml' })]);
  const [one, two, svg] = c.state.uploads;
  assert.match(one.preview, /^blob:/);
  assert.match(two.preview, /^blob:/);
  assert.ok(!svg.preview);
  const url = one.preview;
  assert.equal(await c.send('compare'), null);
  assert.ok(!srv.calls.some(call => call.url.endsWith('/messages')));
  release();
  await upload;
  assert.deepEqual(c.state.attachments.map(f => f.id), ['1', '2', '3']);
  await assert.rejects(fetch(url));
  assert.ok(!one.preview);
});

test('a second paste previews at once but cannot overtake the first upload', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { c, srv } = await opened({
    'POST /api/personal/conversations/c1/files': async (url, { body }) => {
      if (body.name === 'first.png') await gate;
      return [200, { id: body.name, name: body.name, mime: body.type, size: body.size }];
    },
  });
  const paste = name => c.upload([new File(['test'], name, { type: 'image/png' })]);
  const first = paste('first.png'), second = paste('second.png');
  await tick();
  assert.ok(c.state.uploads[1].preview);
  assert.equal(srv.calls.filter(x => x.url.endsWith('/files')).length, 1);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(c.state.attachments.map(f => f.name), ['first.png', 'second.png']);
});

test('switching category closes the stream and loads the other room', async () => {
  const { c, es } = await opened();
  await c.selectCategory('work');
  assert.ok(es.closed);
  assert.equal(c.state.category, 'work');
  assert.equal(c.state.current, null);
  assert.deepEqual(c.state.conversations, []);
  await assert.rejects(() => c.selectCategory('../etc'));
});

test('search asks the runner with q, debounced', async () => {
  const { c, srv, t } = await opened();
  c.search('gar');
  c.search('garden');
  t.q.pop().fn();
  await tick(); await tick();
  const lists = srv.calls.filter((x) => x.url.startsWith('/api/personal/conversations?'));
  assert.equal(lists.at(-1).url, '/api/personal/conversations?q=garden&archived=0');
});

test('file URLs stay inside the category API', async () => {
  const { c } = await opened();
  assert.equal(c.fileUrl('f/../x'), '/api/personal/files/f%2F..%2Fx');
});

// ---- Projects, servers, bypass ------------------------------------------------------------------
const server = (name, extra = {}) => ({ name, host: '10.20.30.20', port: 22, user: 'deploy', jump: null, note: '', publicKey: `ssh-ed25519 AAAA aiws-${name}`, fingerprint: null, state: 'new', detail: null, ...extra });
function withServers() {
  let cur = { ...conv, servers: [], bypass: false };
  return {
    'GET /api/personal/projects': [200, { projects: [{ name: 'Garden', updatedAt: 1, conversations: 2 }] }],
    'GET /api/personal/servers': [200, { servers: [server('web'), server('db')] }],
    'PATCH /api/personal/conversations/c1': (url, init) => { cur = { ...cur, ...JSON.parse(init.body) }; return [200, cur]; },
  };
}

test('projects and servers load with the category; a new conversation can belong to a project', async () => {
  const { c, srv } = await opened({ ...withServers(), 'POST /api/personal/conversations': (u, i) => [201, { ...conv, id: 'c2', ...JSON.parse(i.body) }],
    'GET /api/personal/conversations/c2': [200, { conversation: { ...conv, id: 'c2', project: 'Garden' }, messages: [], approvals: [], cursor: 0 }],
    'POST /api/personal/projects': (u, i) => [201, { name: JSON.parse(i.body).name, updatedAt: 1, conversations: 0 }] });
  assert.deepEqual(c.state.projects.map((p) => p.name), ['Garden']);
  assert.deepEqual(c.state.servers.map((s) => s.name), ['web', 'db']);
  await c.createProject('Shed');
  assert.ok(c.state.projects.some((p) => p.name === 'Shed'));
  await c.createConversation({ project: 'Garden' });
  const post = srv.calls.find((x) => x.method === 'POST' && x.url === '/api/personal/conversations');
  assert.deepEqual(JSON.parse(post.body), { project: 'Garden' });
  assert.equal(c.state.current.conversation.project, 'Garden');
});

test('bypass on needs an explicit yes; off does not', async () => {
  const { c, srv } = await opened(withServers());
  const asked = [];
  assert.equal(await c.setBypass(true, async (m) => { asked.push(m); return false; }), false);
  assert.equal(srv.calls.filter((x) => x.method === 'PATCH').length, 0, 'nothing sent after a no');
  await assert.rejects(() => c.setBypass(true), /confirm/);
  assert.equal(await c.setBypass(true, async () => true), true);
  assert.equal(c.state.current.conversation.bypass, true);
  assert.match(asked[0], /without asking/);
  assert.equal(await c.setBypass(false), true);
  assert.equal(c.state.current.conversation.bypass, false);
});

test('bypass with servers connected names the servers; connecting one while bypass is on asks too', async () => {
  const { c, srv } = await opened(withServers());
  await c.setServers(['web']);
  assert.deepEqual(c.state.current.conversation.servers, ['web']);
  let asked = '';
  await c.setBypass(true, (m) => { asked = m; return true; });
  assert.match(asked, /web/);
  asked = '';
  assert.equal(await c.setServers(['web', 'db'], (m) => { asked = m; return false; }), false);
  assert.match(asked, /db/);
  assert.deepEqual(c.state.current.conversation.servers, ['web']);
  await assert.rejects(() => c.setServers(['web', 'db']), /confirm/);
  assert.equal(await c.setServers([], undefined), true, 'disconnecting never asks');
  const patches = srv.calls.filter((x) => x.method === 'PATCH').map((x) => JSON.parse(x.body));
  assert.deepEqual(patches, [{ servers: ['web'] }, { bypass: true, confirm: { bypass: true, servers: ['web'] } }, { servers: [] }]);
});

test('servers: add, check with fingerprint confirmation, update, delete, copy the public key', async () => {
  const { c, srv } = await opened({ ...withServers(),
    'POST /api/personal/servers': (u, i) => [201, server(JSON.parse(i.body).name)],
    'POST /api/personal/servers/web/check': (u, i) => { const b = JSON.parse(i.body); return [200, b.fingerprint ? server('web', { fingerprint: b.fingerprint, state: 'ready' }) : server('web', { fingerprint: 'SHA256:abc', state: 'unconfirmed' })]; },
    'PATCH /api/personal/servers/web': (u, i) => [200, server('web', JSON.parse(i.body))],
    'DELETE /api/personal/servers/db': [204, null] });
  await c.addServer({ name: 'nas', host: '10.20.30.30', user: 'backup' });
  assert.ok(c.state.servers.some((s) => s.name === 'nas'));
  await c.checkServer('web');
  assert.equal(c.state.servers.find((s) => s.name === 'web').state, 'unconfirmed');
  await c.checkServer('web', 'SHA256:abc');
  assert.equal(c.state.servers.find((s) => s.name === 'web').state, 'ready');
  assert.deepEqual(JSON.parse(srv.calls.at(-1).body), { fingerprint: 'SHA256:abc' });
  await c.updateServer('web', { note: 'web box' });
  assert.equal(c.state.servers.find((s) => s.name === 'web').note, 'web box');
  await c.deleteServer('db');
  assert.ok(!c.state.servers.some((s) => s.name === 'db'));
  let copied = null;
  await c.copyPublicKey('web', { writeText: async (t) => { copied = t; } });
  assert.equal(copied, 'ssh-ed25519 AAAA aiws-web');
});

test('connecting a server while bypass is on sends the yes along, naming every connected server', async () => {
  const { c, srv } = await opened(withServers());
  await c.setBypass(true, () => true);
  await c.setServers(['web', 'db'], () => true);
  assert.deepEqual(JSON.parse(srv.calls.at(-1).body), { servers: ['web', 'db'], confirm: { bypass: true, servers: ['db', 'web'] } });
});

test('projects: rename follows into conversations, delete removes it', async () => {
  const { c, srv } = await opened({ ...withServers(), 'PATCH /api/personal/projects/Garden': (u, i) => [200, { name: JSON.parse(i.body).name, updatedAt: 2, conversations: 2 }],
    'DELETE /api/personal/projects/Shed%20one': [204, null] });
  c.state.projects.push({ name: 'Shed one', updatedAt: 1, conversations: 0 });
  await c.renameProject('Garden', 'Yard');
  assert.deepEqual(c.state.projects.map((p) => p.name), ['Yard', 'Shed one']);
  assert.equal(await c.deleteProject('Shed one'), true);
  assert.equal(srv.calls.at(-1).url, '/api/personal/projects/Shed%20one');
});

test('a changed host key is explained before it can be accepted, and the new fingerprint is the yes', async () => {
  const fpOld = 'SHA256:' + 'a'.repeat(43), fpNew = 'SHA256:' + 'b'.repeat(43);
  const { c, srv } = await opened({
    'GET /api/personal/servers': [200, { servers: [server('web', { state: 'failed', fingerprint: fpOld, offered: fpNew, detail: 'The host key changed.' })] }],
    'POST /api/personal/servers/web/check': (u, i) => [200, server('web', { state: 'ready', fingerprint: JSON.parse(i.body).fingerprint })],
  });
  const ch = c.hostKeyChange(c.state.servers[0]);
  assert.deepEqual(ch, { pinned: fpOld, now: fpNew });
  let asked = '';
  assert.equal(await c.acceptHostKey('web', (m) => { asked = m; return false; }), false);
  assert.match(asked, /identity of web .* has changed/);
  assert.match(asked, /another machine/);
  assert.ok(asked.includes(fpOld) && asked.includes(fpNew));
  assert.equal(srv.calls.filter((x) => x.url.endsWith('/check')).length, 0, 'nothing sent after a no');
  await assert.rejects(() => c.acceptHostKey('web'), /confirm/);
  assert.equal(await c.acceptHostKey('web', () => true), true);
  assert.deepEqual(JSON.parse(srv.calls.at(-1).body), { fingerprint: fpNew });
  assert.equal(c.state.servers[0].state, 'ready');
  assert.equal(c.hostKeyChange(server('x', { state: 'failed', detail: 'Signing in failed', offered: null })), null);
  assert.equal(c.hostKeyChange(server('x', { state: 'failed', detail: `it now shows ${fpNew}`, offered: null })), null, 'never read from detail');
});

// ---- Models, drafts, renewal ------------------------------------------------------------------
test('model labels: auto and families say what they mean right now; new ones are marked', async () => {
  const { c } = await opened({ 'GET /api/personal/state': [200, { category: 'personal', mcp: [], providers: [{ id: 'claude', label: 'Claude', signedIn: true, detail: null, defaultModel: 'auto', limits: [],
    models: [{ id: 'auto', label: 'Auto', efforts: [], defaultEffort: null, resolves: 'Opus 5.5', isNew: false }, { id: 'opus', label: 'Opus (newest)', efforts: [], defaultEffort: null, resolves: 'Opus 5.5', isNew: false },
      { id: 'claude-fable-5-2', label: 'Fable 5.2', efforts: [], defaultEffort: null, resolves: null, isNew: true }] }] }] });
  assert.equal(c.modelLabel('claude', 'auto'), 'Auto (now Opus 5.5)');
  assert.equal(c.modelLabel('claude', 'claude-fable-5-2'), 'Fable 5.2 (new)');
  assert.equal(c.modelLabel('claude', 'gone-model'), 'gone-model');
  assert.deepEqual(c.models('claude').map((m) => m.id), ['auto', 'opus', 'claude-fable-5-2']);
});

function memoryStorage() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; }

test('drafts are kept per conversation and cleared by a successful send', async () => {
  const storage = memoryStorage();
  FakeES.all = [];
  const srv = fakeServer({ ...baseRoutes(), 'POST /api/personal/conversations/c1/messages': [202, { message: msg('m9', { author: 'user', status: 'done' }) }] });
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: timers(), onSignedOut: () => {}, storage });
  await c.start({ category: 'personal', conversationId: 'c1' });
  c.saveDraft('half a thought');
  assert.equal(storage.getItem('aiws:draft:personal:c1'), 'half a thought');
  const again = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: timers(), onSignedOut: () => {}, storage });
  await again.start({ category: 'personal', conversationId: 'c1' });
  assert.equal(again.draft(), 'half a thought', 'back after a reload or a sign-in round trip');
  await again.send('half a thought, finished');
  assert.equal(storage.getItem('aiws:draft:personal:c1'), null);
});

test('renewal: at a quiet moment before the end, a silent round trip; with work in hand, wait', async () => {
  const storage = memoryStorage();
  const t = timers();
  let now = 1_000_000;
  const went = [];
  FakeES.all = [];
  const routes = { ...baseRoutes(), 'GET /api/session': [200, { user: { sub: '7', name: 'personal' }, csrf: 'tok', categories: [{ id: 'personal', title: 'Personal', icon: 'user', order: 0 }], expiresAt: now + 30 * 60_000 }] };
  const srv = fakeServer(routes);
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: t, storage, now: () => now, navigate: (u) => went.push(u), onSignedOut: () => went.push('signed-out'), locks: null, random: () => 0 });
  await c.start({ category: 'personal', conversationId: 'c1' });
  assert.equal(c.state.renewal, 'ok');
  now += 25 * 60_000; // 5 minutes left
  c.noteTyping();
  c.checkRenewal();
  assert.equal(c.state.renewal, 'due');
  assert.deepEqual(went, [], 'not while typing');
  c.saveDraft('keep me');   // typing, and the draft is stored as it is typed
  now += 30_000;
  c.checkRenewal();
  t.q.pop().fn();                // the short wait before asking whether another tab renewed
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(went.length, 1);
  assert.match(went[0], /^\/login\?prompt=none&return=/);
  assert.equal(storage.getItem('aiws:draft:personal:c1'), 'keep me', 'the draft is safe before leaving');
});

test('signed out in the middle of an upload: no navigation; a popup sign-in, then the work goes on with the new CSRF token', async () => {
  FakeES.all = [];
  const routes = { ...baseRoutes() };
  const srv = fakeServer(routes);
  const opened_ = [];
  const t = timers();
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: t, storage: memoryStorage(), navigate: () => { throw new Error('must not navigate'); },
    openWindow: (u) => opened_.push(u), onSignedOut: () => { throw new Error('must not leave'); } });
  await c.start({ category: 'personal', conversationId: 'c1' });
  c.addBusyCheck(() => true); // an upload is running
  routes['POST /api/personal/state/refresh'] = [401, { error: { code: 'signed_out', message: '' } }];
  await c.refreshState().catch(() => {});
  assert.equal(c.state.reauth, 'needed');
  const waiting = c.whenSignedIn();
  c.signInAgain();
  assert.deepEqual(opened_, ['/login?return=%2Fsigned-in']);
  routes['GET /api/session'] = [200, { user: { sub: '7', name: 'personal' }, csrf: 'tok2', categories: [{ id: 'personal', title: 'Personal', icon: 'user', order: 0 }], expiresAt: Date.now() + 3600_000 }];
  t.q.pop().fn();
  await waiting;
  assert.equal(c.state.reauth, null);
  assert.equal(c.state.csrf, 'tok2');
});

test('program versions from the nightly update', async () => {
  const { c } = await opened({ 'GET /api/programs': [200, { programs: [{ provider: 'claude', program: 'claude', current: '2.1.351', previous: null, candidate: '2.1.351', result: 'switched', message: 'ok', checkedAt: 1 }] }] });
  await c.loadPrograms();
  assert.equal(c.state.programs[0].current, '2.1.351');
});

// ---- Attachments, jump accounts, stream end -------------------------------------------------------------------------------
test('chat attachments keep their category; one switched away from is not attached elsewhere', async () => {
  const routes = { 'POST /api/personal/conversations/c1/files': (u, i) => [200, { id: 'f' + i.headers['X-Filename'], name: 'x', mime: 'text/plain', size: 1 }] };
  const { c, srv } = await opened(routes);
  const t0 = c.upload([{ name: 'one', size: 1, type: '' }, { name: 'two', size: 1, type: '' }]);
  await c.selectCategory('work');
  await t0;
  const ups = srv.calls.filter((x) => x.url.endsWith('/files'));
  assert.ok(ups.every((x) => x.url === '/api/personal/conversations/c1/files'), ups.map((x) => x.url).join(' '));
  assert.deepEqual(c.state.attachments, [], 'nothing attached in work');
});

test('the yes names the jump accounts too; a 428 asks again with the runner\'s list and sends that', async () => {
  let cur = { ...conv, servers: [], bypass: false };
  const { c, srv } = await opened({
    'GET /api/personal/servers': [200, { servers: [server('web', { jump: 'hop', state: 'ready' }), server('hop', { state: 'ready' })] }],
    'PATCH /api/personal/conversations/c1': (u, i) => {
      const b = JSON.parse(i.body);
      if (b.bypass && JSON.stringify(b.confirm?.servers?.slice().sort()) !== JSON.stringify(['hop', 'old', 'web'])) return [428, { error: { code: 'confirm', message: 'x' }, servers: ['hop', 'old', 'web'] }];
      cur = { ...cur, ...b }; delete cur.confirm; return [200, cur];
    },
  });
  await c.setServers(['web']);
  const asked = [];
  assert.equal(await c.setBypass(true, (m) => { asked.push(m); return true; }), true);
  const patches = srv.calls.filter((x) => x.method === 'PATCH').map((x) => JSON.parse(x.body));
  assert.deepEqual(patches[1].confirm.servers.slice().sort(), ['hop', 'web'], 'first yes: web and the server it goes through');
  assert.match(asked[1], /old/, 'the second question names what the runner says is still reachable');
  assert.deepEqual(patches[2].confirm.servers, ['hop', 'old', 'web']);
  assert.equal(c.state.current.conversation.bypass, true);
  cur.bypass = false; c.state.current.conversation.bypass = false;
  assert.equal(await c.setBypass(true, (m) => !/old/.test(m)), false, 'a no to the second question sends nothing more');
});

test('the stream\'s normal end (60 s) reconnects at once from the cursor, without a visible break', async () => {
  let now = 0;
  FakeES.all = [];
  const srv = fakeServer(baseRoutes());
  const t = timers();
  const seen = [];
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: t, now: () => now, onSignedOut: () => {} });
  await c.start({ category: 'personal', conversationId: 'c1' });
  const es = FakeES.all.at(-1);
  es.open();
  es.fire('text', { messageId: 'm1', delta: 'lo' }, 11);
  c.subscribe((s) => seen.push(s.stream));
  now += 60_000;
  es.fail();
  await tick();
  const next = FakeES.all.at(-1);
  assert.notEqual(next, es);
  assert.equal(next.url, '/live/personal/conversations/c1/events?after=11');
  assert.ok(!seen.includes('retrying'), 'no "reconnecting" flash: ' + seen.join(','));
  assert.equal(srv.calls.filter((x) => x.url === '/api/session').length, 1, 'no extra round trip');
  next.open();
  next.fire('text', { messageId: 'm1', delta: '!' }, 12);
  assert.equal(c.state.current.messages[0].text, 'Hello!');
  next.fail();   // a real failure soon after: the careful path again
  await tick(); await tick();
  assert.equal(c.state.stream, 'retrying');
});

test('activity: every category, asked at start, again in 4 s (15 s when hidden), at once after a send; never two at a time', async () => {
  FakeES.all = [];
  const routes = { ...baseRoutes(),
    'GET /api/activity': [200, { activity: { personal: [{ id: 'c9', title: 'Busy', state: 'working', providers: ['claude'], since: 5 }], work: [] } }],
    'POST /api/personal/conversations/c1/messages': [202, { message: msg('m9', { status: 'queued' }) }] };
  const srv = fakeServer(routes);
  let gate = null, inFlight = 0, most = 0;
  const fetch = async (...a) => { if (String(a[0]).startsWith('/api/activity')) { inFlight++; most = Math.max(most, inFlight); if (gate) await gate; inFlight--; } return srv.fetch(...a); };
  const poll = timers();
  let hide = false;
  const c = createClient({ fetch, EventSource: FakeES, timers: timers(), pollTimers: poll, hidden: () => hide, onSignedOut: () => {} });
  await c.start({ category: 'personal', conversationId: 'c1' });
  await tick(); await tick();
  assert.deepEqual(c.state.activity.personal, [{ id: 'c9', title: 'Busy', state: 'working', providers: ['claude'], since: 5 }]);
  assert.deepEqual(c.state.activity.work, []);
  assert.equal(poll.q.at(-1).ms, 4000);
  hide = true;
  poll.q.pop().fn();
  await tick(); await tick();
  assert.equal(poll.q.at(-1).ms, 15000, 'slower while hidden, not stopped');
  await c.send('hello');
  assert.equal(poll.q.at(-1).ms, 400, 'a send asks again almost at once');
  let open; gate = new Promise((r) => { open = r; });
  const before = srv.calls.filter((x) => x.url === '/api/activity').length;
  c.refreshActivity(); c.refreshActivity(); c.refreshActivity();
  await tick();
  open(); gate = null;
  await tick(); await tick(); await tick(); await tick();
  assert.equal(most, 1, 'never two requests at once');
  assert.equal(srv.calls.filter((x) => x.url === '/api/activity').length - before, 2, 'three asks while one ran: that one plus one more');
});

test('activity: tests and pages that pass their own timers get no polling unless asked', async () => {
  const { srv } = await opened();
  await tick();
  assert.equal(srv.calls.filter((x) => x.url === '/api/activity').length, 0);
});

test('modes: compare and lead are offered, and their ordered participants go to the runner as they are', async () => {
  const { MODES } = await import('../../public/js/client.js');
  assert.deepEqual(MODES, ['solo', 'round', 'compare', 'lead', 'team']);
  const { c, srv } = await opened({ 'PATCH /api/personal/conversations/c1': (u, i) => [200, { ...conv, ...JSON.parse(i.body) }] });
  const parts = [{ provider: 'gemini', model: 'auto', effort: null }, { provider: 'claude', model: 'auto', effort: null }];
  await c.updateConversation({ mode: 'lead', participants: parts });
  assert.deepEqual(JSON.parse(srv.calls.at(-1).body), { mode: 'lead', participants: parts });
  assert.equal(c.state.current.conversation.participants[0].provider, 'gemini');
});


// ---- Several tabs: CSRF repair and one renewal for all ------------------------------------------
const sessionOf = (csrf, expiresAt) => [200, { user: { sub: '7', name: 'personal' }, csrf, categories: [{ id: 'personal', title: 'Personal', icon: 'user', order: 0 }], expiresAt }];

test('a write refused for the CSRF token (another tab renewed) takes the new token and is sent once more', async () => {
  let posts = 0;
  const { c, srv, routes } = await opened({ 'POST /api/personal/conversations/c1/messages': (u, i) => (++posts === 1 ? [403, { error: { code: 'csrf', message: 'The request was refused: missing or wrong CSRF token.' } }] : [202, { message: msg('m9', { author: 'user', status: 'done' }) }]) });
  routes['GET /api/session'] = sessionOf('tok2', Date.now() + 3600_000);
  const sent = await c.send('hello');
  assert.ok(sent, 'sent');
  const tries = srv.calls.filter((x) => x.url === '/api/personal/conversations/c1/messages');
  assert.equal(tries.length, 2);
  assert.equal(tries[1].headers['X-CSRF-Token'], 'tok2');
  assert.equal(c.state.csrf, 'tok2');
  assert.equal(c.state.error, null);
});

test('a second refusal is shown as before, and the request is not sent a third time', async () => {
  const { c, srv } = await opened({ 'POST /api/personal/conversations/c1/messages': [403, { error: { code: 'csrf', message: 'The request was refused: missing or wrong CSRF token.' } }] });
  assert.equal(await c.send('hello'), null);
  assert.equal(srv.calls.filter((x) => x.url === '/api/personal/conversations/c1/messages').length, 2);
  assert.equal(c.state.error.code, 'csrf');
});

test('request(): the same repair for pages that read the answer themselves; GET is never repeated', async () => {
  let n = 0;
  const { c, srv, routes } = await opened({ 'PATCH /api/personal/conversations/c1': () => (++n === 1 ? [403, { error: { code: 'csrf', message: 'x' } }] : [428, { error: { code: 'confirm', message: 'y' }, servers: ['a'] }]) });
  routes['GET /api/session'] = sessionOf('tok3', Date.now() + 3600_000);
  const r = await c.request('PATCH', '/api/personal/conversations/c1', { body: { bypass: true } });
  assert.deepEqual([r.status, r.data.servers], [428, ['a']]);
  assert.equal(srv.calls.filter((x) => x.method === 'PATCH').length, 2);
});

test('renewal: when another tab has renewed already, this tab takes the new end and stays', async () => {
  let now = 1_000_000;
  const went = [];
  const t = timers();
  const routes = { ...baseRoutes(), 'GET /api/session': sessionOf('tok', now + 30 * 60_000) };
  const srv = fakeServer(routes);
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: t, now: () => now, navigate: (u) => went.push(u), onSignedOut: () => {}, locks: null, random: () => 0 });
  await c.start({ category: 'personal', conversationId: 'c1' });
  now += 26 * 60_000;
  routes['GET /api/session'] = sessionOf('tok', now + 60 * 60_000);   // the other tab's round trip
  c.checkRenewal();
  t.q.pop().fn();
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual(went, []);
  assert.equal(c.state.renewal, 'ok');
  assert.equal(c.state.expiresAt, now + 60 * 60_000);
});

test('renewal: with Web Locks only the tab holding the lock leaves; the others wait and ask again', async () => {
  let now = 1_000_000;
  let held = false;
  const locks = { request: async (name, opts, fn) => { if (held) return fn(null); held = true; return fn({ name }); } };
  const make = async () => {
    const went = [];
    const t = timers();
    const routes = { ...baseRoutes(), 'GET /api/session': sessionOf('tok', now + 30 * 60_000) };
    const c = createClient({ fetch: fakeServer(routes).fetch, EventSource: FakeES, timers: t, now: () => now, navigate: (u) => went.push(u), onSignedOut: () => {}, locks, random: () => 0 });
    await c.start({ category: 'personal', conversationId: 'c1' });
    return { c, went, t };
  };
  const a = await make(), b = await make();
  now += 26 * 60_000;
  a.c.checkRenewal(); b.c.checkRenewal();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(a.went.length + b.went.length, 1, 'one tab leaves');
  assert.ok(b.t.q.some((x) => x.ms >= 15_000), 'the other waits, then asks again');
});

// ---- Plan numbers stay fresh ----------------------------------------------------------------------
const stateRoutes = (limits) => ({ ...baseRoutes(), 'GET /api/activity': [200, { activity: {} }],
  'GET /api/personal/state': () => [200, { category: 'personal', providers: [{ id: 'claude', label: 'Claude', signedIn: true, detail: null, models: [], defaultModel: null, limits: limits() }], mcp: [] }] });
async function freshClient(limits, extra = {}) {
  FakeES.all = [];
  const srv = fakeServer({ ...stateRoutes(limits), ...extra });
  const poll = timers();
  const doc = new EventTarget();
  doc.hidden = false;
  let t = 1_000_000;
  const c = createClient({ fetch: srv.fetch, EventSource: FakeES, timers: timers(), pollTimers: poll, document: doc, now: () => t, onSignedOut: () => {} });
  await c.start({ category: 'personal', conversationId: 'c1' });
  await tick(); await tick();
  return { c, srv, poll, doc, advance: (ms) => { t += ms; } };
}
const stateCalls = (srv) => srv.calls.filter((x) => x.url === '/api/personal/state');
const limit = (p) => [{ label: '5h', usedPercent: p, resetsAt: null }];

test('plan numbers: every 5 minutes while shown (plain GET /state, never /state/refresh); not while hidden', async () => {
  let used = 10;
  const { c, srv, poll, doc } = await freshClient(() => limit(used));
  const before = stateCalls(srv).length;
  used = 40;
  const every = poll.q.find((x) => x.ms === 5 * 60_000);
  assert.ok(every, 'a 5-minute round is planned');
  await every.fn(); await tick();
  assert.equal(stateCalls(srv).length, before + 1);
  assert.equal(c.state.providers[0].limits[0].usedPercent, 40);
  assert.equal(srv.calls.filter((x) => x.url.endsWith('/state/refresh')).length, 0);
  doc.hidden = true;
  await poll.q.filter((x) => x.ms === 5 * 60_000).at(-1).fn(); await tick();
  assert.equal(stateCalls(srv).length, before + 1, 'hidden: not asked');
});

test('plan numbers: when the window is shown again after more than a minute, at once; within a minute, not', async () => {
  const { srv, doc, advance } = await freshClient(() => limit(5));
  const before = stateCalls(srv).length;
  advance(30_000);
  doc.dispatchEvent(new Event('visibilitychange'));
  await tick(); await tick();
  assert.equal(stateCalls(srv).length, before, 'shown again after 30 s: not asked');
  advance(61_000);
  doc.dispatchEvent(new Event('visibilitychange'));
  await tick(); await tick();
  assert.equal(stateCalls(srv).length, before + 1);
});

test('plan numbers: 20 s after a turn ends in this window; no redraw when nothing changed; one at a time', async () => {
  const { c, srv, poll } = await freshClient(() => limit(5));
  const es = FakeES.all.at(-1);
  es.open();
  es.fire('message', msg('m1', { status: 'running' }), 20);
  es.fire('message', msg('m1', { status: 'done', text: 'hi' }), 21);
  const after = poll.q.filter((x) => x.ms === 20_000).at(-1);
  assert.ok(after, 'planned 20 s after the turn ended');
  let draws = 0;
  c.subscribe(() => draws++);
  const before = stateCalls(srv).length;
  const a = after.fn(), b = c.refreshStateQuietly();
  await a; await b; await tick();
  assert.equal(stateCalls(srv).length, before + 1, 'never two at once');
  assert.equal(draws, 0, 'same numbers: no redraw');
});

// ---- Tabs, the account, the AIs' own sign-in -------------------------------------------------------
const tab = (id, title, icon, order) => ({ id, title, icon, order });

test('tabs: add, rename, reorder and remove update state.categories before they resolve', async () => {
  let tabs = [tab('work', 'Work', 'case', 0), tab('personal', 'Personal', 'user', 1)];
  const session = () => [200, { user: { sub: '7', name: 'owner' }, csrf: 'tok', categories: tabs }];
  const { c, srv } = await opened({
    'GET /api/session': session,
    'POST /api/tabs': (u, init) => { const b = JSON.parse(init.body); const t = tab('clients', b.title, b.icon, 2); tabs = [...tabs, t]; return [201, { tab: t }]; },
    'PATCH /api/tabs/clients': (u, init) => { const b = JSON.parse(init.body); tabs = tabs.map((t) => (t.id === 'clients' ? { ...t, ...b } : t)); return [200, { tab: tabs[2] }]; },
    'PUT /api/tabs/order': (u, init) => { const ids = JSON.parse(init.body).ids; tabs = ids.map((id, i) => ({ ...tabs.find((t) => t.id === id), order: i })); return [200, { tabs }]; },
    'POST /api/account/reauth': [200, { ok: true }],
    'DELETE /api/tabs/clients': (u, init) => { assert.deepEqual(JSON.parse(init.body), { confirm: 'Customers' }); tabs = tabs.filter((t) => t.id !== 'clients'); return [204, null]; },
  });
  assert.deepEqual(c.state.categories.map((t) => t.id), ['work', 'personal'], 'sorted by order');
  const added = await c.addTab({ title: 'Clients', icon: 'people' });
  assert.equal(added.id, 'clients');
  assert.deepEqual(c.state.categories.map((t) => t.title), ['Work', 'Personal', 'Clients']);
  assert.deepEqual(c.state.activity.clients, []);
  await c.updateTab('clients', { title: 'Customers' });
  assert.equal(c.state.categories[2].title, 'Customers');
  await c.orderTabs(['clients', 'work', 'personal']);
  assert.deepEqual(c.state.categories.map((t) => t.id), ['clients', 'work', 'personal']);
  await c.removeTab('clients', { confirm: 'Customers', password: 'correct horse battery' });
  assert.deepEqual(c.state.categories.map((t) => t.id), ['work', 'personal']);
  const order = srv.calls.map((x) => x.method + ' ' + x.url).filter((x) => /reauth|DELETE/.test(x));
  assert.deepEqual(order, ['POST /api/account/reauth', 'DELETE /api/tabs/clients'], 'the password first, then the removal');
  assert.ok(!JSON.stringify(c.state).includes('correct horse'), 'the password is not kept');
});

test('tabs: a second add while one runs is the same request (no double tab); no timeout before 90 s', async () => {
  let release, calls = 0, made = false;
  const { c, t } = await opened({
    'GET /api/session': () => [200, { user: { sub: '7', name: 'owner' }, csrf: 'tok', categories: [tab('work', 'Work', 'case', 0), tab('personal', 'Personal', 'user', 1), ...(made ? [tab('slow', 'Slow', 'star', 2)] : [])] }],
    'POST /api/tabs': () => { calls++; return new Promise((r) => { release = () => { made = true; r([201, { tab: tab('slow', 'Slow', 'star', 2) }]); }; }); },
  });
  const fetchLike = c.state;   // keep the client alive
  const a = c.addTab({ title: 'Slow', icon: 'star' }), b = c.addTab({ title: 'Slow', icon: 'star' });
  await tick();
  assert.equal(calls, 1);
  const abort = t.q.find((x) => x.ms >= 90_000);
  assert.ok(abort && abort.ms >= 90_000, 'any timeout is 90 s or more');
  assert.ok(!t.q.some((x) => x.ms > 1000 && x.ms < 90_000 && /abort/.test(String(x.fn))), 'no earlier abort');
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.id, 'slow'); assert.equal(rb.id, 'slow');
  assert.ok(fetchLike.categories.some((x) => x.id === 'slow'));
});

test('tabs: a refusal comes back as an error with the server\'s sentence; state is unchanged', async () => {
  const { c } = await opened({
    'DELETE /api/tabs/work': [409, { error: { code: 'busy', message: 'An AI is working in this tab.' } }],
    'POST /api/tabs': [409, { error: { code: 'limit', message: 'There can be at most 12 tabs.' } }],
  });
  await assert.rejects(c.removeTab('work', { confirm: 'Work' }), /An AI is working/);
  await assert.rejects(c.addTab({ title: 'Thirteen', icon: 'star' }), /at most 12/);
  assert.deepEqual(c.state.categories.map((t) => t.id), ['work', 'personal']);
});

test('account: the calls go where the API says, with only what they need', async () => {
  const seen = [];
  const rec = (status, body) => (u, init) => { seen.push([init.method, u, init.body ? JSON.parse(init.body) : null]); return [status, body]; };
  const { c } = await opened({
    'GET /api/account': rec(200, { name: 'owner', auth: 'password', totp: false, sessions: 2 }),
    'POST /api/account/password': rec(200, { ok: true }),
    'POST /api/account/totp/start': rec(200, { secret: 'ABC', uri: 'otpauth://totp/x?secret=ABC' }),
    'POST /api/account/totp/confirm': rec(200, { recovery: ['aaaa', 'bbbb'] }),
    'DELETE /api/account/totp': rec(200, { ok: true }),
    'POST /api/account/reauth': rec(200, { ok: true }),
    'POST /api/account/signout-all': rec(200, { next: '/' }),
  });
  assert.equal((await c.account()).auth, 'password');
  await c.changePassword({ current: 'old password 1', new: 'new password 12' });
  assert.equal((await c.totpStart()).secret, 'ABC');
  assert.deepEqual((await c.totpConfirm(' 123456 ')).recovery, ['aaaa', 'bbbb']);
  await c.totpOff({ password: 'pw' });
  await c.reauth({ password: 'pw' });
  await c.signOutAll();
  assert.equal(c.state.signedOut, true);
  assert.deepEqual(seen.map(([m, u, b]) => [m, u, b]), [
    ['GET', '/api/account', null],
    ['POST', '/api/account/password', { current: 'old password 1', new: 'new password 12' }],
    ['POST', '/api/account/totp/start', {}],
    ['POST', '/api/account/totp/confirm', { code: '123456' }],
    ['DELETE', '/api/account/totp', { password: 'pw' }],
    ['POST', '/api/account/reauth', { password: 'pw' }],
    ['POST', '/api/account/signout-all', {}],
  ]);
});

test('AI sign-in: link, device code, code pasted back, done; read once a second only while watched', async () => {
  let si = { id: 's1', provider: 'chatgpt', state: 'starting', url: null, userCode: null, prompt: null, detail: null, startedAt: 1 };
  const inputs = [];
  const { c, t, srv } = await opened({
    'POST /api/personal/signin/chatgpt': () => [201, { id: 's1', state: 'starting' }],
    'GET /api/personal/signin/s1': () => [200, si],
    'POST /api/personal/signin/s1/input': (u, init) => { inputs.push(JSON.parse(init.body).text); si = { ...si, state: 'working', prompt: null }; return [200, si]; },
  });
  const storage = [];
  const first = await c.signIn('chatgpt');
  assert.equal(first.id, 's1');
  assert.equal(c.state.signins.chatgpt.state, 'starting');
  const reads = () => srv.calls.filter((x) => x.url === '/api/personal/signin/s1').length;
  const next = async () => { const p = t.q.filter((x) => x.ms === 1000).at(-1); await p.fn(); await tick(); };
  si = { ...si, state: 'open_link', url: 'https://auth.example/device', userCode: 'ABCD-EFGH' };
  await next();
  assert.equal(c.state.signins.chatgpt.url, 'https://auth.example/device');
  assert.equal(c.state.signins.chatgpt.userCode, 'ABCD-EFGH');
  si = { ...si, state: 'needs_code', prompt: 'Paste the code:' };
  await next();
  assert.equal(c.state.signins.chatgpt.prompt, 'Paste the code:');
  await c.signInInput('s1', 'SECRET-CODE-42');
  assert.deepEqual(inputs, ['SECRET-CODE-42']);
  assert.ok(!JSON.stringify(c.state).includes('SECRET-CODE-42'), 'the typed code is not kept in state');
  assert.equal(c.state.signins.chatgpt.state, 'working');
  // The dialog closes: no more reads, even when a planned one comes due.
  c.watchSignIns(false);
  const before = reads();
  await t.q.filter((x) => x.ms === 1000).at(-1).fn(); await tick();
  assert.equal(reads(), before, 'not read while the dialog is closed');
  // Opened again: read at once.
  si = { ...si, state: 'done' };
  c.watchSignIns(true); await tick(); await tick();
  assert.equal(c.state.signins.chatgpt.state, 'done');
  const after = reads();
  for (const x of t.q.filter((x) => x.ms === 1000)) await x.fn();
  await tick();
  assert.equal(reads(), after, 'ended: no more reads');
  assert.equal(storage.length, 0);
});

test('AI sign-in: a question, a failure, a cancel, and the 15-minute end (404) are all shown', async () => {
  let si = { id: 's2', provider: 'gemini', state: 'needs_code', url: 'https://auth.example/g', userCode: null, prompt: 'Choose 1 or 2:', detail: null, startedAt: 1 };
  let gone = false, deleted = 0;
  const { c, t } = await opened({
    'POST /api/personal/signin/gemini': () => [201, { id: 's2', state: 'needs_code' }],
    'GET /api/personal/signin/s2': () => (gone ? [404, { error: { code: 'not_found', message: 'No such sign-in.' } }] : [200, si]),
    'DELETE /api/personal/signin/s2': () => { deleted++; return [204, null]; },
    'POST /api/personal/signout/gemini': [200, { id: 'gemini', label: 'Gemini', signedIn: false, detail: null, models: [], defaultModel: null, limits: [] }],
  });
  await c.signIn('gemini');
  assert.equal(c.state.signins.gemini.prompt, 'Choose 1 or 2:');
  si = { ...si, state: 'failed', url: null, prompt: null, detail: 'The vendor refused the sign-in.' };
  await t.q.filter((x) => x.ms === 1000).at(-1).fn(); await tick();
  assert.equal(c.state.signins.gemini.state, 'failed');
  assert.equal(c.state.signins.gemini.detail, 'The vendor refused the sign-in.');
  // again, then cancelled
  si = { ...si, state: 'open_link', url: 'https://auth.example/g', detail: null };
  await c.signIn('gemini');
  await c.signInCancel('s2');
  assert.equal(deleted, 1);
  assert.equal(c.state.signins.gemini, undefined, 'cancelled: gone from the view');
  // again, then the server ended it (15 minutes) and forgot it
  await c.signIn('gemini');
  gone = true;
  await t.q.filter((x) => x.ms === 1000).at(-1).fn(); await tick();
  assert.equal(c.state.signins.gemini.state, 'failed');
  assert.equal(c.state.signins.gemini.url, null);
  await c.signOutAi('gemini');
});

test('AI sign-in belongs to its tab: switching tabs shows that tab\'s own', async () => {
  const { c } = await opened({
    'POST /api/personal/signin/claude': [201, { id: 's3', state: 'open_link', provider: 'claude', url: 'https://auth.example/c' }],
    'GET /api/personal/signin/s3': [200, { id: 's3', provider: 'claude', state: 'open_link', url: 'https://auth.example/c', userCode: null, prompt: null, detail: null, startedAt: 1 }],
  });
  await c.signIn('claude');
  assert.ok(c.state.signins.claude);
  await c.selectCategory('work');
  assert.deepEqual(c.state.signins, {});
  await c.selectCategory('personal');
  assert.equal(c.state.signins.claude.id, 's3');
});

// ---- Team mode: roles, saved teams, members ------------------------------------------------------
test('team mode: roles and teams load per tab; changes update state; refusals give null and the server\'s sentence', async () => {
  const roles = [{ id: 'lead', title: 'Lead', brief: 'b', writes: true, builtin: true }, { id: 'coder', title: 'Coder', brief: 'b', writes: true, builtin: true }];
  const seen = [];
  const rec = (status, body) => (u, init) => { seen.push([init.method || 'GET', u, init.body ? JSON.parse(init.body) : null]); return [status, typeof body === 'function' ? body(init) : body]; };
  const { c } = await opened({
    'GET /api/personal/roles': [200, { roles }],
    'GET /api/personal/teams': [200, { teams: [] }],
    'POST /api/personal/roles': rec(201, (init) => ({ role: { id: 'r-1', ...JSON.parse(init.body), builtin: false } })),
    'PATCH /api/personal/roles/r-1': rec(200, (init) => ({ role: { id: 'r-1', title: 'Tester', brief: JSON.parse(init.body).brief, writes: false, builtin: false } })),
    'DELETE /api/personal/roles/r-1': rec(409, { error: { code: 'in_use', message: 'A saved team uses this role.' } }),
    'POST /api/personal/teams': rec(201, (init) => ({ team: { id: 't-1', name: JSON.parse(init.body).name, members: JSON.parse(init.body).members.map((m, i) => ({ ...m, id: 'm' + i, name: 'N' + i })) } })),
    'PATCH /api/personal/teams/t-1': rec(200, (init) => ({ team: { id: 't-1', name: JSON.parse(init.body).name, members: [] } })),
    'DELETE /api/personal/teams/t-1': rec(204, null),
    'PATCH /api/personal/conversations/c1': rec(200, (init) => ({ ...conv, mode: 'team', members: JSON.parse(init.body).members })),
  });
  assert.deepEqual(c.state.roles.map((r) => r.id), ['lead', 'coder']);
  const r = await c.addRole({ title: 'Tester', brief: 'Tests things.', writes: false, junk: 1 });
  assert.equal(r.id, 'r-1');
  assert.deepEqual(seen.at(-1)[2], { title: 'Tester', brief: 'Tests things.', writes: false }, 'only title, brief, writes');
  await c.updateRole('r-1', { brief: 'Tests more.' });
  assert.equal(c.state.roles.find((x) => x.id === 'r-1').brief, 'Tests more.');
  assert.equal(await c.removeRole('r-1'), false);
  assert.match(c.state.error.message, /saved team uses/);
  assert.ok(c.state.roles.some((x) => x.id === 'r-1'), 'a refused removal changes nothing');
  const t = await c.addTeam({ name: 'Crew', members: [{ id: 'x', name: 'Boss', role: 'lead', provider: 'claude', model: 'opus', effort: null }] });
  assert.equal(t.id, 't-1');
  assert.deepEqual(seen.at(-1)[2].members[0], { role: 'lead', provider: 'claude', model: 'opus', effort: null, id: 'x', name: 'Boss' });
  await c.updateTeam('t-1', { name: 'Crew 2' });
  assert.equal(c.state.teams[0].name, 'Crew 2');
  assert.equal(await c.removeTeam('t-1'), true);
  assert.deepEqual(c.state.teams, []);
  const changed = await c.updateConversation('c1', { mode: 'team', members: [{ id: 'a', name: 'Lead', role: 'lead', provider: 'claude', model: 'opus', effort: null }] });
  assert.equal(changed.mode, 'team');
  assert.equal(changed.members[0].name, 'Lead');
  assert.equal(c.state.current.conversation.mode, 'team', 'updateConversation(id, patch) updates the open one');
  assert.deepEqual(seen.at(-1)[1], '/api/personal/conversations/c1');
});

test('a manual model check wins over an older background response', async () => {
  const { c, srv, routes } = await opened();
  const stale = Promise.withResolvers();
  routes['GET /api/personal/state'] = () => stale.promise;
  const background = c.refreshStateQuietly();
  const providers = [{ id: 'claude', models: [{ id: 'auto', resolves: 'New model' }] }];
  routes['POST /api/personal/state/refresh'] = [200, { providers }];
  assert.deepEqual(await c.refreshState(), { ok: true });
  assert.equal(srv.calls.at(-1).headers['X-CSRF-Token'], 'tok');
  stale.resolve([200, { providers: [] }]);
  await background;
  assert.deepEqual(c.state.providers, providers);
  assert.equal(c.state.busy.state, false);
});

test('a failed model check keeps the last list and lets the user retry', async () => {
  const { c, routes } = await opened();
  const previous = c.state.providers;
  const path = 'POST /api/personal/state/refresh';
  routes[path] = [503, { error: { code: 'offline', message: 'Unavailable' } }];
  assert.deepEqual(await c.refreshState(), { ok: false, message: 'Unavailable' });
  assert.equal(c.state.providers, previous);
  assert.equal(c.state.busy.state, false);
  routes[path] = [200, { providers: [] }];
  assert.deepEqual(await c.refreshState(), { ok: true });
  assert.deepEqual(c.state.providers, []);
});
