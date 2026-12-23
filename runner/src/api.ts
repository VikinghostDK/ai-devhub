// HTTP on the category's socket: JSON routes from contract.ts and the SSE stream.
import { randomUUID } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, mkdirSync, readFileSync, readSync, unlinkSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ApiError, MAX_FILE_BYTES, isRaster } from './engine.ts';
import { MAX_FS_UPLOAD, serveType } from './files.ts';
import { openPreview, previewFolder, previewType } from './preview.ts';
import type { Engine } from './engine.ts';
import type { OpenedFile } from './files.ts';
import type { StoredEvent } from './store.ts';

export interface ApiOptions {
  tmpDir: string;               // uploads land here first, then move into the conversation's folder
  keepaliveMs?: number;         // ": keepalive" on idle streams (15,000)
  maxStreamBuffer?: number;     // a reader this many bytes behind (1 MiB) ...
  streamStallMs?: number;       // ... that does not catch up within this long (20 s) is cut off
  maxStreamHard?: number;       // and one this far behind is cut off at once (64 MiB)
  maxJson?: number;             // JSON bodies (1 MiB)
  about?: { version: string | null; schema: number; started: number }; // GET /about
  streamMaxMs?: number;         // every stream ends after this long (60 s); the browser comes back with its cursor and is checked again
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (res.headersSent) { res.destroy(); return; }
  if (body === undefined) { res.writeHead(status, { 'cache-control': 'no-store' }); res.end(); return; }
  const text = JSON.stringify(body);
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// Answers while the body is still arriving. Closing at once would reset the connection, and the other side
// would lose the answer: so the answer goes out first, and what still comes is thrown away for a moment.
const DRAIN_MS = 3000;
function sendThenDrain(res: ServerResponse, status: number, body: unknown): void {
  const req = res.req;
  const text = JSON.stringify(body);
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(text) });
  res.write(text);
  const finish = () => { clearTimeout(timer); if (!res.writableEnded) res.end(); };
  const timer = setTimeout(finish, DRAIN_MS);
  timer.unref();
  req.once('end', finish);
  req.once('close', finish);
  req.resume();
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ApiError) {
    // A refused body may still be on its way: this connection cannot be reused.
    const body = { error: { code: err.code, message: err.message }, ...(err as any).extra };
    if (err.status === 413 && !res.headersSent) {
      res.setHeader('connection', 'close');
      if (!res.req.complete) { sendThenDrain(res, err.status, body); return; }
    }
    send(res, err.status, body);
    return;
  }
  console.error('request failed:', err);
  send(res, 500, { error: { code: 'internal', message: 'Something went wrong in the runner.' } });
}

function readJson(req: IncomingMessage, limit: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) { reject(new ApiError(413, 'too_large', 'The request body is too large.')); req.resume(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; reject(new ApiError(413, 'too_large', 'The request body is too large.')); return; }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (over) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch { reject(new ApiError(400, 'bad_json', 'The body is not valid JSON.')); }
    });
  });
}

function receiveFile(req: IncomingMessage, path: string, limit: number): Promise<number> {
  const tooLarge = () => new ApiError(413, 'too_large', `Files can be at most ${limit >= 1 << 30 ? `${limit / (1 << 30)} GB` : `${limit / (1 << 20)} MB`}.`);
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) { reject(tooLarge()); req.resume(); return; }
    const out = createWriteStream(path, { mode: 0o600 });
    let size = 0;
    let failed = false;
    const abort = (err: Error) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      try { unlinkSync(path); } catch { /* not created */ }
      reject(err);
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { abort(tooLarge()); req.resume(); }
    });
    req.on('aborted', () => abort(new ApiError(400, 'aborted', 'The upload was cut off.')));
    req.on('error', (e) => abort(e));
    out.on('error', (e) => abort(e));
    out.on('finish', () => { if (!failed) resolve(size); });
    req.pipe(out);
  });
}

function intParam(v: string | string[] | null | undefined): number {
  const s = Array.isArray(v) ? v[0] : v;
  if (s == null || !/^\d{1,15}$/.test(s)) return 0;
  return Number(s);
}

// One range: "bytes=a-b", "bytes=a-" or "bytes=-n". null: serve it all; 'bad': 416.
export function parseRange(h: string | undefined, size: number): { start: number; end: number } | null | 'bad' {
  if (!h) return null;
  const m = h.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return 'bad';
  let start: number;
  let end: number;
  if (!m[1]) { const n = Number(m[2]); if (!n) return 'bad'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (start > end || start >= size) return 'bad';
  return { start, end };
}

function headFd(fd: number): Buffer {
  const b = Buffer.alloc(16);
  return b.subarray(0, readSync(fd, b, 0, 16, 0));
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Types a browser could run as a page or script are never served as themselves.
function downloadType(mime: string): string {
  if (isRaster(mime)) return mime;
  if (/html|xml|javascript|ecmascript|svg/.test(mime)) return 'application/octet-stream';
  return mime;
}

export function createApi(engine: Engine, o: ApiOptions) {
  const keepaliveMs = o.keepaliveMs ?? 15_000;
  const maxStreamBuffer = o.maxStreamBuffer ?? 1024 * 1024;
  const streamStallMs = o.streamStallMs ?? 20_000;
  const maxStreamHard = Math.max(o.maxStreamHard ?? 64 * 1024 * 1024, maxStreamBuffer);
  const maxJson = o.maxJson ?? 1024 * 1024;
  const streamMaxMs = o.streamMaxMs ?? 60_000;
  mkdirSync(o.tmpDir, { recursive: true, mode: 0o700 });

  function stream(req: IncomingMessage, res: ServerResponse, convId: string, url: URL): void {
    const after = Math.max(intParam(url.searchParams.get('after')), intParam(req.headers['last-event-id']));
    let closed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stall: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    const close = (destroy: boolean) => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(stall);
      unsubscribe();
      if (destroy) res.destroy(); else res.end();
    };
    // A reader that stops reading is cut off; it reconnects with Last-Event-ID and loses nothing.
    // A large backlog or one large event alone does not count: only staying behind does.
    const write = (chunk: string) => {
      if (closed) return;
      res.write(chunk);
      const behind = res.writableLength;
      if (behind > maxStreamHard) close(true);
      else if (behind > maxStreamBuffer && !stall) stall = setTimeout(() => close(true), streamStallMs);
    };
    res.on('drain', () => { clearTimeout(stall); stall = undefined; });
    const onEvent = (ev: StoredEvent | null) => {
      if (ev === null) { close(false); return; }
      write(`id: ${ev.seq}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
    };
    const sub = engine.subscribe(convId, after, onEvent); // throws 404 before any header is sent
    unsubscribe = sub.unsubscribe;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', connection: 'keep-alive',
    });
    write('retry: 3000\n\n');
    for (const ev of sub.backlog) onEvent(ev);
    timer = setInterval(() => write(': keepalive\n\n'), keepaliveMs);
    // A permission withdrawn elsewhere must not keep an open stream alive.
    const lifetime = setTimeout(() => close(false), streamMaxMs);
    res.on('close', () => clearTimeout(lifetime));
    req.on('close', () => close(true));
    res.on('close', () => close(true));
    res.on('error', () => close(true));
  }

  async function upload(req: IncomingMessage, res: ServerResponse, convId: string): Promise<void> {
    engine.getConversation(convId);
    const raw = req.headers['x-filename'];
    if (typeof raw !== 'string' || !raw) throw new ApiError(400, 'bad_name', 'X-Filename is missing.');
    let name: string;
    try { name = decodeURIComponent(raw); } catch { throw new ApiError(400, 'bad_name', 'X-Filename is not URI-encoded.'); }
    const tmp = join(o.tmpDir, `upload-${randomUUID()}`);
    try {
      await receiveFile(req, tmp, MAX_FILE_BYTES);
    } catch (err) {
      if (err instanceof ApiError && err.status === 413) res.setHeader('connection', 'close');
      throw err;
    }
    const ref = engine.addUpload(convId, name, (req.headers['content-type'] as string) ?? null, tmp);
    send(res, 200, ref);
  }

  function download(res: ServerResponse, id: string): void {
    const { file, opened } = engine.fileForDownload(id);
    const inline = isRaster(file.mime);
    res.writeHead(200, {
      'content-type': downloadType(file.mime),
      'content-length': opened.size,
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', file.name),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=3600',
    });
    const s = createReadStream('', { fd: opened.fd, autoClose: true });
    s.on('error', () => res.destroy());
    s.pipe(res);
  }

  // ---- the file manager -------------------------------------------------------------------------
  const files = engine.files;

  // Sends an opened file, or the one part of it that Range asks for, and closes it.
  function sendOpened(req: IncomingMessage, res: ServerResponse, f: OpenedFile, headers: Record<string, string | number>): void {
    let handedOver = false;
    try {
      const range = parseRange(req.headers.range, f.size);
      if (range === 'bad') {
        res.writeHead(416, { 'content-range': `bytes */${f.size}` });
        res.end();
        return;
      }
      if (range) {
        headers['content-range'] = `bytes ${range.start}-${range.end}/${f.size}`;
        headers['content-length'] = range.end - range.start + 1;
        res.writeHead(206, headers);
      } else {
        headers['content-length'] = f.size;
        res.writeHead(200, headers);
      }
      if (req.method === 'HEAD' || f.size === 0) { res.end(); return; }
      const s = createReadStream('', { fd: f.fd, autoClose: true, start: range ? range.start : 0, end: range ? range.end : Math.max(0, f.size - 1) });
      handedOver = true;
      s.on('error', () => res.destroy());
      res.on('close', () => s.destroy());
      s.pipe(res);
    } finally {
      if (!handedOver) closeSync(f.fd);
    }
  }

  function fsFile(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const f = files.openFile(files.parse(url.searchParams.get('path')), true);
    let head: Buffer;
    try { head = headFd(f.fd); } catch (err) { closeSync(f.fd); throw err; }
    const t = serveType(f.name, head);
    const inline = t.inline && url.searchParams.get('download') !== '1';
    const headers: Record<string, string | number> = {
      'content-type': inline ? t.type : (t.type.startsWith('text/plain') ? t.type : 'application/octet-stream'),
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', f.name),
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache',
      'last-modified': new Date(f.mtime).toUTCString(),
    };
    // Everything runs sandboxed; a PDF needs the browser's own viewer, which a sandbox blocks.
    if (t.sandbox || !inline) headers['content-security-policy'] = "default-src 'none'; sandbox";
    else headers['content-security-policy'] = "default-src 'none'; object-src 'self'; frame-ancestors 'self'";
    sendOpened(req, res, f, headers);
  }

  // A page preview's file. The answers' safety headers are nginx's; this gives the bytes, or a plain 404.
  function fsPreview(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const path = url.searchParams.get('path') ?? '';
    let f: ReturnType<typeof openPreview>;
    try {
      f = openPreview(files, url.searchParams.get('root'), path);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : 'Not found.\n');
      return;
    }
    if (f === 'slash') { // relative, so it stays right whatever address the site gives the folder
      const last = path.slice(path.lastIndexOf('/') + 1);
      res.writeHead(302, { location: `./${encodeURIComponent(last)}/`, 'content-length': 0, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendOpened(req, res, f, {
      'content-type': previewType(f.name), 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
  }

  async function fsUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const folder = url.searchParams.get('path') ?? '';
    files.checkWritable(folder); // before reading 2 GB; checked again when the file lands
    const raw = req.headers['x-filename'];
    if (typeof raw !== 'string' || !raw) throw new ApiError(400, 'bad_name', 'X-Filename is missing.');
    let name: string;
    try { name = decodeURIComponent(raw); } catch { throw new ApiError(400, 'bad_name', 'X-Filename is not URI-encoded.'); }
    const tmp = join(o.tmpDir, `fs-${randomUUID()}`);
    try {
      try {
        await receiveFile(req, tmp, MAX_FS_UPLOAD);
      } catch (err) {
        if (err instanceof ApiError && err.status === 413) res.setHeader('connection', 'close');
        throw err;
      }
      send(res, 200, files.placeUpload(folder, name, tmp));
    } finally {
      try { unlinkSync(tmp); } catch { /* never made, or linked and removed */ }
    }
  }

  async function fsZip(res: ServerResponse, url: URL): Promise<void> {
    const z = await files.zip(url.searchParams.get('path'));
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': contentDisposition('attachment', `${z.name}.zip`),
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    z.child.stdout!.pipe(res);
    res.on('close', () => { if (z.child.exitCode === null) z.child.kill(); });
    z.child.on('close', (code) => {
      z.done();
      if (code !== 0) res.destroy(); // a cut-off download, never a zip that looks whole
    });
  }

  async function fsRoute(req: IncomingMessage, res: ServerResponse, seg: string[], url: URL, m: string, body: () => Promise<any>): Promise<void> {
    const sub = seg[1] ?? '';
    const q = (k: string) => url.searchParams.get(k);
    if (seg.length === 1 && m === 'GET') return send(res, 200, files.list(q('path') ?? ''));
    if (sub === 'upload' && seg.length >= 3) {
      const up = engine.uploads;
      if (seg.length === 3 && seg[2] === 'start' && m === 'POST') return send(res, 200, up.start(await body()));
      if (seg.length === 3 && m === 'PUT') return send(res, 200, await up.piece(seg[2], q('offset'), req));
      if (seg.length === 3 && m === 'DELETE') { up.cancel(seg[2]); return send(res, 204); }
      if (seg.length === 4 && seg[3] === 'finish' && m === 'POST') return send(res, 200, up.finish(seg[2]));
    }
    if (seg.length !== 2) throw new ApiError(404, 'not_found', 'No such route.');
    if (sub === 'file' && (m === 'GET' || m === 'HEAD')) return fsFile(req, res, url);
    if (sub === 'preview' && (m === 'GET' || m === 'HEAD')) return fsPreview(req, res, url);
    if (sub === 'preview' && m === 'POST') return send(res, 200, { path: previewFolder(files, (await body())?.path) });
    if (sub === 'text' && m === 'GET') return send(res, 200, files.readText(q('path')));
    if (sub === 'text' && m === 'PUT') return send(res, 200, files.writeText(q('path'), await body()));
    if (sub === 'upload' && m === 'POST') return fsUpload(req, res, url);
    if (sub === 'folder' && m === 'POST') return send(res, 200, files.makeFolder(await body()));
    if (sub === 'move' && m === 'POST') return send(res, 200, files.move(await body()));
    if (sub === 'copy' && m === 'POST') return send(res, 200, await files.copy(await body()));
    if (sub === 'trash' && m === 'POST') return send(res, 200, files.trash(await body()));
    if (sub === 'trash' && m === 'GET') return send(res, 200, files.listTrash());
    if (sub === 'trash' && m === 'DELETE') { files.emptyTrash(); return send(res, 204); }
    if (sub === 'restore' && m === 'POST') return send(res, 200, files.restore(await body()));
    if (sub === 'zip' && m === 'GET') return fsZip(res, url);
    if (sub === 'search' && m === 'GET') return send(res, 200, await files.search(q('q'), q('path') ?? ''));
    throw new ApiError(404, 'not_found', 'No such route.');
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://runner');
    let path = url.pathname;
    // nginx may pass the stream on with its public prefix: /live/<category>/conversations/<id>/events
    const live = path.match(/^\/live\/[^/]+(\/conversations\/[^/]+\/events)$/);
    if (live) path = live[1];
    let seg: string[];
    try { seg = path.split('/').filter(Boolean).map(decodeURIComponent); } catch { throw new ApiError(400, 'bad_path', 'Bad path.'); }
    const m = req.method ?? 'GET';
    const body = () => readJson(req, maxJson);

    if (seg[0] === 'state' && seg.length === 1 && m === 'GET') return send(res, 200, await engine.state());
    if (seg[0] === 'activity' && seg.length === 1 && m === 'GET') return send(res, 200, engine.activity());
    if (seg[0] === 'about' && seg.length === 1 && m === 'GET' && o.about) return send(res, 200, o.about);
    if (seg[0] === 'state' && seg[1] === 'refresh' && seg.length === 2 && m === 'POST') return send(res, 200, await engine.state(true));
    if (seg[0] === 'mcp' && seg.length === 2) {
      if (seg[1] === 'registry' && m === 'GET') return send(res, 200, await engine.mcp.search(url.searchParams.get('q')));
      if (seg[1] === 'import' && m === 'POST') return send(res, 200, await engine.mcp.import(await body()));
      if (m === 'PUT') return send(res, 200, await engine.mcp.put(seg[1], await body()));
      if (m === 'DELETE') { await engine.mcp.remove(seg[1]); return send(res, 204); }
    }
    if (seg[0] === 'mcp' && seg.length === 1 && m === 'GET') return send(res, 200, await engine.mcp.list());
    // Team mode: roles and saved teams.
    if (seg[0] === 'roles') {
      if (seg.length === 1 && m === 'GET') return send(res, 200, { roles: engine.roles.list() });
      if (seg.length === 1 && m === 'POST') return send(res, 201, { role: engine.roles.add(await body()) });
      if (seg.length === 2 && m === 'PATCH') return send(res, 200, { role: engine.roles.patch(seg[1], await body()) });
      if (seg.length === 2 && m === 'DELETE') { engine.roles.remove(seg[1]); return send(res, 204); }
    }
    if (seg[0] === 'teams') {
      if (seg.length === 1 && m === 'GET') return send(res, 200, { teams: engine.teams.list() });
      if (seg.length === 1 && m === 'POST') return send(res, 201, { team: engine.teams.add(await body()) });
      if (seg.length === 2 && m === 'PATCH') return send(res, 200, { team: engine.teams.patch(seg[1], await body()) });
      if (seg.length === 2 && m === 'DELETE') { engine.teams.remove(seg[1]); return send(res, 204); }
    }
    if (seg[0] === 'skills') {
      const sk = engine.skills;
      if (seg.length === 1 && m === 'GET') return send(res, 200, sk.list());
      if (seg.length === 2 && seg[1] === 'import' && m === 'POST') {
        const listOf = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : typeof v === 'string' && v ? v.split(',') : []);
        // The content type alone decides what this is; the body never does. A zip's `replace` comes from
        // the query only, so a picked file cannot choose what it replaces.
        const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (type === 'application/json') {
          const b = await body();
          return send(res, 200, await sk.importGithub(b?.url, listOf(b?.replace)));
        }
        if (type !== 'application/zip') throw new ApiError(415, 'bad_type', 'Send a zip as application/zip, or {url} as application/json.');
        const tmp = join(o.tmpDir, `skill-${randomUUID()}`);
        try {
          await receiveFile(req, tmp, 50 * 1024 * 1024);
          const buf = readFileSync(tmp);
          if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) throw new ApiError(400, 'bad_archive', 'That is not a zip archive.');
          return send(res, 200, sk.importZip(buf, listOf(url.searchParams.get('replace'))));
        } finally { try { unlinkSync(tmp); } catch { /* none */ } }
      }
      if (seg.length === 2 && m === 'GET') return send(res, 200, sk.get(seg[1]));
      if (seg.length === 3 && seg[2] === 'file' && m === 'GET') return send(res, 200, sk.file(seg[1], url.searchParams.get('path')));
      if (seg.length === 2 && m === 'PUT') return send(res, 200, sk.put(seg[1], await body()));
      if (seg.length === 2 && m === 'DELETE') { sk.remove(seg[1]); return send(res, 204); }
    }
    if (seg[0] === 'mcp' && seg.length === 3 && m === 'POST') {
      if (seg[1] === 'login' && seg[2] === 'finish') return send(res, 200, await engine.mcp.finishLogin(await body()));
      if (seg[2] === 'check') return send(res, 200, await engine.mcp.check(seg[1]));
      if (seg[2] === 'login') return send(res, 200, await engine.mcp.login(seg[1], await body()));
    }
    if (seg[0] === 'conversations') {
      if (seg.length === 1 && m === 'GET') {
        return send(res, 200, { conversations: engine.listConversations(url.searchParams.get('q') ?? '', url.searchParams.get('archived') === '1') });
      }
      if (seg.length === 1 && m === 'POST') return send(res, 200, engine.createConversation(await body()));
      const id = seg[1];
      if (seg.length === 2) {
        if (m === 'GET') return send(res, 200, engine.snapshot(id));
        if (m === 'PATCH') return send(res, 200, engine.patchConversation(id, await body()));
        if (m === 'DELETE') { engine.deleteConversation(id); return send(res, 204); }
      }
      if (seg.length === 3) {
        if (seg[2] === 'messages' && m === 'POST') {
          const b = await body();
          return send(res, 202, engine.send(id, b));
        }
        if (seg[2] === 'stop' && m === 'POST') { engine.stop(id); return send(res, 202, {}); }
        if (seg[2] === 'resume' && m === 'POST') { const b = await body(); return send(res, 202, engine.resumeTeam(id, b)); }
        if (seg[2] === 'files' && m === 'POST') return upload(req, res, id);
        if (seg[2] === 'events' && m === 'GET') return stream(req, res, id, url);
        if (seg[2] === 'changes' && m === 'GET') return send(res, 200, engine.listChanges(id));
      }
      if (seg[2] === 'waiting') {
        if (seg.length === 4 && m === 'DELETE') return send(res, 200, { waiting: engine.removeWaiting(id, seg[3]) });
        if (seg.length === 5 && seg[4] === 'send' && m === 'POST') { engine.sendWaiting(id, seg[3]); return send(res, 202, {}); }
      }
      if (seg[2] === 'changes') {
        if (seg.length === 4 && m === 'GET') return send(res, 200, engine.changeDetail(id, seg[3], url.searchParams.get('path')));
        if (seg.length === 5 && seg[4] === 'undo' && m === 'POST') return send(res, 200, engine.undoChange(id, seg[3], await body()));
      }
    }
    if (seg[0] === 'files' && seg.length === 2 && m === 'GET') return download(res, seg[1]);
    if (seg[0] === 'projects' && seg.length === 1) {
      if (m === 'GET') return send(res, 200, { projects: files.listProjects() });
      if (m === 'POST') return send(res, 200, files.createProject(await body()));
    }
    if (seg[0] === 'projects' && seg.length === 2) {
      if (m === 'PATCH') return send(res, 200, engine.renameProject(seg[1], await body()));
      if (m === 'DELETE') { engine.deleteProject(seg[1]); return send(res, 204); }
    }
    if (seg[0] === 'projects' && seg.length === 3 && seg[2] === 'memory') {
      if (m === 'GET') return send(res, 200, engine.projectMemory(seg[1]));
      if (m === 'PUT') return send(res, 200, engine.putProjectMemory(seg[1], await body()));
    }
    if (seg[0] === 'projects' && seg[2] === 'git') {
      const [, name, , action] = seg;
      if (seg.length === 3 && m === 'GET') return send(res, 200, await engine.git.state(name));
      if (seg.length === 4 && m === 'GET' && action === 'diff') return send(res, 200, await engine.git.diff(name, url.searchParams.get('path')));
      if (seg.length === 4 && m === 'POST') {
        if (action === 'branch') return send(res, 200, await engine.git.branch(name, await body()));
        if (action === 'commit') return send(res, 200, await engine.git.commit(name, await body()));
        if (action === 'push') return send(res, 202, await engine.gitNet.push(name, await body()));
        if (action === 'pull') return send(res, 202, await engine.gitNet.pull(name, await body()));
        if (action === 'pull-request') return send(res, 201, await engine.github.pullRequest(engine.git, name, await body()));
      }
    }
    // The token in PUT /github is handed on and never logged: fail() logs no bodies.
    if (seg[0] === 'github') {
      const gh = engine.github;
      if (seg.length === 1 && m === 'GET') return send(res, 200, gh.state());
      if (seg.length === 1 && m === 'PUT') return send(res, 200, await gh.put(await body()));
      if (seg.length === 1 && m === 'DELETE') { gh.forget(); return send(res, 204); }
      if (seg.length === 2 && seg[1] === 'clone' && m === 'POST') return send(res, 202, engine.gitNet.clone(await body()));
      if (seg.length === 3 && seg[1] === 'jobs' && m === 'GET') return send(res, 200, engine.gitNet.job(seg[2]));
    }
    if (seg[0] === 'fs') return fsRoute(req, res, seg, url, m, body);
    if (seg[0] === 'servers') {
      const sv = engine.servers;
      if (seg.length === 1 && m === 'GET') return send(res, 200, sv.list());
      if (seg.length === 1 && m === 'POST') return send(res, 200, await sv.create(await body()));
      if (seg.length === 2 && m === 'PATCH') return send(res, 200, await engine.patchServer(seg[1], await body()));
      if (seg.length === 2 && m === 'DELETE') { await sv.remove(seg[1]); return send(res, 204); }
      if (seg.length === 3 && seg[2] === 'check' && m === 'POST') return send(res, 200, await sv.check(seg[1], await body()));
    }
    if (seg[0] === 'approvals' && seg.length === 2 && m === 'POST') return send(res, 200, engine.respondApproval(seg[1], await body()));
    // The AIs' own sign-in (signin.ts). The owner's input is handed on and never logged: fail() logs no bodies.
    if (seg[0] === 'signin') {
      const si = engine.signins;
      if (seg.length === 2 && m === 'POST') return send(res, 201, await si.start(seg[1]));
      if (seg.length === 2 && m === 'GET') return send(res, 200, si.get(seg[1]));
      if (seg.length === 2 && m === 'DELETE') { si.stop(seg[1]); return send(res, 204); }
      if (seg.length === 3 && seg[2] === 'input' && m === 'POST') return send(res, 200, si.input(seg[1], await body()));
    }
    if (seg[0] === 'signout' && seg.length === 2 && m === 'POST') return send(res, 200, await engine.signins.signOut(seg[1]));
    throw new ApiError(404, 'not_found', 'No such route.');
  }

  return function handler(req: IncomingMessage, res: ServerResponse): void {
    route(req, res).catch((err) => fail(res, err));
  };
}
