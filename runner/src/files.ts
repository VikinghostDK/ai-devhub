// Projects and the file manager. AIs can create any link or name inside these folders, so:
// - every folder is opened first and then only used through its descriptor (/proc/self/fd/N/<name>
//   on Linux), and where it really is gets checked from that descriptor: a link swapped in between
//   check and use cannot win;
// - files are opened with O_NOFOLLOW where they must not be links, and re-checked the same way;
// - delete, move, copy and zip never follow a link: they act on the link itself;
// - nothing is ever overwritten: new names get " (2)".
// On Windows (development only) the same checks run on resolved paths, without the descriptor trick.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants as C, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeSync, fsyncSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { open as openAsync, readdir as readdirAsync, lstat as lstatAsync, readlink as readlinkAsync, symlink as symlinkAsync, mkdir as mkdirAsync } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { FsEntry, Project, TrashEntry } from './contract.ts';
import type { Store } from './store.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const LINUX = process.platform === 'linux';
const WIN = process.platform === 'win32';
const O_NOFOLLOW = C.O_NOFOLLOW ?? 0;
const O_DIRECTORY = C.O_DIRECTORY ?? 0;
const O_NONBLOCK = C.O_NONBLOCK ?? 0; // a FIFO planted by an AI must not hang the runner
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_FS_UPLOAD = 2 * 1024 * 1024 * 1024;
const SEARCH_RESULTS = 200;
const SEARCH_VISITS = 50_000;
const COPY_ENTRIES = 100_000;

const outside = () => new ApiError(403, 'outside', 'That path is outside the workspace.');
const notFound = () => new ApiError(404, 'not_found', 'No such file or folder.');
const busy = () => new ApiError(409, 'busy', 'An AI is writing there right now. Try again when it is done.');

// ---- names and types --------------------------------------------------------------------------
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

export function cleanFileName(raw: string): string {
  let name = String(raw ?? '').normalize('NFC');
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').toWellFormed();
  name = name.replace(/[. ]+$/g, '').replace(/^[. ]+/g, '').trim();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  // Windows treats "nul.tar.gz" like "nul": test what comes before the first dot.
  let out = RESERVED.test(name.split('.')[0].trim()) ? `_${name}` : name;
  if (!out || out === '_') out = 'file';
  if (out.length > 120) {
    const e = ext.length <= 16 ? ext : '';
    out = out.slice(0, 120 - e.length) + e;
  }
  return out.toWellFormed();
}

const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export function isRaster(mime: string): boolean { return RASTER.has(mime); }

export function sniffMime(head: Buffer, claimed: string | null | undefined): string {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  const s6 = head.subarray(0, 6).toString('latin1');
  if (s6 === 'GIF87a' || s6 === 'GIF89a') return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  const c = String(claimed ?? '').split(';')[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(c)) return 'application/octet-stream';
  if (c.startsWith('image/')) return 'application/octet-stream'; // claims to be an image but is no raster we know
  return c;
}

// Width and height of a raster image from its own header (PNG, JPEG, GIF, WebP); null for anything else
// or anything that does not add up. Reads at most 256 KB.
export function imageSize(fd: number, mime: string): { width: number | null; height: number | null } {
  const none = { width: null, height: null };
  if (!isRaster(mime)) return none;
  const buf = Buffer.alloc(256 * 1024);
  const n = readSync(fd, buf, 0, buf.length, 0);
  const b = buf.subarray(0, n);
  const ok = (w: number, h: number) => (w >= 1 && h >= 1 && w <= 100_000 && h <= 100_000 ? { width: w, height: h } : none);
  try {
    if (mime === 'image/png') return b.length >= 24 && b.subarray(12, 16).toString('latin1') === 'IHDR' ? ok(b.readUInt32BE(16), b.readUInt32BE(20)) : none;
    if (mime === 'image/gif') return b.length >= 10 ? ok(b.readUInt16LE(6), b.readUInt16LE(8)) : none;
    if (mime === 'image/webp') {
      const chunk = b.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8 ' && b.length >= 30) return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
      if (chunk === 'VP8L' && b.length >= 25) {
        const [b0, b1, b2, b3] = [b[21], b[22], b[23], b[24]];
        return ok(1 + (((b1 & 0x3f) << 8) | b0), 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)));
      }
      if (chunk === 'VP8X' && b.length >= 30) return ok(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
      return none;
    }
    if (mime === 'image/jpeg') {
      let p = 2;
      while (p + 9 < b.length) {
        if (b[p] !== 0xff) return none;
        const m = b[p + 1];
        if (m === 0xff) { p++; continue; }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
        if (m === 0xd9 || m === 0xda) return none; // end or the image data, before any frame header
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(b.readUInt16BE(p + 7), b.readUInt16BE(p + 5));
        p += 2 + b.readUInt16BE(p + 2);
      }
    }
  } catch { /* a header that does not add up */ }
  return none;
}

// ---- for the adapters: attachments ------------------------------------------
export const ATTACHMENT_IMAGE_MAX = 20 * 1024 * 1024;

// An image attachment's bytes, for an adapter to hand to its CLI. The file is opened through checked
// descriptors only: it must lie inside cwd by its name, no folder on the way and not the file itself may be
// a link, the opened descriptor must really be inside cwd, it must be a regular file no larger than maxBytes,
// and its bytes must be a PNG, JPEG, GIF or WebP. Anything else gives null: the adapter then names the file
// instead of sending it. The bytes come from the same descriptor that was checked.
export function readImageAttachment(cwd: string, path: string, maxBytes = ATTACHMENT_IMAGE_MAX): { bytes: Buffer; mime: string } | null {
  let dirFd: number | null = null;
  let fd: number | null = null;
  try {
    const rel = relative(cwd, path);
    if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).some((p) => p === '..' || p === '' || p === '.')) return null;
    const parts = rel.split(/[\\/]/);
    let real: string;
    if (LINUX) {
      dirFd = openSync(cwd, C.O_RDONLY | O_DIRECTORY | O_NONBLOCK);
      const root = readlinkSync(`/proc/self/fd/${dirFd}`);
      for (const part of parts.slice(0, -1)) {
        const next = openSync(`/proc/self/fd/${dirFd}/${part}`, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
        closeSync(dirFd);
        dirFd = next;
      }
      fd = openSync(`/proc/self/fd/${dirFd}/${parts[parts.length - 1]}`, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      real = readlinkSync(`/proc/self/fd/${fd}`);
      if (!real.startsWith(root + sep)) return null;
    } else {
      const root = realpathSync(cwd);
      let p = root;
      for (const part of parts) {
        p = join(p, part);
        if (lstatSync(p).isSymbolicLink()) return null;
      }
      real = realpathSync(p);
      if (!real.toLowerCase().startsWith((root + sep).toLowerCase())) return null;
      fd = openSync(real, 'r');
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, bytes, got, st.size - got, got);
      if (!n) break;
      got += n;
    }
    if (got !== st.size) return null;
    const mime = sniffMime(bytes.subarray(0, 16), null);
    return isRaster(mime) ? { bytes, mime } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* closed */ }
    if (dirFd !== null) try { closeSync(dirFd); } catch { /* closed */ }
  }
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', zip: 'application/zip', json: 'application/json', html: 'text/html', htm: 'text/html',
  xml: 'application/xml', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', md: 'text/markdown',
  csv: 'text/csv', txt: 'text/plain', log: 'text/plain', mp3: 'audio/mpeg', mp4: 'video/mp4', blend: 'application/x-blender',
};
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh',
  'bash', 'ps1', 'sql', 'lua', 'css', 'scss', 'env', 'gitignore', 'dockerfile', 'makefile', 'tex', 'rst']);
// Never shown as themselves: a browser could run them.
const ACTIVE = /html|xml|svg|javascript|ecmascript|xhtml/;

function ext(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : name.toLowerCase();
}
export function guessMime(name: string): string | null {
  const e = ext(name);
  return EXT_MIME[e] ?? (TEXT_EXT.has(e) ? 'text/plain' : null);
}

// How a file is served: from its bytes and name, never from what an AI claims.
export function serveType(name: string, head: Buffer): { type: string; inline: boolean; sandbox: boolean } {
  const raster = sniffMime(head, null);
  if (isRaster(raster)) return { type: raster, inline: true, sandbox: true };
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return { type: 'application/pdf', inline: true, sandbox: false };
  const guess = guessMime(name) ?? '';
  if (ACTIVE.test(guess)) return { type: 'application/octet-stream', inline: false, sandbox: true };
  if (TEXT_EXT.has(ext(name))) return { type: 'text/plain; charset=utf-8', inline: true, sandbox: true };
  return { type: 'application/octet-stream', inline: false, sandbox: true };
}

function uniqueCandidates(name: string): string[] {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const e = dot > 0 ? name.slice(dot) : '';
  const out = [name];
  for (let i = 2; i < 1000; i++) out.push(`${stem} (${i})${e}`);
  out.push(`${stem} (${randomUUID()})${e}`);
  return out;
}

function errCode(err: unknown): string { return String((err as NodeJS.ErrnoException)?.code ?? ''); }

// ---- an opened folder -------------------------------------------------------------------------
export interface Dir {
  fd: number | null;    // Linux: held open; every use goes through it
  path: string;         // "/proc/self/fd/N" on Linux, the resolved path elsewhere
  real: string;         // where it really is, for messages and checks
  rel: string;          // the real location as an /fs path ("projects/a/b")
  key: string | null;   // "projects/<name>" or "conversations/<id>"; null for the two area folders
}

export interface FilesOptions {
  home: string;
  store: Store;
  isBusy: (key: string) => boolean;
  now?: () => number;
  onProjectRestored?: (trashId: string, name: string) => void; // its conversations come back with it
}

export interface OpenedFile { fd: number; size: number; mtime: number; real: string; name: string }

export class Files {
  home: string;
  store: Store;
  isBusy: (key: string) => boolean;
  now: () => number;
  onProjectRestored: (trashId: string, name: string) => void;
  // Trash entries that are not files of a folder (a replaced skill): restored by their owner.
  restoreHandlers = new Map<string, (t: { id: string; name: string }, trashPath: string) => { name: string }>();
  roots: { projects: string; conversations: string };
  realRoots: { projects: string; conversations: string };
  trashDir: string;
  tmpDir: string;

  constructor(o: FilesOptions) {
    this.home = o.home;
    this.store = o.store;
    this.isBusy = o.isBusy;
    this.now = o.now ?? Date.now;
    this.onProjectRestored = o.onProjectRestored ?? (() => {});
    this.roots = { projects: join(o.home, 'projects'), conversations: join(o.home, 'work') };
    this.trashDir = join(o.home, 'data', 'trash');
    this.tmpDir = join(o.home, 'data', 'tmp');
    for (const d of [this.roots.projects, this.roots.conversations, this.trashDir, this.tmpDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
    this.realRoots = { projects: realpathSync(this.roots.projects), conversations: realpathSync(this.roots.conversations) };
  }

  // ---- paths ----------------------------------------------------------------------------------
  // "" -> []; "projects/a/b" -> ['projects', 'a', 'b']. Anything else is outside.
  parse(rel: unknown): string[] {
    if (rel === undefined || rel === null) rel = '';
    if (typeof rel !== 'string') throw new ApiError(400, 'bad_path', 'path must be a string.');
    if (rel === '') return [];
    if (rel.length > 4096) throw new ApiError(400, 'bad_path', 'The path is too long.');
    const parts = (rel.endsWith('/') ? rel.slice(0, -1) : rel).split('/');
    for (const p of parts) {
      if (!p || p === '.' || p === '..' || p.includes('\0') || (WIN && /[\\:]/.test(p))) throw outside();
    }
    if (parts[0] !== 'projects' && parts[0] !== 'conversations') throw outside();
    return parts;
  }

  keyOf(rel: string): string | null {
    const p = rel.split('/');
    return p.length >= 2 ? `${p[0]}/${p[1]}` : null;
  }

  absRoot(key: string): string {
    const [area, name] = key.split('/');
    return join(area === 'projects' ? this.roots.projects : this.roots.conversations, name);
  }

  private abs(parts: string[]): string {
    const root = parts[0] === 'projects' ? this.roots.projects : this.roots.conversations;
    return join(root, ...parts.slice(1));
  }

  // The /fs path of a real location, or null when it is outside both areas.
  realToRel(real: string): string | null {
    for (const area of ['projects', 'conversations'] as const) {
      const r = this.realRoots[area];
      if (real === r) return area;
      const cmp = WIN ? [real.toLowerCase(), (r + sep).toLowerCase()] : [real, r + sep];
      if (cmp[0].startsWith(cmp[1])) return area + '/' + real.slice(r.length + 1).split(sep).join('/');
    }
    return null;
  }

  private fdReal(fd: number): string {
    return readlinkSync(`/proc/self/fd/${fd}`);
  }

  private dirFrom(fd: number | null, real: string): Dir {
    const rel = this.realToRel(real);
    if (rel === null) { if (fd !== null) closeSync(fd); throw outside(); }
    return { fd, path: fd !== null ? `/proc/self/fd/${fd}` : real, real, rel, key: this.keyOf(rel) };
  }

  close(d: Dir | null | undefined): void {
    if (d && d.fd !== null) { try { closeSync(d.fd); } catch { /* closed */ } d.fd = null; }
  }

  // Opens a folder by /fs path. Links on the way are followed, and where it lands is checked.
  openDir(parts: string[]): Dir {
    if (!parts.length) throw new ApiError(400, 'bad_path', 'That is the top of the workspace.');
    const a = this.abs(parts);
    if (LINUX) {
      let fd: number;
      try { fd = openSync(a, C.O_RDONLY | O_DIRECTORY | O_NONBLOCK); } catch (err) {
        if (errCode(err) === 'ENOENT') throw notFound();
        if (errCode(err) === 'ENOTDIR') throw new ApiError(400, 'not_folder', 'That is not a folder.');
        if (errCode(err) === 'ELOOP') throw outside();
        throw err;
      }
      return this.dirFrom(fd, this.fdReal(fd));
    }
    let real: string;
    try { real = realpathSync(a); } catch (err) { if (errCode(err) === 'ENOENT') throw notFound(); throw err; }
    if (!lstatSync(real).isDirectory()) throw new ApiError(400, 'not_folder', 'That is not a folder.');
    return this.dirFrom(null, real);
  }

  // Opens a child folder of an opened folder; the child itself must not be a link.
  openChildDir(parent: Dir, name: string): Dir {
    if (LINUX) {
      let fd: number;
      try { fd = openSync(`${parent.path}/${name}`, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK); } catch (err) {
        if (errCode(err) === 'ENOENT') throw notFound();
        throw new ApiError(409, 'conflict', `"${name}" is a link or a file, not a folder.`);
      }
      return this.dirFrom(fd, this.fdReal(fd));
    }
    const p = join(parent.path, name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) throw notFound();
    if (!st.isDirectory() || st.isSymbolicLink()) throw new ApiError(409, 'conflict', `"${name}" is a link or a file, not a folder.`);
    return this.dirFrom(null, realpathSync(p));
  }

  private lst(d: Dir, name: string): Stats | undefined {
    return lstatSync(`${d.path}/${name}`, { throwIfNoEntry: false });
  }

  private requireWritable(d: Dir): void {
    if (!d.key) throw new ApiError(400, 'area_root', 'Make a project for that, or work inside one.');
    if (this.isBusy(d.key)) throw busy();
  }

  // Busy check by /fs path before an upload body is read; checked again when it lands.
  checkWritable(rel: unknown): void {
    const d = this.openDir(this.parse(rel));
    try { this.requireWritable(d); } finally { this.close(d); }
  }

  private withDir<T>(parts: string[], fn: (d: Dir) => T): T {
    const d = this.openDir(parts);
    try { return fn(d); } finally { this.close(d); }
  }

  // Opens a file for reading. follow: a link may point anywhere inside the workspace.
  openFile(parts: string[], follow: boolean): OpenedFile {
    if (parts.length < 2) throw new ApiError(400, 'not_file', 'That is not a file.');
    const name = parts[parts.length - 1];
    const parent = this.openDir(parts.slice(0, -1));
    try {
      return this.openIn(parent, name, follow);
    } finally { this.close(parent); }
  }

  openIn(parent: Dir, name: string, follow: boolean): OpenedFile {
    const p = `${parent.path}/${name}`;
    let fd: number;
    if (!LINUX) {
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) throw notFound();
      if (st.isSymbolicLink() && !follow) throw new ApiError(403, 'link', 'That is a link.');
      const real = realpathSync(p);
      if (this.realToRel(real) === null) throw outside();
      fd = openSync(real, 'r');
    } else {
      try { fd = openSync(p, C.O_RDONLY | O_NONBLOCK | (follow ? 0 : O_NOFOLLOW)); } catch (err) {
        if (errCode(err) === 'ENOENT') throw notFound();
        if (errCode(err) === 'ELOOP') throw new ApiError(403, 'link', 'That is a link.');
        throw err;
      }
    }
    const real = LINUX ? this.fdReal(fd) : realpathSync(p);
    const st = fstatSync(fd);
    if (this.realToRel(real) === null) { closeSync(fd); throw outside(); }
    if (!st.isFile()) { closeSync(fd); throw new ApiError(400, 'not_file', 'That is not a regular file.'); }
    return { fd, size: st.size, mtime: st.mtimeMs, real, name };
  }

  // An absolute path from an adapter (a generated image): no link at the end, and inside one of roots.
  openAbsolute(path: string, roots: string[]): OpenedFile {
    const okRoots = roots.map((r) => { try { return realpathSync(r); } catch { return null; } }).filter((r): r is string => !!r);
    let fd: number;
    if (LINUX) fd = openSync(path, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    else {
      if (lstatSync(path).isSymbolicLink()) throw new ApiError(403, 'link', 'That is a link.');
      fd = openSync(path, 'r');
    }
    const real = LINUX ? this.fdReal(fd) : realpathSync(path);
    const st = fstatSync(fd);
    const inside = okRoots.some((r) => (WIN ? real.toLowerCase().startsWith((r + sep).toLowerCase()) : real.startsWith(r + sep)));
    if (!inside || !st.isFile()) { closeSync(fd); throw outside(); }
    return { fd, size: st.size, mtime: st.mtimeMs, real, name: real.split(sep).pop() ?? 'file' };
  }

  // ---- placing new files, never overwriting -----------------------------------------------------
  // Hard-links tmp into the folder under the first free name, so an existing name (even a dangling
  // link) is never replaced. Falls back to an exclusive copy across file systems.
  private place(d: Dir, tmp: string, name: string, avoid?: (n: string) => boolean): string {
    for (const cand of uniqueCandidates(name)) {
      if (avoid && avoid(cand)) continue;
      if (WIN && this.existsNoCase(d, cand)) continue;
      try {
        linkSync(tmp, `${d.path}/${cand}`);
        return cand;
      } catch (err) {
        if (errCode(err) === 'EEXIST') continue;
        if (errCode(err) === 'EXDEV' || errCode(err) === 'EPERM') {
          try { copyFileSync(tmp, `${d.path}/${cand}`, C.COPYFILE_EXCL); return cand; } catch (e2) {
            if (errCode(e2) === 'EEXIST') continue;
            throw e2;
          }
        }
        throw err;
      }
    }
    throw new ApiError(409, 'exists', 'No free name.');
  }

  private existsNoCase(d: Dir, name: string): boolean {
    const low = name.toLowerCase();
    return readdirSync(d.path).some((n) => n.toLowerCase() === low);
  }

  // A new file in a conversation's or project's folder (attachments, images). Returns the name used.
  placeInRoot(key: string, tmp: string, name: string, avoid?: (n: string) => boolean): string {
    return this.withDir(key.split('/'), (d) => {
      if (d.rel !== key) throw outside(); // the root folder itself was replaced by a link
      // Names that differ only in case would collide on the owner's PC when downloaded.
      return this.place(d, tmp, name, (n) => (avoid?.(n) ?? false) || this.existsNoCase(d, n));
    });
  }

  // Copies an opened file into a fresh temporary file (for an image that lives outside the folder).
  copyFdToTmp(fd: number): string {
    const tmp = join(this.tmpDir, `copy-${randomUUID()}`);
    const out = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, 0o600);
    try {
      const buf = Buffer.alloc(1 << 20);
      let pos = 0;
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (!n) break;
        writeSync(out, buf, 0, n);
        pos += n;
      }
    } finally { closeSync(out); }
    return tmp;
  }

  // ---- entries --------------------------------------------------------------------------------
  private entry(d: Dir, name: string, relParent: string): FsEntry | null {
    const st = this.lst(d, name);
    if (!st) return null;
    const kind: FsEntry['kind'] = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file';
    const path = relParent ? `${relParent}/${name}` : name;
    let label: string | null = null;
    if (kind === 'folder' && d.rel === 'conversations') label = this.store.getConversation(name)?.title ?? null;
    return { name, path, label, kind, size: kind === 'folder' ? 0 : st.size, modifiedAt: Math.floor(st.mtimeMs), mime: kind === 'file' ? guessMime(name) : null };
  }

  private sortEntries(list: FsEntry[]): FsEntry[] {
    return list.sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || a.name.localeCompare(b.name));
  }

  list(relRaw: unknown): { path: string; entries: FsEntry[] } {
    const parts = this.parse(relRaw);
    if (!parts.length) {
      const out: FsEntry[] = [];
      for (const area of ['projects', 'conversations'] as const) {
        this.withDir([area], (d) => {
          for (const n of readdirSync(d.path)) {
            const e = this.entry(d, n, area);
            if (e && e.kind === 'folder') out.push(e);
          }
        });
      }
      return { path: '', entries: out.sort((a, b) => a.path.localeCompare(b.path)) };
    }
    const rel = parts.join('/');
    return this.withDir(parts, (d) => ({
      path: rel,
      entries: this.sortEntries(readdirSync(d.path).map((n) => this.entry(d, n, rel)).filter((e): e is FsEntry => !!e)),
    }));
  }

  // ---- projects -------------------------------------------------------------------------------
  projectExists(name: string): boolean {
    if (typeof name !== 'string' || !name || cleanFileName(name) !== name) return false;
    const st = lstatSync(join(this.roots.projects, name), { throwIfNoEntry: false });
    return !!st && st.isDirectory() && !st.isSymbolicLink();
  }

  listProjects(): Project[] {
    return this.withDir(['projects'], (d) => readdirSync(d.path)
      .map((n) => ({ n, st: this.lst(d, n) }))
      .filter((x) => x.st && x.st.isDirectory() && !x.st.isSymbolicLink())
      .map((x) => ({ name: x.n, updatedAt: Math.floor(x.st!.mtimeMs), conversations: this.store.conversationsInProject(x.n) }))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)));
  }

  createProject(body: any): Project { return this.newProject(this.checkProjectName(body?.name), null); }

  // A finished folder (a clone) becomes a project in one step; it must lie on the same file system.
  placeProject(name: string, folder: string): Project { return this.newProject(this.checkProjectName(name), folder); }

  private newProject(name: string, folder: string | null): Project {
    return this.withDir(['projects'], (d) => {
      if (WIN && this.existsNoCase(d, name)) throw new ApiError(409, 'exists', 'That project exists.');
      // One step: a name that is taken rolls back, so the existing project keeps its memory.
      this.store.tx(() => {
        this.store.newProjectMemory(name);
        try { mkdirSync(`${d.path}/${name}`, { mode: 0o700 }); } catch (err) {
          if (errCode(err) === 'EEXIST') throw new ApiError(409, 'exists', 'That project exists.');
          throw err;
        }
        // The new folder is ours and empty: renaming over it replaces nothing of anyone's.
        if (folder) try { renameSync(folder, `${d.path}/${name}`); } catch (err) { rmdirSync(`${d.path}/${name}`); throw err; }
      });
      return { name, updatedAt: this.now(), conversations: 0 };
    });
  }

  checkProjectName(name: unknown): string {
    if (typeof name !== 'string' || !name.trim() || name.length > 64 || cleanFileName(name) !== name) {
      throw new ApiError(400, 'bad_name', 'Project names are up to 64 characters, without / \\ : * ? " < > | or a leading dot.');
    }
    return name;
  }

  // The caller has checked that no AI works there.
  renameProject(from: string, toRaw: unknown): Project {
    const to = this.checkProjectName(toRaw);
    if (!this.projectExists(from)) throw new ApiError(404, 'not_found', 'No such project.');
    return this.withDir(['projects'], (d) => {
      const clash = to !== from && (this.lst(d, to) || (WIN && to.toLowerCase() !== from.toLowerCase() && this.existsNoCase(d, to)));
      if (clash) throw new ApiError(409, 'exists', 'A project with that name exists.');
      if (to !== from) renameSync(`${d.path}/${from}`, `${d.path}/${to}`);
      return { name: to, updatedAt: this.now(), conversations: 0 };
    });
  }

  // A whole project to the trash, as one entry restored under projects/.
  trashProject(name: string): TrashEntry {
    if (!this.projectExists(name)) throw new ApiError(404, 'not_found', 'No such project.');
    return this.withDir(['projects'], (d) => {
      const t = { id: randomUUID(), name, from: 'projects', kind: 'folder' as const, size: this.sizeOf(d.path, name), deletedAt: this.now() };
      renameSync(`${d.path}/${name}`, join(this.trashDir, t.id));
      this.store.tx(() => { this.store.insertTrash(t); this.store.trashProjectMemory(name, t.id); });
      return t;
    });
  }

  // ---- text -----------------------------------------------------------------------------------
  private readTextFd(fd: number, size: number): { text: string; version: string; truncated: boolean } {
    const want = Math.min(size, MAX_TEXT_BYTES);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, got);
      if (!n) break;
      got += n;
    }
    const bytes = buf.subarray(0, got);
    if (bytes.includes(0)) throw new ApiError(415, 'not_text', 'That file is not text.');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: size > got }); } catch {
      throw new ApiError(415, 'not_text', 'That file is not UTF-8 text.');
    }
    const version = createHash('sha256').update(bytes).digest('hex').slice(0, 32) + '-' + size;
    return { text, version, truncated: size > got };
  }

  readText(relRaw: unknown): { text: string; version: string; truncated: boolean } {
    const f = this.openFile(this.parse(relRaw), true);
    try { return this.readTextFd(f.fd, f.size); } finally { closeSync(f.fd); }
  }

  writeText(relRaw: unknown, body: any): { version: string } {
    const parts = this.parse(relRaw);
    if (parts.length < 3) throw new ApiError(400, 'bad_path', 'Files live inside a project or conversation folder.');
    if (typeof body?.text !== 'string') throw new ApiError(400, 'bad_request', 'text must be a string.');
    const version = body.version ?? null;
    if (version !== null && typeof version !== 'string') throw new ApiError(400, 'bad_request', 'version must be a string or null.');
    const data = Buffer.from(body.text.toWellFormed(), 'utf8');
    if (data.length > MAX_TEXT_BYTES) throw new ApiError(413, 'too_large', 'Text files can be edited up to 2 MB.');
    const name = parts[parts.length - 1];
    return this.withDir(parts.slice(0, -1), (d) => {
      this.requireWritable(d);
      const st = this.lst(d, name);
      let mode = 0o644;
      if (st) {
        if (st.isSymbolicLink()) throw new ApiError(409, 'link', 'That is a link; open the file it points to.');
        if (!st.isFile()) throw new ApiError(400, 'not_file', 'That is not a regular file.');
        if (version === null) throw new ApiError(409, 'exists', 'That file exists already.');
        const f = this.openIn(d, name, false);
        try {
          const cur = this.readTextFd(f.fd, f.size);
          if (cur.truncated) throw new ApiError(413, 'too_large', 'Text files can be edited up to 2 MB.');
          if (cur.version !== version) throw new ApiError(409, 'changed', 'The file changed since you opened it.');
        } finally { closeSync(f.fd); }
        mode = st.mode & 0o777;
      } else {
        if (version !== null) throw new ApiError(409, 'changed', 'The file is gone since you opened it.');
        if (cleanFileName(name) !== name) throw new ApiError(400, 'bad_name', 'That name is not allowed.');
      }
      const tmpName = `.aiws-${randomUUID()}.tmp`;
      const tmp = `${d.path}/${tmpName}`;
      const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, mode);
      try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
      // rename replaces the name itself; it never writes through a link that appeared meanwhile.
      try { renameSync(tmp, `${d.path}/${name}`); } catch (err) { try { unlinkSync(tmp); } catch { /* gone */ } throw err; }
      const v = createHash('sha256').update(data).digest('hex').slice(0, 32) + '-' + data.length;
      return { version: v };
    });
  }

  // ---- folders, upload ------------------------------------------------------------------------
  private ensureChild(d: Dir, name: string): Dir {
    const st = this.lst(d, name);
    if (!st) {
      try { mkdirSync(`${d.path}/${name}`, { mode: 0o755 }); } catch (err) { if (errCode(err) !== 'EEXIST') throw err; }
    }
    return this.openChildDir(d, name);
  }

  makeFolder(body: any): FsEntry {
    const parts = this.parse(body?.path);
    if (parts.length < 3) throw new ApiError(400, 'area_root', 'Make a project for that, or work inside one.');
    const name = cleanFileName(parts[parts.length - 1]);
    const relParent = parts.slice(0, -1).join('/');
    return this.withDir(parts.slice(0, -1), (d) => {
      this.requireWritable(d);
      if (WIN && this.existsNoCase(d, name)) throw new ApiError(409, 'exists', 'That name is taken.');
      try { mkdirSync(`${d.path}/${name}`, { mode: 0o755 }); } catch (err) {
        if (errCode(err) === 'EEXIST') throw new ApiError(409, 'exists', 'That name is taken.');
        throw err;
      }
      return this.entry(d, name, relParent)!;
    });
  }

  // tmp holds the uploaded bytes; rawName may contain "/" for a folder upload.
  placeUpload(folderRaw: unknown, rawName: string, tmp: string): FsEntry {
    const parts = this.parse(folderRaw);
    const names = rawName.split('/').map((n) => n.trim()).filter((n) => n && n !== '.' && n !== '..').map(cleanFileName);
    if (!names.length || names.length > 32) throw new ApiError(400, 'bad_name', 'Bad file name.');
    let d = this.openDir(parts);
    let rel = parts.join('/');
    try {
      this.requireWritable(d);
      for (const sub of names.slice(0, -1)) {
        const next = this.ensureChild(d, sub);
        this.close(d);
        d = next;
        rel = `${rel}/${sub}`;
      }
      const used = this.place(d, tmp, names[names.length - 1]);
      return this.entry(d, used, rel)!;
    } finally { this.close(d); }
  }

  // ---- move, rename, copy ---------------------------------------------------------------------
  private source(raw: unknown): { parts: string[]; name: string; parent: Dir; st: Stats } {
    const parts = this.parse(raw);
    if (parts.length < 3) throw new ApiError(400, 'area_root', 'Project and conversation folders themselves cannot be moved or removed here.');
    const parent = this.openDir(parts.slice(0, -1));
    const name = parts[parts.length - 1];
    const st = this.lst(parent, name);
    if (!st) { this.close(parent); throw notFound(); }
    return { parts, name, parent, st };
  }

  private freeName(d: Dir, name: string): string {
    for (const cand of uniqueCandidates(name)) {
      if (!this.lst(d, cand) && !(WIN && this.existsNoCase(d, cand))) return cand;
    }
    throw new ApiError(409, 'exists', 'No free name.');
  }

  private intoItself(srcParent: Dir, name: string, st: Stats, to: Dir): boolean {
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const srcReal = srcParent.real + sep + name;
    const t = WIN ? to.real.toLowerCase() : to.real;
    const s = WIN ? srcReal.toLowerCase() : srcReal;
    return t === s || t.startsWith(s + sep);
  }

  move(body: any): { entries: FsEntry[] } {
    if (body && typeof body.path === 'string' && typeof body.name === 'string') return { entries: [this.rename(body.path, body.name)] };
    const paths = body?.paths;
    if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw new ApiError(400, 'bad_request', 'Send {paths, to} or {path, name}.');
    const toParts = this.parse(body.to);
    const out: FsEntry[] = [];
    const to = this.openDir(toParts);
    try {
      this.requireWritable(to);
      for (const p of paths) {
        const s = this.source(p);
        try {
          this.requireWritable(s.parent);
          if (this.intoItself(s.parent, s.name, s.st, to)) throw new ApiError(400, 'into_itself', 'A folder cannot go inside itself.');
          const cand = this.freeName(to, s.name);
          renameSync(`${s.parent.path}/${s.name}`, `${to.path}/${cand}`);
          out.push(this.entry(to, cand, toParts.join('/'))!);
        } finally { this.close(s.parent); }
      }
    } finally { this.close(to); }
    return { entries: out };
  }

  rename(pathRaw: unknown, newRaw: string): FsEntry {
    const s = this.source(pathRaw);
    try {
      this.requireWritable(s.parent);
      const name = cleanFileName(newRaw);
      if (name === s.name) return this.entry(s.parent, name, s.parts.slice(0, -1).join('/'))!;
      const clash = this.lst(s.parent, name) || (WIN && name.toLowerCase() !== s.name.toLowerCase() && this.existsNoCase(s.parent, name));
      if (clash) throw new ApiError(409, 'exists', 'That name is taken.');
      renameSync(`${s.parent.path}/${s.name}`, `${s.parent.path}/${name}`);
      return this.entry(s.parent, name, s.parts.slice(0, -1).join('/'))!;
    } finally { this.close(s.parent); }
  }

  async copy(body: any): Promise<{ entries: FsEntry[] }> {
    const paths = body?.paths;
    if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw new ApiError(400, 'bad_request', 'Send {paths, to}.');
    const toParts = this.parse(body.to);
    const out: FsEntry[] = [];
    const to = this.openDir(toParts);
    try {
      this.requireWritable(to);
      for (const p of paths) {
        const parts = this.parse(p);
        if (parts.length < 2) throw new ApiError(400, 'area_root', 'Pick something inside a project or conversation.');
        const parent = this.openDir(parts.slice(0, -1));
        const name = parts[parts.length - 1];
        try {
          const st = this.lst(parent, name);
          if (!st) throw notFound();
          if (this.intoItself(parent, name, st, to)) throw new ApiError(400, 'into_itself', 'A folder cannot be copied into itself.');
          const cand = this.freeName(to, name);
          const budget = { left: COPY_ENTRIES };
          await this.copyEntry(parent.path, name, to.path, cand, budget);
          out.push(this.entry(to, cand, toParts.join('/'))!);
        } finally { this.close(parent); }
      }
    } finally { this.close(to); }
    return { entries: out };
  }

  // Links are copied as links, never followed; FIFOs, sockets and devices are skipped.
  private async copyEntry(srcDir: string, name: string, dstDir: string, dstName: string, budget: { left: number }): Promise<void> {
    if (--budget.left < 0) throw new ApiError(413, 'too_many', 'That is too many files to copy at once.');
    const src = `${srcDir}/${name}`;
    const dst = `${dstDir}/${dstName}`;
    const st = await lstatAsync(src);
    if (st.isSymbolicLink()) { await symlinkAsync(await readlinkAsync(src), dst); return; }
    if (st.isDirectory()) {
      await mkdirAsync(dst, { mode: (st.mode & 0o777) | 0o700 });
      if (!LINUX) {
        for (const child of await readdirAsync(src)) await this.copyEntry(src, child, dst, child, budget);
        return;
      }
      const s = await openAsync(src, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const d = await openAsync(dst, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
        try {
          const sp = `/proc/self/fd/${s.fd}`;
          const dp = `/proc/self/fd/${d.fd}`;
          for (const child of await readdirAsync(sp)) await this.copyEntry(sp, child, dp, child, budget);
        } finally { await d.close(); }
      } finally { await s.close(); }
      return;
    }
    if (!st.isFile()) return;
    const s = await openAsync(src, C.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!(await s.stat()).isFile()) return;
      const d = await openAsync(dst, C.O_WRONLY | C.O_CREAT | C.O_EXCL | O_NOFOLLOW, st.mode & 0o777);
      try {
        const buf = Buffer.alloc(1 << 20);
        for (;;) {
          const { bytesRead } = await s.read(buf, 0, buf.length, null);
          if (!bytesRead) break;
          await d.write(buf, 0, bytesRead);
        }
      } finally { await d.close(); }
    } finally { await s.close(); }
  }

  // ---- trash ----------------------------------------------------------------------------------
  private sizeOf(dirPath: string, name: string, budget = { left: 20_000 }): number {
    const st = lstatSync(`${dirPath}/${name}`, { throwIfNoEntry: false });
    if (!st || --budget.left < 0) return 0;
    if (!st.isDirectory() || st.isSymbolicLink()) return st.isFile() || st.isSymbolicLink() ? st.size : 0;
    let fd: number | null = null;
    try {
      fd = LINUX ? openSync(`${dirPath}/${name}`, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK) : null;
      const p = fd !== null ? `/proc/self/fd/${fd}` : `${dirPath}/${name}`;
      let sum = 0;
      for (const c of readdirSync(p)) sum += this.sizeOf(p, c, budget);
      return sum;
    } catch { return 0; } finally { if (fd !== null) closeSync(fd); }
  }

  trash(body: any): { entries: TrashEntry[] } {
    const paths = body?.paths;
    if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw new ApiError(400, 'bad_request', 'Send {paths}.');
    const out: TrashEntry[] = [];
    for (const p of paths) {
      const s = this.source(p);
      try {
        this.requireWritable(s.parent);
        const kind: TrashEntry['kind'] = s.st.isSymbolicLink() ? 'link' : s.st.isDirectory() ? 'folder' : 'file';
        const t = { id: randomUUID(), name: s.name, from: s.parent.rel, kind, size: this.sizeOf(s.parent.path, s.name), deletedAt: this.now() };
        // rename moves the entry itself: a link goes to the trash as a link.
        renameSync(`${s.parent.path}/${s.name}`, join(this.trashDir, t.id));
        this.store.insertTrash(t);
        out.push(t);
      } finally { this.close(s.parent); }
    }
    return { entries: out };
  }

  listTrash(): { entries: TrashEntry[] } {
    return { entries: this.store.listTrash() };
  }

  restore(body: any): { entries: FsEntry[] } {
    const ids = body?.ids;
    if (!Array.isArray(ids) || !ids.length) throw new ApiError(400, 'bad_request', 'Send {ids}.');
    const out: FsEntry[] = [];
    for (const id of ids) {
      const t = typeof id === 'string' ? this.store.getTrash(id) : null;
      if (!t) throw new ApiError(404, 'not_found', 'Not in the trash.');
      const handler = this.restoreHandlers.get(t.from);
      if (handler) {
        const r = handler(t, join(this.trashDir, t.id));
        this.store.deleteTrash(t.id);
        out.push({ name: r.name, path: `${t.from}/${r.name}`, label: null, kind: 'folder', size: t.size, modifiedAt: this.now(), mime: null });
        continue;
      }
      const parts = this.parse(t.from);
      if (t.from === 'projects') {
        // A project: back under its own name, or "name (2)" when that is taken; its conversations follow.
        out.push(this.withDir(['projects'], (d) => {
          const cand = this.freeName(d, t.name);
          renameSync(join(this.trashDir, t.id), `${d.path}/${cand}`);
          // First what belongs to it comes back, then the entry goes: deleting it drops what is still in the trash.
          this.store.tx(() => { this.onProjectRestored(t.id, cand); this.store.deleteTrash(t.id); });
          return this.entry(d, cand, 'projects')!;
        }));
        continue;
      }
      if (parts.length < 2) throw new ApiError(409, 'gone', 'The folder it came from is gone.');
      let d: Dir;
      try { d = this.openDir(parts.slice(0, 2)); } catch { throw new ApiError(409, 'gone', 'The project or conversation it came from is gone.'); }
      try {
        if (d.rel !== parts.slice(0, 2).join('/')) throw outside();
        this.requireWritable(d);
        for (const sub of parts.slice(2)) { const next = this.ensureChild(d, sub); this.close(d); d = next; }
        const cand = this.freeName(d, t.name); // restoring never overwrites
        renameSync(join(this.trashDir, t.id), `${d.path}/${cand}`);
        this.store.deleteTrash(t.id);
        out.push(this.entry(d, cand, parts.join('/'))!);
      } finally { this.close(d); }
    }
    return { entries: out };
  }

  emptyTrash(): void {
    for (const t of this.store.listTrash()) {
      rmSync(join(this.trashDir, t.id), { recursive: true, force: true }); // rm never follows links
      this.store.deleteTrash(t.id);
    }
  }

  // ---- zip ------------------------------------------------------------------------------------
  // Spawns the system's zip in the folder's parent; -y stores links as links instead of following them.
  zip(relRaw: unknown): Promise<{ child: ChildProcess; name: string; done: () => void }> {
    const parts = this.parse(relRaw);
    if (parts.length < 2) throw new ApiError(400, 'area_root', 'Pick a project or a folder.');
    const parent = this.openDir(parts.slice(0, -1));
    const name = parts[parts.length - 1];
    const st = this.lst(parent, name);
    if (!st) { this.close(parent); throw notFound(); }
    if (st.isSymbolicLink() || !st.isDirectory()) { this.close(parent); throw new ApiError(400, 'not_folder', 'Only folders are zipped; links are never followed.'); }
    let label = name;
    if (parent.rel === 'conversations') label = cleanFileName(this.store.getConversation(name)?.title ?? name);
    return new Promise((resolve, reject) => {
      const child = spawn('zip', ['-q', '-r', '-y', '-', `./${name}`], { cwd: parent.path, stdio: ['ignore', 'pipe', 'ignore'] });
      child.once('error', (err) => {
        this.close(parent);
        reject(errCode(err) === 'ENOENT' ? new ApiError(501, 'no_zip', 'zip is not installed on the server.') : err);
      });
      child.once('spawn', () => resolve({ child, name: label, done: () => this.close(parent) }));
    });
  }

  // ---- search ---------------------------------------------------------------------------------
  async search(qRaw: unknown, relRaw: unknown): Promise<{ entries: FsEntry[]; truncated: boolean }> {
    if (typeof qRaw !== 'string' || !qRaw.trim() || qRaw.length > 200) throw new ApiError(400, 'bad_request', 'q must be 1 to 200 characters.');
    const q = qRaw.toLowerCase();
    const parts = this.parse(relRaw);
    const starts = parts.length ? [parts] : [['projects'], ['conversations']];
    const out: FsEntry[] = [];
    const state = { visits: 0, truncated: false };
    for (const s of starts) {
      const d = this.openDir(s);
      try { await this.walk(d.path, s.join('/'), q, out, state, d); } finally { this.close(d); }
      if (state.truncated) break;
    }
    return { entries: out, truncated: state.truncated };
  }

  private async walk(dirPath: string, rel: string, q: string, out: FsEntry[], state: { visits: number; truncated: boolean }, dir: Dir): Promise<void> {
    let names: string[];
    try { names = await readdirAsync(dirPath); } catch { return; }
    for (const n of names) {
      if (++state.visits > SEARCH_VISITS || out.length >= SEARCH_RESULTS) { state.truncated = true; return; }
      const st = await lstatAsync(`${dirPath}/${n}`).catch(() => null);
      if (!st) continue;
      const kind: FsEntry['kind'] = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file';
      if (n.toLowerCase().includes(q)) {
        let label: string | null = null;
        if (kind === 'folder' && rel === 'conversations') label = this.store.getConversation(n)?.title ?? null;
        out.push({ name: n, path: `${rel}/${n}`, label, kind, size: kind === 'folder' ? 0 : st.size, modifiedAt: Math.floor(st.mtimeMs), mime: kind === 'file' ? guessMime(n) : null });
      }
      if (kind === 'folder') {
        if (!LINUX) {
          await this.walk(`${dirPath}/${n}`, `${rel}/${n}`, q, out, state, dir);
        } else {
          const h = await openAsync(`${dirPath}/${n}`, C.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK).catch(() => null);
          if (!h) continue;
          try {
            const p = `/proc/self/fd/${h.fd}`;
            if (this.realToRel(readlinkSync(p)) === null) continue;
            await this.walk(p, `${rel}/${n}`, q, out, state, dir);
          } finally { await h.close(); }
        }
        if (state.truncated) return;
      }
    }
  }
}

