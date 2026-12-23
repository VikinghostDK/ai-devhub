// The /projects and /fs routes of the contract, for the mock runner, on a real folder (MOCK_FS_ROOT).
// It answers inline for every file type on purpose: the site and nginx must decide what shows inline.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const MIME = { '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown', '.js': 'text/javascript', '.html': 'text/html', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf', '.json': 'application/json', '.bin': 'application/octet-stream' };
const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

export function createFs(root) {
  for (const d of ['projects', 'conversations']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const trashDir = path.join(root, '.trash');
  fs.mkdirSync(trashDir, { recursive: true });
  const trash = [];
  const pieces = new Map();
  const memory = new Map(); // project name -> {revision, entries}

  class Refused extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }
  function resolve(rel, { top = true } = {}) {
    if (typeof rel !== 'string' || rel.includes('\0') || rel.startsWith('/') || rel.includes('\\')) throw new Refused(400, 'bad_path', 'bad path');
    if (rel === '') { if (top) return root; throw new Refused(400, 'bad_path', 'bad path'); }
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Refused(400, 'bad_path', 'bad path');
    if (!['projects', 'conversations'].includes(parts[0])) throw new Refused(403, 'outside', 'outside');
    const abs = path.join(root, ...parts);
    let real = abs;
    try { real = fs.realpathSync(abs); } catch { /* new file */ }
    if (!real.startsWith(path.join(root, 'projects')) && !real.startsWith(path.join(root, 'conversations'))) throw new Refused(403, 'outside', 'outside');
    return abs;
  }
  const relOf = (abs) => path.relative(root, abs).split(path.sep).join('/');
  function entry(abs) {
    const st = fs.lstatSync(abs);
    const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file';
    return { name: path.basename(abs), path: relOf(abs), label: null, kind, size: kind === 'file' ? st.size : 0,
      modifiedAt: Math.floor(st.mtimeMs / 1000), mime: kind === 'file' ? mimeOf(abs).split(';')[0] : null };
  }
  const version = (abs) => { const st = fs.statSync(abs); return `${st.mtimeMs}-${st.size}`; };
  function freeName(dir, name) {
    let n = name, i = 2;
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    while (fs.existsSync(path.join(dir, n))) n = `${base} (${i++})${ext}`;
    return n;
  }
  const json = (res, status, body) => { const s = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) }); res.end(s); };

  // A page preview's file, the short version of runner/src/preview.ts. It answers with headers a runner has no
  // business setting, on purpose: nginx must drop them.
  function preview(req, res, rootRel, rel) {
    const no = () => { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found.\n'); };
    const shown = (p) => p && !p.startsWith('.') && !/^secrets?$|\.(pem|key|env)$/.test(p);
    let dir, abs;
    try {
      dir = resolve(rootRel, { top: false });
      const folder = rel === '' || rel.endsWith('/');
      const parts = rel.split('/').filter(Boolean);
      abs = path.join(dir, ...parts);
      if (!parts.every(shown) || fs.realpathSync(dir) !== dir) return no();
      if (fs.statSync(abs).isDirectory()) {
        if (!fs.existsSync(path.join(abs, 'index.html'))) return no();
        if (!folder) { res.writeHead(302, { Location: `./${encodeURIComponent(parts.at(-1))}/` }); return res.end(); }
        abs = path.join(abs, 'index.html');
      } else if (folder) return no();
      const real = fs.realpathSync(abs);
      if (!real.startsWith(dir + path.sep) || !path.relative(dir, real).split(path.sep).every(shown)) return no();
    } catch { return no(); }
    const data = fs.readFileSync(abs);
    const head = { 'Content-Type': mimeOf(abs), 'Accept-Ranges': 'bytes', 'Set-Cookie': 'runner=1; Path=/', 'Content-Security-Policy': "default-src *",
      'Access-Control-Allow-Origin': 'https://runner.example', 'Cache-Control': 'public', 'X-Accel-Redirect': '/robots.txt', Refresh: '0;url=/chat', 'Clear-Site-Data': '"*"' };
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (m && +m[1] >= data.length) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${data.length}` }); return res.end(); }
    const [a, b] = m ? [+m[1], m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1] : [0, data.length - 1];
    if (m) head['Content-Range'] = `bytes ${a}-${b}/${data.length}`;
    res.writeHead(m ? 206 : 200, { ...head, 'Content-Length': b - a + 1 });
    res.end(req.method === 'HEAD' ? undefined : data.subarray(a, b + 1));
  }

  // Returns true when it handled the request. readBody() gives parsed JSON for non-upload routes.
  async function handle(req, res, url, readBody, log) {
    const p = url.pathname;
    if (!(p === '/projects' || p.startsWith('/projects/') || p === '/fs' || p.startsWith('/fs/'))) return false;
    const q = (k) => url.searchParams.get(k) ?? '';
    try {
      if (p === '/fs/preview' && ['GET', 'HEAD'].includes(req.method)) {
        log({ method: req.method, url: req.url, headers: req.headers });
        preview(req, res, q('root'), q('path'));
        return true;
      }
      if (p === '/fs/preview' && req.method === 'POST') {
        const dir = resolve((await readBody()).path, { top: false });
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw new Refused(404, 'not_found', 'Not found.');
        json(res, 200, { path: relOf(dir) });
        return true;
      }
      // Chunked uploads: start, pieces that must continue exactly at the current offset, finish, give up.
      if (p === '/fs/upload/start' && req.method === 'POST') {
        const b = await readBody();
        const dir = resolve(b.path, { top: false });
        if (!b.name || /[\/\0]/.test(b.name) || !(b.size >= 0)) throw new Refused(400, 'bad_name', 'bad name');
        const id = crypto.randomBytes(12).toString('hex');
        pieces.set(id, { dir, name: b.name, size: b.size, tmp: path.join(trashDir, 'up-' + id), offset: 0 });
        fs.writeFileSync(pieces.get(id).tmp, '');
        log({ method: req.method, url: req.url, headers: req.headers, body: b });
        json(res, 200, { id }); return true;
      }
      const pm = /^\/fs\/upload\/([A-Za-z0-9_-]+)(\/finish)?$/.exec(p);
      if (pm) {
        const u = pieces.get(pm[1]);
        if (!u) throw new Refused(404, 'not_found', 'No such upload.');
        if (req.method === 'PUT' && !pm[2]) {
          const offset = Number(q('offset'));
          if (offset !== u.offset) { req.resume(); json(res, 409, { error: { code: 'offset', message: 'Continue at ' + u.offset }, offset: u.offset }); return true; }
          let n = 0;
          const out = fs.createWriteStream(u.tmp, { flags: 'a' });
          req.on('data', (c) => (n += c.length));
          req.pipe(out);
          await new Promise((ok, bad) => { out.on('finish', ok); out.on('error', bad); });
          u.offset += n;
          log({ method: req.method, url: req.url, headers: req.headers, bodyBytes: n });
          json(res, 200, { offset: u.offset }); return true;
        }
        if (req.method === 'POST' && pm[2]) {
          if (u.offset !== u.size) throw new Refused(409, 'incomplete', 'Not all pieces arrived.');
          const target = path.join(u.dir, freeName(u.dir, u.name));
          fs.renameSync(u.tmp, target);
          pieces.delete(pm[1]);
          log({ method: req.method, url: req.url, headers: req.headers, sha256: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') });
          json(res, 200, entry(target)); return true;
        }
        if (req.method === 'DELETE' && !pm[2]) { fs.rmSync(u.tmp, { force: true }); pieces.delete(pm[1]); res.writeHead(204); res.end(); return true; }
      }
      if (req.method === 'POST' && p === '/fs/upload') {
        const dir = resolve(q('path'), { top: false });
        const name = decodeURIComponent(String(req.headers['x-filename'] || ''));
        const parts = name.split('/');
        if (!name || parts.some((x) => x === '' || x === '.' || x === '..')) throw new Refused(400, 'bad_name', 'bad name');
        const folder = path.join(dir, ...parts.slice(0, -1));
        fs.mkdirSync(folder, { recursive: true });
        const target = path.join(folder, freeName(folder, parts.at(-1)));
        const hash = crypto.createHash('sha256');
        let size = 0;
        const out = fs.createWriteStream(target);
        req.on('data', (c) => { size += c.length; hash.update(c); });
        req.pipe(out);
        await new Promise((ok, bad) => { out.on('finish', ok); out.on('error', bad); req.on('error', bad); });
        log({ method: req.method, url: req.url, headers: req.headers, bodyBytes: size, sha256: hash.digest('hex') });
        json(res, 200, entry(target));
        return true;
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody() : null;
      log({ method: req.method, url: req.url, headers: req.headers, body });
      const key = `${req.method} ${p}`;
      const mm = /^\/projects\/([^/]+)\/memory$/.exec(p);
      if (mm) {
        const name = decodeURIComponent(mm[1]);
        if (!fs.existsSync(resolve('projects/' + name, { top: false }))) throw new Refused(404, 'not_found', 'No such project.');
        if (!memory.has(name)) memory.set(name, { revision: crypto.randomUUID(), entries: [] });
        if (req.method === 'PUT') {
          if (body.revision !== memory.get(name).revision) throw new Refused(409, 'stale_memory', 'The project memory changed.');
          memory.set(name, { revision: crypto.randomUUID(), entries: body.entries });
        }
        json(res, 200, memory.get(name)); return true;
      }
      if (p.startsWith('/projects/')) {
        const name = decodeURIComponent(p.slice(10));
        const abs = resolve('projects/' + name, { top: false });
        if (req.method === 'PATCH') { fs.renameSync(abs, path.join(root, 'projects', body.name)); json(res, 200, { name: body.name, updatedAt: 0, conversations: 0 }); return true; }
        if (req.method === 'DELETE') { fs.rmSync(abs, { recursive: true }); res.writeHead(204); res.end(); return true; }
      }
      switch (key) {
        case 'GET /projects':
          json(res, 200, { projects: fs.readdirSync(path.join(root, 'projects')).map((n) => ({ name: n, updatedAt: 0, conversations: 0 })) }); return true;
        case 'POST /projects': {
          if (!/^[A-Za-z0-9 _.-]{1,64}$/.test(body.name || '') || body.name.startsWith('.')) throw new Refused(400, 'bad_name', 'bad name');
          fs.mkdirSync(path.join(root, 'projects', body.name), { recursive: true });
          json(res, 201, { name: body.name, updatedAt: 0, conversations: 0 }); return true;
        }
        case 'GET /fs': {
          const abs = resolve(q('path'));
          const names = abs === root ? ['projects', 'conversations'] : fs.readdirSync(abs);
          json(res, 200, { path: q('path'), entries: names.map((n) => entry(path.join(abs, n))) }); return true;
        }
        case 'GET /fs/file': {
          const abs = resolve(q('path'), { top: false });
          const st = fs.statSync(abs);
          const headers = { 'Content-Type': mimeOf(abs), 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `${q('download') === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}` };
          const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
          if (m) {
            const start = Number(m[1]), end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
            res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
            fs.createReadStream(abs, { start, end }).pipe(res);
          } else {
            res.writeHead(200, { ...headers, 'Content-Length': st.size });
            fs.createReadStream(abs).pipe(res);
          }
          return true;
        }
        case 'GET /fs/text': {
          const abs = resolve(q('path'), { top: false });
          json(res, 200, { text: fs.readFileSync(abs, 'utf8'), version: version(abs), truncated: false }); return true;
        }
        case 'PUT /fs/text': {
          const abs = resolve(q('path'), { top: false });
          if (fs.existsSync(abs) && version(abs) !== body.version) throw new Refused(409, 'changed', 'The file changed since it was read.');
          fs.writeFileSync(abs, String(body.text));
          json(res, 200, { version: version(abs) }); return true;
        }
        case 'POST /fs/folder': {
          const abs = resolve(body.path, { top: false });
          fs.mkdirSync(abs, { recursive: true });
          json(res, 200, entry(abs)); return true;
        }
        case 'POST /fs/move': {
          if (body.name !== undefined) {
            const abs = resolve(body.path, { top: false });
            if (!body.name || /[\/\0]/.test(body.name) || body.name === '..' || body.name === '.') throw new Refused(400, 'bad_name', 'bad name');
            const to = path.join(path.dirname(abs), body.name);
            fs.renameSync(abs, to);
            json(res, 200, entry(to)); return true;
          }
          const dir = resolve(body.to, { top: false });
          const out = body.paths.map((x) => { const a = resolve(x, { top: false }); const t = path.join(dir, freeName(dir, path.basename(a))); fs.renameSync(a, t); return entry(t); });
          json(res, 200, { entries: out }); return true;
        }
        case 'POST /fs/copy': {
          const dir = resolve(body.to, { top: false });
          const out = body.paths.map((x) => { const a = resolve(x, { top: false }); const t = path.join(dir, freeName(dir, path.basename(a))); fs.cpSync(a, t, { recursive: true }); return entry(t); });
          json(res, 200, { entries: out }); return true;
        }
        case 'POST /fs/trash': {
          for (const x of body.paths) {
            const a = resolve(x, { top: false });
            const e = entry(a);
            const id = crypto.randomBytes(6).toString('hex');
            fs.renameSync(a, path.join(trashDir, id));
            trash.push({ id, name: e.name, from: e.path, kind: e.kind, size: e.size, deletedAt: Math.floor(Date.now() / 1000) });
          }
          json(res, 200, {}); return true;
        }
        case 'GET /fs/trash': json(res, 200, { entries: trash }); return true;
        case 'POST /fs/restore': {
          for (const id of body.ids) {
            const i = trash.findIndex((t) => t.id === id);
            if (i < 0) continue;
            const t = trash.splice(i, 1)[0];
            fs.renameSync(path.join(trashDir, id), path.join(root, t.from));
          }
          json(res, 200, {}); return true;
        }
        case 'DELETE /fs/trash':
          for (const t of trash.splice(0)) fs.rmSync(path.join(trashDir, t.id), { recursive: true, force: true });
          res.writeHead(204); res.end(); return true;
        case 'GET /fs/zip': {
          const abs = resolve(q('path'), { top: false });
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${path.basename(abs)}.zip"` });
          spawn('zip', ['-r', '-q', '-', '.'], { cwd: abs }).stdout.pipe(res);
          return true;
        }
        case 'GET /fs/search': {
          const base = resolve(q('path'));
          const needle = q('q').toLowerCase();
          const found = [];
          const walk = (d) => { for (const n of fs.readdirSync(d)) { const a = path.join(d, n); if (n.toLowerCase().includes(needle)) found.push(entry(a)); if (fs.lstatSync(a).isDirectory()) walk(a); } };
          walk(base === root ? path.join(root, 'projects') : base);
          json(res, 200, { entries: found, truncated: false }); return true;
        }
      }
      json(res, 404, { error: { code: 'not_found', message: key } });
      return true;
    } catch (e) {
      const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
      json(res, status, { error: { code: typeof e.code === 'string' ? e.code : 'error', message: e.message } });
      return true;
    }
  }
  return { handle };
}
