// Uploads in pieces, for files over 90 MB (Cloudflare stops one request at 100 MB).
// The pieces collect in the category's data/tmp, never in a project; nothing is reserved by name at the
// start. Finishing checks the total size, then puts the file in place exactly like a normal upload
// (Files.placeUpload: busy check, clean names, never overwriting), or attaches it to a conversation. At most 20 unfinished uploads and 2 GB
// each; unfinished ones older than 24 h are removed at start and once a day. A small sidecar file keeps an
// upload going across a runner restart.
import { randomUUID } from 'node:crypto';
import { closeSync, createWriteStream, ftruncateSync, openSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { FileRef, FsEntry } from './contract.ts';
import { ApiError, MAX_FS_UPLOAD } from './files.ts';
import type { Files } from './files.ts';

export const PIECE_MAX = 90 * 1024 * 1024;
export const UNFINISHED_MAX = 20;
export const DISK_LEFT = 2 * 1024 ** 3;    // an upload never leaves less than this on the disk
export const MAX_AGE_MS = 24 * 3600 * 1000;
const ID = /^[0-9a-f-]{36}$/;

interface Meta { folder: string; name: string; size: number; createdAt: number; conversation?: string; type?: string | null }
// Attachments of a conversation: check throws when it takes none, add puts the whole file there.
export interface Attach { check(conversation: string): void; add(conversation: string, name: string, type: string | null, path: string): FileRef }

export class ChunkedUploads {
  files: Files;
  dir: string;
  now: () => number;
  attach: Attach;
  free = () => { const s = statfsSync(this.dir); return s.bavail * s.bsize; };
  private writing = new Set<string>();
  private timer: ReturnType<typeof setInterval>;

  constructor(files: Files, attach: Attach, now: () => number = Date.now) {
    this.files = files;
    this.attach = attach;
    this.dir = files.tmpDir;
    this.now = now;
    this.sweep();
    this.timer = setInterval(() => this.sweep(), MAX_AGE_MS);
    this.timer.unref();
  }

  close(): void { clearInterval(this.timer); }

  private meta(id: string): string { return join(this.dir, `chunk-${id}.json`); }
  private part(id: string): string { return join(this.dir, `chunk-${id}.part`); }

  private ids(): string[] {
    return readdirSync(this.dir).map((n) => n.match(/^chunk-([0-9a-f-]{36})\.json$/)?.[1]).filter((x): x is string => !!x);
  }

  private load(id: unknown): Meta & { id: string } {
    if (typeof id !== 'string' || !ID.test(id)) throw new ApiError(404, 'not_found', 'No such upload.');
    let m: Meta;
    try { m = JSON.parse(readFileSync(this.meta(id), 'utf8')); } catch { throw new ApiError(404, 'not_found', 'No such upload, or it has run out.'); }
    return { ...m, id };
  }

  private offset(id: string): number {
    try { return statSync(this.part(id)).size; } catch { return 0; }
  }

  private drop(id: string): void {
    rmSync(this.part(id), { force: true });
    rmSync(this.meta(id), { force: true });
  }

  // Unfinished uploads older than a day go; so do pieces without a sidecar.
  sweep(): number {
    let removed = 0;
    const known = new Set(this.ids());
    for (const id of known) {
      let createdAt = 0;
      try { createdAt = JSON.parse(readFileSync(this.meta(id), 'utf8')).createdAt; } catch { /* unreadable: old */ }
      if (this.now() - createdAt > MAX_AGE_MS && !this.writing.has(id)) { this.drop(id); removed++; }
    }
    for (const n of readdirSync(this.dir)) {
      const m = n.match(/^chunk-([0-9a-f-]{36})\.part$/);
      if (m && !known.has(m[1])) { rmSync(join(this.dir, n), { force: true }); removed++; }
    }
    return removed;
  }

  start(body: any): { id: string } {
    const folder = body?.path;
    const name = body?.name;
    const size = body?.size;
    if (typeof name !== 'string' || !name.trim() || name.length > 1000 || /\0/.test(name)) throw new ApiError(400, 'bad_name', 'name is missing.');
    if (!Number.isInteger(size) || size < 0) throw new ApiError(400, 'bad_request', 'size must be the file size in bytes.');
    if (size > MAX_FS_UPLOAD) throw new ApiError(413, 'too_large', 'Files can be at most 2 GB.');
    const conversation = body?.conversation;
    if (conversation !== undefined) {
      if (typeof conversation !== 'string' || folder !== undefined) throw new ApiError(400, 'bad_request', 'Give a folder or a conversation.');
      this.attach.check(conversation);
    } else this.files.checkWritable(folder); // the folder exists, is inside, and no AI writes there now
    this.sweep();
    if (this.ids().length >= UNFINISHED_MAX) throw new ApiError(429, 'too_many', `At most ${UNFINISHED_MAX} uploads can be unfinished at once. Finish or cancel one.`);
    if (size + DISK_LEFT > this.free()) throw new ApiError(507, 'disk_full', 'The server has too little disk space left for this file.');
    const id = randomUUID();
    writeFileSync(this.part(id), '', { mode: 0o600, flag: 'wx' });
    writeFileSync(this.meta(id), JSON.stringify({ folder, name, size, createdAt: this.now(), conversation, type: typeof body.type === 'string' ? body.type.slice(0, 200) : null } satisfies Meta), { mode: 0o600, flag: 'wx' });
    return { id };
  }

  // A piece must start exactly where the last one ended; otherwise 409 with the offset to go on from.
  async piece(id: unknown, offsetRaw: string | null, req: IncomingMessage): Promise<{ offset: number }> {
    const m = this.load(id);
    const at = this.offset(m.id);
    const wanted = offsetRaw !== null && /^\d{1,13}$/.test(offsetRaw) ? Number(offsetRaw) : -1;
    if (this.writing.has(m.id)) throw Object.assign(new ApiError(409, 'busy', 'Another piece of this upload is arriving.'), { extra: { offset: at } });
    if (wanted !== at) throw Object.assign(new ApiError(409, 'offset', `Continue at byte ${at}.`), { extra: { offset: at } });
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (declared > PIECE_MAX) { req.resume(); throw new ApiError(413, 'too_large', 'A piece can be at most 90 MB.'); }
    if (declared > m.size - at) { req.resume(); throw new ApiError(413, 'too_large', 'That piece goes past the size given at the start.'); }
    this.writing.add(m.id);
    try {
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(this.part(m.id), { flags: 'a' });
        let got = 0;
        let failed = false;
        const abort = (err: Error) => {
          if (failed) return;
          failed = true;
          req.unpipe(out);
          out.destroy();
          // Whatever came of a broken piece is cut off again: the next one starts where this one began.
          try { const fd = openSync(this.part(m.id), 'r+'); ftruncateSync(fd, at); closeSync(fd); } catch { /* gone */ }
          req.resume();
          reject(err);
        };
        req.on('data', (c: Buffer) => {
          got += c.length;
          if (got > PIECE_MAX) abort(new ApiError(413, 'too_large', 'A piece can be at most 90 MB.'));
          else if (at + got > m.size) abort(new ApiError(413, 'too_large', 'That piece goes past the size given at the start.'));
        });
        req.on('aborted', () => abort(new ApiError(400, 'aborted', 'The piece was cut off.')));
        req.on('error', abort);
        out.on('error', abort);
        out.on('finish', () => { if (!failed) resolve(); });
        req.pipe(out);
      });
    } finally {
      this.writing.delete(m.id);
    }
    return { offset: this.offset(m.id) };
  }

  finish(id: unknown): FsEntry | FileRef {
    const m = this.load(id);
    if (this.writing.has(m.id)) throw new ApiError(409, 'busy', 'A piece is still arriving.');
    const at = this.offset(m.id);
    if (at !== m.size) throw Object.assign(new ApiError(409, 'offset', `Only ${at} of ${m.size} bytes have arrived.`), { extra: { offset: at } });
    const entry = m.conversation ? this.attach.add(m.conversation, m.name, m.type ?? null, this.part(m.id)) : this.files.placeUpload(m.folder, m.name, this.part(m.id));
    this.drop(m.id);
    return entry;
  }

  cancel(id: unknown): void {
    const m = this.load(id);
    if (this.writing.has(m.id)) throw new ApiError(409, 'busy', 'A piece is still arriving.');
    this.drop(m.id);
  }
}
