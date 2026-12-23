// A stand-in for one category's runner (runner/src/contract.ts), on a unix socket.
// node mock-runner.mjs <socket> <category> <logfile>
// Logs every request it receives as a JSON line, so the tests can see exactly what got through.
// Test-only routes start with /__ and must never be reachable through the site.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createFs } from './mock-fs.mjs';
import { createExtra } from './mock-extra.mjs';
import { createGit } from './mock-git.mjs';
import { createTeam } from './mock-team.mjs';

const [socket, category, logFile] = process.argv.slice(2);
const files_ = createFs(process.env.MOCK_FS_ROOT);
const extra = createExtra(process.env.MOCK_MCP_AUTH, (e) => log(e));
const git = createGit((e) => log(e));
const keepaliveMs = Number(process.env.MOCK_KEEPALIVE_MS || 15000);
const now = () => Math.floor(Date.now() / 1000);
let n = 0;
const id = (p) => `${p}_${(++n).toString(36)}${crypto.randomBytes(3).toString('hex')}`;

const providers = [
  { id: 'claude', label: 'Claude', signedIn: true, detail: null, defaultModel: 'opus-5.5',
    models: [{ id: 'opus-5.5', label: 'Opus 5.5', efforts: ['low', 'high'], defaultEffort: 'high' }, { id: 'fable-5.2', label: 'Fable 5.2', efforts: [], defaultEffort: null }],
    limits: [{ label: '5 hours', usedPercent: 12, resetsAt: now() + 3600 }] },
  { id: 'chatgpt', label: 'ChatGPT', signedIn: true, detail: null, defaultModel: 'gpt-6.3',
    models: [{ id: 'gpt-6.3', label: 'GPT-6.3 Astra', efforts: ['medium'], defaultEffort: 'medium' }], limits: [] },
  { id: 'gemini', label: 'Gemini', signedIn: false, detail: 'Not signed in', defaultModel: null, models: [], limits: [] },
];
const mcp = [{ name: 'blender', enabled: false }, { name: 'github', enabled: true }];
const conversations = new Map();
const signins = new Map();
function signedIn(si) {
  Object.assign(si, { state: 'done', url: null, userCode: null, prompt: null, detail: null });
  const pr = providers.find((x) => x.id === si.provider);
  if (pr) Object.assign(pr, { signedIn: true, detail: null });
}
const servers = new Map(); // id -> { conv, messages: [], approvals: [] }
const roles = new Map(['lead', 'designer', 'coder', 'workhorse', 'writer', 'reviewer', 'researcher'].map((r) => [r, { id: r, title: r[0].toUpperCase() + r.slice(1), brief: '', writes: !['reviewer', 'researcher'].includes(r), builtin: true }]));
const teams = new Map();
const files = new Map();
const events = []; // { seq, conv, event, data }
const subscribers = new Set();
let seq = 0;

function emit(conv, event, data) {
  const e = { seq: ++seq, conv, event, data };
  events.push(e);
  for (const s of subscribers) if (s.conv === conv) s.send(e);
}
function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}
const team = createTeam({ emit, message, id });
const fail = (res, status, code, message) => json(res, status, { error: { code, message } });
function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve(null); } });
  });
}
function log(entry) { fs.appendFileSync(logFile, JSON.stringify(entry) + '\n'); }

// The contract's rule (the runner checks it): bypass together with servers needs confirm naming exactly
// the servers and the ones they go through; otherwise 428 {error, servers}.
function reach(names) {
  const out = new Set();
  const add = (n) => { if (out.has(n)) return; out.add(n); const j = servers.get(n)?.jump; if (j) add(j); };
  for (const n of names) add(n);
  return [...out].sort();
}
function confirmFails(names, confirm) {
  const set = reach(names);
  if (!set.length) return null;
  const named = confirm && confirm.bypass === true && Array.isArray(confirm.servers) ? [...new Set(confirm.servers)].sort() : null;
  return named && JSON.stringify(named) === JSON.stringify(set) ? null : set;
}
function newConversation(body) {
  const c = { id: id('c'), title: body.title || 'New conversation', mode: body.mode || 'solo', rounds: 1,
    participants: body.participants || [{ provider: 'claude', model: 'opus-5.5', effort: 'high' }],
    archived: false, createdAt: now(), updatedAt: now(), busy: false, project: body.project ?? null, bypass: !!body.bypass, servers: body.servers || [], members: team.members(body, teams, roles) };
  conversations.set(c.id, { conv: c, messages: [], approvals: [], waiting: [] });
  return c;
}
function message(conv, author, text, status) {
  return { id: id('m'), conversationId: conv, author, model: author === 'user' ? null : 'opus-5.5', text, thinking: '',
    tools: [], files: [], status, note: null, createdAt: now(), finishedAt: status === 'running' ? null : now() };
}

// Messages written while an answer runs: the next one goes after a good end, or at once when it was sent "now".
function publishWaiting(e) { emit(e.conv.id, 'waiting', { waiting: e.waiting }); }
function waitingOut(e, status) {
  const w = e.waiting.find((x) => x.id === e.next) || (status === 'done' && e.waiting[0]?.state === 'waiting' ? e.waiting[0] : null);
  e.next = null;
  if (w) e.waiting.splice(e.waiting.indexOf(w), 1);
  else for (const x of e.waiting) Object.assign(x, { state: 'held', note: 'Not sent: the answer was stopped.' });
  publishWaiting(e);
  if (w) begin(e, w.text, w.files, w.image);
}
function begin(e, text, refs, image) {
  const u = message(e.conv.id, 'user', text, 'done');
  u.files = refs;
  e.messages.push(u);
  emit(e.conv.id, 'message', u);
  if (!team.start(e, u.text)) runTurn(e, u.text, image);
  return u;
}
function sendNow(e, w) {
  if (e.conv.busy) { e.next = w.id; for (const m of e.messages) if (m.status === 'running') m.finish('stopped'); return; }
  e.next = w.id;
  waitingOut(e, 'now');
}

// A scripted turn: a few text deltas, optionally an approval or an image, then done.
function runTurn(entry, userText, image) {
  const c = entry.conv;
  const m = message(c.id, image || c.participants[0].provider, '', 'running');
  entry.messages.push(m);
  c.busy = true;
  emit(c.id, 'message', m);
  emit(c.id, 'conversation', c);
  const words = ['Hello', ' from', ' the', ' mock.'];
  let i = 0;
  const finish = (status) => {
    if (m.status !== 'running') return;
    m.status = status; m.finishedAt = now(); c.busy = false;
    if (status === 'stopped') m.note = 'Stopped.';
    emit(c.id, 'message', m);
    emit(c.id, 'conversation', c);
    waitingOut(entry, status);
  };
  m.finish = finish;
  const tick = () => {
    if (m.status !== 'running') return;
    if (i < words.length) {
      m.text += words[i];
      emit(c.id, 'text', { messageId: m.id, delta: words[i++] });
      return setTimeout(tick, 30);
    }
    if (/hang/.test(userText)) return;      // runs until it is stopped
    if (/approve/.test(userText) && !m.asked) {
      m.asked = true;
      const a = { id: id('a'), conversationId: c.id, messageId: m.id, provider: m.author, kind: 'command', title: 'npm install', detail: 'npm install left-pad', state: 'pending', createdAt: now() };
      entry.approvals.push(a);
      a.resume = () => tick();
      return emit(c.id, 'approval', a);
    }
    if (image) {
      const f = { id: id('f'), name: 'image.png', mime: 'image/png', size: 4 };
      files.set(f.id, { ref: f, bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
      m.files.push(f);
      emit(c.id, 'file', { messageId: m.id, file: f });
    }
    if (/slow/.test(userText)) return; // runs until stopped
    finish('done');
  };
  setTimeout(tick, 30);
  return m;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://runner');
  const p = url.pathname.split('/').filter(Boolean);
  const entry = { method: req.method, url: req.url, headers: req.headers, httpVersion: req.httpVersion };
  if (await git.handle(req, res, url, () => readJson(req))) return;
  if (await files_.handle(req, res, url, () => readJson(req), (e) => log({ ...e, httpVersion: req.httpVersion }))) return;
  const readRaw = () => new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); });
  if (await extra.handle(req, res, url, () => readJson(req), readRaw)) return;

  if (req.method === 'POST' && p[0] === 'conversations' && p[2] === 'files') {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const keep = [];
    req.on('data', (c) => { size += c.length; hash.update(c); if (size <= 1048576) keep.push(c); });
    req.on('end', () => {
      log({ ...entry, bodyBytes: size, sha256: hash.digest('hex') });
      if (!conversations.has(p[1])) return fail(res, 404, 'not_found', 'No such conversation.');
      const f = { id: id('f'), name: decodeURIComponent(req.headers['x-filename'] || 'file'), mime: req.headers['content-type'] || 'application/octet-stream', size };
      files.set(f.id, { ref: f, bytes: size <= 1048576 ? Buffer.concat(keep) : null });
      json(res, 200, f);
    });
    return;
  }
  const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : null;
  log({ ...entry, body });
  if (body === null && ['POST', 'PUT', 'PATCH'].includes(req.method)) return fail(res, 400, 'bad_json', 'Bad JSON.');

  const route = `${req.method} /${p.map((s, i) => (i % 2 === 1 ? ':' : s)).join('/')}`;
  switch (route) {
    case 'GET /roles': return json(res, 200, { roles: [...roles.values()] });
    case 'POST /roles': { const r = { id: id('r'), title: body.title, brief: body.brief, writes: !!body.writes, builtin: false }; roles.set(r.id, r); return json(res, 201, { role: r }); }
    case 'PATCH /roles/:': { const r = roles.get(p[1]); if (!r) return fail(res, 404, 'not_found', 'No such role.'); Object.assign(r, body); return json(res, 200, { role: r }); }
    case 'DELETE /roles/:': if (roles.get(p[1])?.builtin) return fail(res, 409, 'builtin', 'A built-in role stays.'); roles.delete(p[1]); res.writeHead(204); return res.end();
    case 'GET /teams': return json(res, 200, { teams: [...teams.values()] });
    case 'POST /teams': { const t = { id: id('t'), name: body.name, members: body.members || [] }; teams.set(t.id, t); return json(res, 201, { team: t }); }
    case 'PATCH /teams/:': { const t = teams.get(p[1]); if (!t) return fail(res, 404, 'not_found', 'No such team.'); Object.assign(t, body); return json(res, 200, { team: t }); }
    case 'DELETE /teams/:': teams.delete(p[1]); res.writeHead(204); return res.end();
    case 'GET /servers': return json(res, 200, { servers: [...servers.values()] });
    case 'POST /servers': {
      if (!/^[a-z0-9-]{1,32}$/.test(body.name || '')) return fail(res, 400, 'bad_name', 'Bad name.');
      const sv = { name: body.name, host: body.host, port: body.port || 22, user: body.user, jump: body.jump || null, note: body.note || '',
        publicKey: `ssh-ed25519 AAAAmock aiws-${category}-${body.name}`, fingerprint: null, state: 'new', detail: null };
      servers.set(sv.name, sv);
      return json(res, 201, sv);
    }
    case 'PATCH /servers/:': { const sv = servers.get(p[1]); if (!sv) return fail(res, 404, 'not_found', 'No such server.'); Object.assign(sv, body); return json(res, 200, sv); }
    case 'DELETE /servers/:': servers.delete(p[1]); res.writeHead(204); return res.end();
    case 'POST /servers/:/check': {
      const sv = servers.get(p[1]);
      if (!sv) return fail(res, 404, 'not_found', 'No such server.');
      if (body.fingerprint === 'SHA256:mockhostkey') Object.assign(sv, { fingerprint: body.fingerprint, state: 'ready', detail: null });
      else Object.assign(sv, { fingerprint: 'SHA256:mockhostkey', state: 'unconfirmed', detail: 'Confirm the host key.' });
      return json(res, 200, sv);
    }
    case 'GET /activity': {
      // Every conversation with something going on. A file .activity-slow in the mock's folder makes it hang.
      if (fs.existsSync((process.env.MOCK_FS_ROOT || '/nonexistent') + '/.activity-slow')) return setTimeout(() => json(res, 200, { conversations: [] }), 8000);
      const out = [];
      for (const { conv, messages, approvals } of conversations.values()) {
        const waiting = approvals.filter((a) => a.state === 'pending');
        if (!conv.busy && !waiting.length) continue;
        const running = messages.filter((m) => m.status === 'running');
        out.push({ id: conv.id, title: conv.title, state: waiting.length ? 'waiting' : 'working',
          providers: [...new Set((waiting.length ? waiting : running).map((x) => x.provider || x.author))], members: [...new Set(running.map((x) => x.member).filter(Boolean))], since: running[0]?.createdAt ?? now() });
      }
      return json(res, 200, { conversations: out });
    }
    // Signing the AIs in (section 3 of the contract): a scripted stand-in for the program's own login.
    // Without a file .signin-script in the mock's folder, the plain one the PHP tests use; with it, its script: link (a link, then a code
    // pasted back), device (a link and a device code, done by itself), question (the program asks a question),
    // fail (the code is refused), timeout (ends after its time). Each read moves a running one on a step.
    case 'POST /signin/:': {
      if (!['claude', 'chatgpt', 'gemini'].includes(p[1])) return fail(res, 404, 'not_found', 'No such AI.');
      for (const x of signins.values()) if (x.provider === p[1] && !['done', 'failed'].includes(x.state)) Object.assign(x, { state: 'failed', url: null, userCode: null, prompt: null, detail: 'Replaced by a new sign-in.' });
      let script = 'plain';
      try { script = fs.readFileSync((process.env.MOCK_FS_ROOT || '/nonexistent') + '/.signin-script', 'utf8').trim() || 'link'; } catch { /* the default */ }
      const si = script === 'plain'   // no script: at once a link, a device code and the question; a code ends it
        ? { id: id('s'), provider: p[1], state: 'open_link', url: 'https://login.example/device', userCode: 'WXYZ-1234', prompt: 'Paste the code here', detail: null, startedAt: Date.now(), script, reads: 0 }
        : { id: id('s'), provider: p[1], state: 'starting', url: null, userCode: null, prompt: null, detail: null, startedAt: Date.now(), script, reads: 0 };
      signins.set(si.id, si);
      return json(res, 201, { id: si.id, state: si.state });
    }
    case 'GET /signin/:': {
      const si = signins.get(p[1]);
      if (!si) return fail(res, 404, 'not_found', 'No such sign-in.');
      si.reads++;
      if (si.script === 'plain') { const { script, reads, workingUntil, ...view } = si; return json(res, 200, view); }
      const link = { url: 'https://auth.example.com/oauth/device?client=demo', userCode: null };
      if (si.state === 'starting' && si.reads >= 2) {
        if (si.script === 'device') Object.assign(si, link, { state: 'open_link', userCode: 'WXYZ-1234' });
        else Object.assign(si, link, { state: 'open_link' });
      } else if (si.state === 'open_link' && si.reads >= 4) {
        if (si.script === 'device') { if (si.reads >= 8) signedIn(si); }
        else if (si.script === 'timeout') { if (si.reads >= 6) Object.assign(si, { state: 'failed', url: null, userCode: null, prompt: null, detail: 'The sign-in ran out of time. Start it again.' }); }
        else Object.assign(si, { state: 'needs_code', prompt: si.script === 'question' ? 'Use this account for every project in this tab? (y/n)' : 'Paste the authorization code here:' });
      } else if (si.state === 'working' && si.reads >= si.workingUntil) {
        if (si.script === 'fail') Object.assign(si, { state: 'failed', url: null, userCode: null, prompt: null, detail: 'The code was not accepted. Start again for a new one.' });
        else signedIn(si);
      }
      const { script, reads, workingUntil, ...view } = si;
      return json(res, 200, view);
    }
    case 'POST /signin/:/input': {
      const si = signins.get(p[1]);
      if (!si) return fail(res, 404, 'not_found', 'No such sign-in.');
      if (si.script === 'plain') {
        Object.assign(si, { state: typeof body.text === 'string' && body.text ? 'done' : 'needs_code', prompt: null });
        const { script, reads, workingUntil, ...view } = si;
        return json(res, 200, view);
      }
      if (si.state !== 'needs_code') return fail(res, 409, 'not_asking', 'The program is not asking for anything now.');
      if (typeof body.text !== 'string' || !body.text.trim()) return fail(res, 400, 'bad_request', 'Type what the program asks for.');
      Object.assign(si, { state: 'working', prompt: null, workingUntil: si.reads + 2 });
      const { script, reads, workingUntil, ...view } = si;
      return json(res, 200, view);
    }
    case 'DELETE /signin/:': signins.delete(p[1]); res.writeHead(204); return res.end();
    case 'POST /signout/:': {
      const pr = providers.find((x) => x.id === p[1]);
      if (!pr) return fail(res, 404, 'not_found', 'No such AI.');
      Object.assign(pr, { signedIn: false, detail: 'Not signed in' });
      return json(res, 200, pr);
    }
    case 'GET /state': case 'POST /state/refresh':
      return json(res, 200, { category, providers, mcp });
    case 'PUT /mcp/:': {
      const m = mcp.find((x) => x.name === p[1]);
      if (m) m.enabled = !!body.enabled; else mcp.push({ name: p[1], enabled: true });
      return json(res, 200, { category, providers, mcp });
    }
    case 'DELETE /mcp/:': {
      const i = mcp.findIndex((x) => x.name === p[1]);
      if (i >= 0) mcp.splice(i, 1);
      res.writeHead(204); return res.end();
    }
    case 'GET /conversations': {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const archived = url.searchParams.get('archived') === '1';
      const list = [...conversations.values()].filter((e) => e.conv.archived === archived)
        .filter((e) => !q || e.conv.title.toLowerCase().includes(q) || e.messages.some((m) => m.text.toLowerCase().includes(q)))
        .map((e) => e.conv).reverse();
      return json(res, 200, { conversations: list });
    }
    case 'POST /conversations': {
      if (body.mode && !['solo', 'round', 'compare', 'lead', 'team'].includes(body.mode)) return fail(res, 400, 'bad_request', 'No such mode.');
      if (body.mode === 'compare' && (body.participants || []).length < 2) return fail(res, 400, 'too_few', 'Compare needs at least two AIs.');
      const need = body.bypass ? confirmFails(body.servers || [], body.confirm) : null;
      if (need) return json(res, 428, { error: { code: 'confirm', message: 'Bypass with servers needs a clear yes.' }, servers: need });
      delete body.confirm;
      return json(res, 201, newConversation(body));
    }
  }
  const strip = (m) => { const { finish, asked, ...rest } = m; return rest; };
  const e = p[0] === 'conversations' ? conversations.get(p[1]) : null;
  if (p[0] === 'conversations' && !e) return fail(res, 404, 'not_found', 'No such conversation.');
  switch (route) {
    case 'GET /conversations/:': {
      const approvals = e.approvals.map(({ resume, ...a }) => a);
      return json(res, 200, { conversation: e.conv, messages: e.messages.map(strip), approvals, cursor: seq, team: team.state(e), waiting: e.waiting });
    }
    case 'PATCH /conversations/:': {
      const after = body.bypass ?? e.conv.bypass;
      if (after && ((body.bypass === true && !e.conv.bypass) || body.servers !== undefined)) {
        const need = confirmFails(body.servers ?? e.conv.servers, body.confirm);
        if (need) return json(res, 428, { error: { code: 'confirm', message: 'Bypass with servers needs a clear yes.' }, servers: need });
      }
      delete body.confirm;
      Object.assign(e.conv, body, { updatedAt: now() });
      emit(e.conv.id, 'conversation', e.conv);
      return json(res, 200, e.conv);
    }
    case 'DELETE /conversations/:':
      if (e.conv.busy) return fail(res, 409, 'busy', 'Busy.');
      conversations.delete(p[1]); res.writeHead(204); return res.end();
    case 'POST /conversations/:/messages': {
      if (e.conv.busy && !body.when) return fail(res, 409, 'busy', 'Busy.');
      const refs = (body.files || []).map((fid) => files.get(fid)?.ref).filter(Boolean);
      if (!e.conv.busy) return json(res, 202, { message: begin(e, String(body.text || ''), refs, body.image || null) });
      const w = { id: crypto.randomUUID(), text: String(body.text || ''), files: refs, image: body.image || null, state: 'waiting',
        note: 'Claude reads this at the next break.', createdAt: now() };
      e.waiting.push(w);
      publishWaiting(e);
      json(res, 202, { waiting: w });
      if (body.when === 'now') sendNow(e, w);
      return;
    }
    case 'DELETE /conversations/:/waiting/:':
    case 'POST /conversations/:/waiting/:/send': {
      const w = e.waiting.find((x) => x.id === p[3]);
      if (!w) return fail(res, 404, 'not_found', 'That message no longer waits.');
      if (req.method === 'POST') { json(res, 202, {}); return sendNow(e, w); }
      e.waiting.splice(e.waiting.indexOf(w), 1);
      publishWaiting(e);
      return json(res, 200, { waiting: w });
    }
    case 'POST /conversations/:/stop':
      for (const m of e.messages) if (m.status === 'running') m.finish('stopped');
      return json(res, 202, {});
    case 'POST /conversations/:/resume': {
      const r = team.resume(e, body);
      return r.error ? fail(res, r.status, r.error, r.text) : json(res, 202, strip(r.message));
    }
    // One answer "m1" with one changed file; an undo needs its token and works once.
    case 'GET /conversations/:/changes':
    case 'GET /conversations/:/changes/:':
    case 'POST /conversations/:/changes/:/undo': {
      const file = { path: 'src/a b.txt', status: 'modified', member: null, additions: 1, deletions: 1, binary: false, restored: !!e.restored };
      if (p.length === 3) return json(res, 200, { reviews: [{ messageId: 'm1', branch: 'main', partial: false, remote: false, files: [file] }] });
      const path = req.method === 'GET' ? url.searchParams.get('path') : body.path;
      if (p[3] !== 'm1' || path !== file.path) return fail(res, 404, 'not_found', 'That file is not in this review.');
      if (req.method === 'GET') {
        return json(res, 200, { file, before: 'one\n', after: 'two\n', canUndo: !e.restored, reason: e.restored ? 'This change was already undone.' : null, token: e.restored ? null : 'tok' });
      }
      if (e.restored || body.token !== 'tok') return fail(res, 409, 'stale', 'This preview is out of date.');
      e.restored = true;
      return json(res, 200, { ok: true });
    }
    case 'GET /conversations/:/events': {
      const after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0) || 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      const send = (ev) => res.write(`id: ${ev.seq}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      for (const ev of events) if (ev.conv === p[1] && ev.seq > after) send(ev);
      res.write(': open\n\n');
      const sub = { conv: p[1], send };
      subscribers.add(sub);
      const ka = setInterval(() => res.write(': keepalive\n\n'), keepaliveMs);
      req.on('close', () => { clearInterval(ka); subscribers.delete(sub); });
      return;
    }
    case 'GET /files/:': {
      const f = files.get(p[1]);
      if (!f || !f.bytes) return fail(res, 404, 'not_found', 'No such file.');
      const inline = true; // always: the site must decide, not trust the runner
      res.writeHead(200, { 'Content-Type': f.ref.mime, 'Content-Length': f.bytes.length, 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.ref.name)}` });
      return res.end(f.bytes);
    }
    case 'POST /approvals/:': {
      for (const c of conversations.values()) {
        const a = c.approvals.find((x) => x.id === p[1]);
        if (!a) continue;
        if (a.state !== 'pending') return fail(res, 409, 'not_pending', 'Already answered.');
        a.state = body.allow ? 'allowed' : 'refused';
        const { resume, ...out } = a;
        emit(c.conv.id, 'approval', out);
        resume();
        return json(res, 200, out);
      }
      return fail(res, 404, 'not_found', 'No such approval.');
    }
    case 'GET /__log':
      return json(res, 200, { secret: 'runner-internal' });
    case 'POST /__emit/:':
      emit(p[1], body.event, body.data);
      return json(res, 200, { seq });
  }
  if (req.url.startsWith('/__emit/')) { emit(p[1], body.event, body.data); return json(res, 200, { seq }); }
  return fail(res, 404, 'not_found', 'No such route.');
});

try { fs.unlinkSync(socket); } catch {}
server.listen(socket, () => {
  fs.chmodSync(socket, 0o666);
  console.log('ready');
});
process.on('SIGTERM', () => process.exit(0));
