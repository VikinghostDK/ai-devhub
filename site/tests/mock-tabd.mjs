// A stand-in for the root helper aiws-tabd, for the site's tests: one JSON line in, one JSON line out.
// node mock-tabd.mjs <socket> <tabs.json> <requests.jsonl> <control.json>
// It keeps the registry file as the real helper does (ids made by the helper from the title, n unique),
// logs every request, and reads control.json on each request: {"busy": ["id", ...]} makes remove refuse,
// {"addDelayMs": n} makes an add take n ms.
import net from 'node:net';
import fs from 'node:fs';

const [socket, file, logFile, controlFile] = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (doc) => { fs.writeFileSync(file + '.new', JSON.stringify(doc)); fs.renameSync(file + '.new', file); };
const control = () => { try { return JSON.parse(fs.readFileSync(controlFile, 'utf8')); } catch { return {}; } };
const fail = (code, message) => ({ ok: false, code, message });

function slug(title, taken) {
  let base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
  if (!/^[a-z]/.test(base)) base = ('tab-' + base).replace(/-+$/, '');
  if (base.length < 2) base = 'tab';
  let id = base, i = 2;
  while (taken.has(id) || ['tabs', 'account', 'session', 'programs', 'activity'].includes(id)) id = `${base}-${i++}`;
  return id;
}

function handle(req) {
  const doc = read();
  const tabs = doc.tabs;
  const find = (id) => tabs.find((t) => t.id === id);
  switch (req.op) {
    case 'list': return { ok: true, tabs };
    case 'add': {
      if (tabs.length >= 12) return fail('limit', 'There can be at most 12 tabs.');
      const id = slug(String(req.title), new Set(tabs.map((t) => t.id)));
      let n = 1; while (tabs.some((t) => t.n === n)) n++;
      const tab = { id, title: req.title, icon: req.icon, n, order: Math.max(-1, ...tabs.map((t) => t.order)) + 1, created: Math.floor(Date.now() / 1000) };
      tabs.push(tab); write(doc);
      return { ok: true, tab };
    }
    case 'rename': {
      const t = find(req.id);
      if (!t) return fail('not_found', 'There is no such tab.');
      t.title = req.title; t.icon = req.icon; write(doc);
      return { ok: true, tab: t };
    }
    case 'order': {
      if (!Array.isArray(req.ids) || req.ids.length !== tabs.length || req.ids.some((id) => !find(id))) return fail('bad_order', 'The order must name every tab once.');
      req.ids.forEach((id, i) => { find(id).order = i; }); write(doc);
      return { ok: true, tabs };
    }
    case 'remove': {
      if (!find(req.id)) return fail('not_found', 'There is no such tab.');
      if ((control().busy || []).includes(req.id)) return fail('busy', 'Something is running in this tab. Stop it first.');
      doc.tabs = tabs.filter((t) => t.id !== req.id); write(doc);
      return { ok: true };
    }
  }
  return fail('bad_request', 'Unknown request.');
}

try { fs.unlinkSync(socket); } catch {}
net.createServer((c) => {
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    let req = null;
    try { req = JSON.parse(buf.slice(0, i)); } catch { req = null; }
    fs.appendFileSync(logFile, JSON.stringify(req) + '\n');
    // {"addDelayMs": n} in control.json: an add answers after n ms, as the real helper does while it sets a tab up.
    const answer = () => c.end(JSON.stringify(req && typeof req === 'object' ? handle(req) : fail('bad_request', 'Not JSON.')) + '\n');
    const delay = req && req.op === 'add' ? Number(control().addDelayMs) || 0 : 0;
    if (delay > 0) setTimeout(answer, delay); else answer();
  });
}).listen(socket, () => { fs.chmodSync(socket, 0o666); console.log('ready'); });
process.on('SIGTERM', () => process.exit(0));
