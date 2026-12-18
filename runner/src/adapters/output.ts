// What the AIs write and make, tidied before it reaches the conversation.
//  - file links: [x](file:///<folder>/sub/x), [x](/<folder>/sub/x) and bare file:///<folder>/... become the plain relative name;
//    links into a CLI's own state (an image in ~/.gemini/.../brain, ~/.codex/generated_images) become
//    their label, since the image itself is attached to the message. Text is streamed, so a link split
//    over several pieces is held back until it is complete (at most HOLD characters).
//  - images: only real raster files (checked by their first bytes), each content once per turn, copied
//    into the turn's own folder in the runner's state (the engine stores them from there).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { insideDir } from './common.ts';

const HOLD = 2000;

function fileUrlPath(url: string): string | null {
  if (!/^file:\/\//i.test(url)) return null;
  let p: string;
  try { p = decodeURIComponent(url.replace(/^file:\/\/(localhost)?/i, '')); } catch { return null; }
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1); // file:///C:/...
  return p;
}

export function linkRewriter(cwd: string, stateDirs: string[]) {
  const relTo = (p: string): string | null => {
    if (!insideDir(p, cwd)) return null;
    const a = p.replace(/\\/g, '/').replace(/\/+$/, ''), b = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    return a.length === b.length ? '.' : a.slice(b.length + 1);
  };
  const inState = (p: string) => stateDirs.some(d => insideDir(p, d));
  const rewrite = (s: string) => s
    .replace(/\[([^\]\n]{0,300})\]\(((?:file:\/\/|\/|[A-Za-z]:[\\/])[^)\s]+)\)/g, (all, label: string, url: string) => {
      const p = fileUrlPath(url) ?? (/^file:/i.test(url) ? null : url); // some write the plain path on the server
      if (!p) return all;
      const rel = relTo(p);
      if (rel !== null) return rel;
      if (inState(p)) return label && !/^file:/.test(label) ? label : path.basename(p);
      return all;
    })
    .replace(/(^|[\s(<"'])(file:\/\/[^\s)\]>"']+)/g, (all, pre: string, url: string) => {
      const p = fileUrlPath(url);
      if (!p) return all;
      const rel = relTo(p);
      if (rel !== null) return pre + rel;
      if (inState(p)) return pre + path.basename(p);
      return all;
    });
  let buf = '';
  return {
    push(d: string): string {
      buf += d;
      let cut = buf.length;
      const i = buf.lastIndexOf('[');
      if (i >= 0 && buf.length - i < HOLD) {
        const tail = buf.slice(i);
        const closed = /^\[[^\]\n]*\]\([^)]*\)/.test(tail);        // a whole link: nothing to wait for
        const notLink = /^\[[^\]\n]*\][^(]/.test(tail) || /^\[[^\]]*\n/.test(tail); // "]" and then no "(", or a line break first; a "]" at the very end still waits
        if (!closed && !notLink) cut = i;
      }
      const m = buf.slice(0, cut).match(/(?:^|[\s(<"'])(f(?:i(?:l(?:e(?::(?:\/(?:\/[^\s)\]>"']*)?)?)?)?)?)?)$/);
      if (m && m[1] && cut - m[1].length >= 0 && buf.length - (cut - m[1].length) < HOLD) cut -= m[1].length;
      const out = rewrite(buf.slice(0, cut));
      buf = buf.slice(cut);
      return out;
    },
    flush(): string { const out = rewrite(buf); buf = ''; return out; },
  };
}

// Per turn: hands each distinct image once. Every file is read through ONE descriptor from start to end
// (readChecked below): no link as the last part, the descriptor's real path inside the working folder or one of
// `roots` (the CLI's own image folder), a regular file, at most IMAGE_MAX, a raster image by its bytes. The hash
// and any copy come from those same bytes, so a file swapped for a link meanwhile is never followed.
// An image in the working folder is handed over by its real path (the engine opens it again with its own
// checked opener); one from a CLI's folder is written, from the bytes read, as a new file in `stageDir`.
export function imageCollector(cwd: string, stageDir: string, roots: string[] = []) {
  const seen = new Set<string>();
  let n = 0;
  return (file: string): string | null => {
    const got = readChecked(file, [cwd, ...roots]);
    if (!got) return null;
    const hash = createHash('sha256').update(got.bytes).digest('hex');
    if (seen.has(hash)) return null;
    seen.add(hash);
    if (insideDir(got.real, safeReal(cwd))) return got.real;
    try {
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      const base = path.basename(got.real).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'image';
      for (let i = 0; i < 1000; i++) {
        const dest = path.join(stageDir, i ? `${++n}-${base}` : base);
        try { fs.writeFileSync(dest, got.bytes, { flag: 'wx', mode: 0o600 }); return dest; } // a new file: never through a link
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return null; }
      }
      return null;
    } catch { return null; }
  };
}

function safeReal(p: string): string { try { return fs.realpathSync(p); } catch { return p; } }

// One descriptor from start to end: O_NOFOLLOW, its own real path inside one of `roots`, regular, size, raster.
export function readChecked(file: string, roots: string[]): { bytes: Buffer; mime: string; real: string } | null {
  let fd: number | null = null;
  try {
    const okRoots = roots.map(r => { try { return fs.realpathSync(r); } catch { return null; } }).filter((r): r is string => !!r);
    if (process.platform !== 'linux' && fs.lstatSync(file).isSymbolicLink()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const real = process.platform === 'linux' ? fs.readlinkSync(`/proc/self/fd/${fd}`) : fs.realpathSync(file);
    if (!okRoots.some(r => insideDir(real, r) && real !== r)) return null;
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 8 || st.size > IMAGE_MAX) return null;
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) { const k = fs.readSync(fd, bytes, got, st.size - got, got); if (k <= 0) break; got += k; }
    if (got !== st.size) return null;
    const mime = mimeOf(bytes);
    return mime ? { bytes, mime, real } : null;
  } catch { return null; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}

// an image attachment is read through one checked descriptor: the last part may not be a link,
// the open file must really lie inside the turn's folder (by the descriptor's own path, so a link in a
// parent folder does not help either), be a regular file of at most 20 MB, and be a raster image by its
// bytes. The bytes come from that same descriptor. Anything else: null, and the adapter only names the file.
// The runner may hand in its own opener with the same shape (files.ts); this one is the fallback.
export type ImageOpener = (file: string, cwd: string) => { bytes: Buffer; mime: string } | null;
export const IMAGE_MAX = 20 * 1024 * 1024;

function mimeOf(b: Buffer): string | null {
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export const openImageChecked: ImageOpener = (file, cwd) => {
  const got = readChecked(file, [cwd]);
  return got ? { bytes: got.bytes, mime: got.mime } : null;
};
