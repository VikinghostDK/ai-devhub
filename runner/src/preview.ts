// The files behind a page preview (/preview/<token>/ on the site). The folder comes from the site; that the
// answer stays inside it is decided here, whatever the site asks for:
// - the folder is a project or conversation folder or one inside it, reached through no link;
// - a file is opened first, and where it really is gets checked from its descriptor: a link may point to
//   another place in the same folder, never out of it;
// - hidden names and names that look like secrets do not exist here, by the asked and by the real name.
import { closeSync } from 'node:fs';
import { sep } from 'node:path';
import { isSecretName } from './changes.ts';
import { ApiError } from './files.ts';
import type { Dir, Files, OpenedFile } from './files.ts';

const WIN = process.platform === 'win32';
const nothing = () => new ApiError(404, 'not_found', 'Not found.');
// What a path that leads nowhere can fail with; anything else is a real fault.
const NOWHERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EISDIR', 'ENAMETOOLONG', 'ENXIO', 'not_file']);

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json', geojson: 'application/geo+json',
  xml: 'application/xml; charset=utf-8', svg: 'image/svg+xml; charset=utf-8', wasm: 'application/wasm', pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', vtt: 'text/vtt; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
  gltf: 'model/gltf+json', glb: 'model/gltf-binary',
};

// By the name alone: what the file holds never decides.
export function previewType(name: string): string {
  const file = name.slice(name.lastIndexOf('/') + 1);
  const dot = file.lastIndexOf('.');
  const ext = dot > 0 ? file.slice(dot + 1).toLowerCase() : '';
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : 'application/octet-stream';
}

function servable(part: string, last: boolean): boolean {
  if (!part || part.startsWith('.') || /[\u0000-\u001f\u007f\\/]/.test(part)) return false;
  return !isSecretName(part, true) && !(last && isSecretName(part, false));
}

function openRoot(files: Files, raw: unknown): Dir {
  let d: Dir | null = null;
  try {
    const parts = files.parse(raw);
    // The project's or conversation's own name may be anything but hidden; what lies below follows the rules.
    if (parts.length < 2 || parts[1].startsWith('.') || !parts.slice(2).every((p) => servable(p, false))) throw nothing();
    d = files.openDir(parts);
    const same = WIN ? d.rel.toLowerCase() === parts.join('/').toLowerCase() : d.rel === parts.join('/');
    if (!same) throw nothing(); // a link on the way: its target is some other folder
    return d;
  } catch (err) {
    files.close(d);
    if (err instanceof ApiError || NOWHERE.has(String((err as NodeJS.ErrnoException)?.code))) throw nothing();
    throw err;
  }
}

// Before a preview is made: the folder exists and may be shown. Its /fs path.
export function previewFolder(files: Files, raw: unknown): string {
  const d = openRoot(files, raw);
  try { return d.rel; } finally { files.close(d); }
}

function openInside(files: Files, root: Dir, parts: string[]): OpenedFile | null {
  let f: OpenedFile;
  try {
    f = files.openIn(root, parts.join('/'), true);
  } catch (err) {
    if (err instanceof ApiError && err.code !== 'not_file') throw nothing();
    if (NOWHERE.has(String((err as NodeJS.ErrnoException)?.code))) return null;
    throw err;
  }
  const base = root.real + sep;
  const inside = WIN ? f.real.toLowerCase().startsWith(base.toLowerCase()) : f.real.startsWith(base);
  const real = inside ? f.real.slice(base.length).split(sep) : [];
  // " (deleted)": Linux says so of a name replaced since it was opened, and that is no longer the name to judge.
  if (!inside || !real.every((p, i) => servable(p, i === real.length - 1)) || f.real.endsWith(' (deleted)')) {
    closeSync(f.fd);
    throw nothing();
  }
  return f;
}

// path is relative to the folder. A folder answers its index.html; asked for without the "/" at the end
// it gives 'slash' instead, so that the page's own relative addresses work.
export function openPreview(files: Files, rootRaw: unknown, pathRaw: unknown): OpenedFile | 'slash' {
  const path = pathRaw === null || pathRaw === undefined ? '' : pathRaw;
  if (typeof path !== 'string' || path.length > 4096) throw nothing();
  const folder = path === '' || path.endsWith('/');
  const parts = path === '' ? [] : (folder ? path.slice(0, -1) : path).split('/');
  if (!parts.every((p, i) => servable(p, i === parts.length - 1))) throw nothing();
  const root = openRoot(files, rootRaw);
  try {
    if (!folder) {
      const f = openInside(files, root, parts);
      if (f) return f;
    }
    const index = openInside(files, root, [...parts, 'index.html']);
    if (!index) throw nothing();
    if (folder) return index;
    closeSync(index.fd);
    return 'slash';
  } finally { files.close(root); }
}
