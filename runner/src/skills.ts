// Skills: one library per category in $AIWS_HOME/data/skills/<name>/ (a folder with a SKILL.md), shared by
// Claude, ChatGPT and Gemini. Written here, imported from a zip, or from a public GitHub repository or a
// folder in one (fetched over HTTPS from GitHub's own hosts, pinned to the commit that was fetched).
// An imported skill is off until enabled; one updated from its source goes back to off.
//
// Archives are read by our own zip reader, which refuses: absolute names, "..", backslashes, control
// characters, links, devices and other special files, encryption, zip64, duplicates, and bombs (limits on
// the number of files, their sizes, the total and the compression ratio; sizes are checked against what
// really comes out, and every file's CRC). Nothing is ever extracted outside a fresh staging folder.
//
// For a turn: a folder with copies of only the enabled skills (never links), shared by the turns until
// the library changes; the adapters mount it read-only where each CLI looks.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import type { Skill } from './contract.ts';
import { ApiError } from './files.ts';
import { safeFetch } from './mcp-oauth.ts';
import type { NetPolicy } from './mcp-oauth.ts';
import type { Store } from './store.ts';

export const SKILL_NAME = /^[a-z0-9-]{1,64}$/;
export const LIMITS = {
  zipBytes: 50 * 1024 * 1024,      // the archive itself
  files: 2000,                     // entries
  fileBytes: 20 * 1024 * 1024,     // one file, uncompressed
  totalBytes: 100 * 1024 * 1024,   // everything, uncompressed
  ratio: 200,                      // uncompressed / compressed, per file over 64 KB and overall
  skillMdBytes: 256 * 1024,
  depth: 20,                       // folders; deeper is refused, never skipped
};
const SCRIPT_EXT = new Set(['sh', 'bash', 'zsh', 'fish', 'py', 'js', 'mjs', 'cjs', 'ts', 'rb', 'pl', 'php', 'ps1', 'psm1', 'bat', 'cmd', 'exe', 'com', 'jar', 'lua', 'go', 'r', 'swift', 'scpt', 'applescript', 'vbs', 'wsf', 'dll', 'so', 'dylib', 'bin', 'elf', 'appimage']);

const bad = (message: string) => new ApiError(400, 'bad_archive', message);

// ---- front matter -----------------------------------------------------------------------------
export function frontMatter(text: string): { name: string | null; description: string | null; problem: string | null } {
  const t = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!t.startsWith('---\n')) return { name: null, description: null, problem: 'SKILL.md does not start with front matter (--- name and description ---).' };
  const end = t.indexOf('\n---', 3);
  if (end < 0) return { name: null, description: null, problem: 'The front matter in SKILL.md is not closed with ---.' };
  const lines = t.slice(4, end).split('\n');
  const vals: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v === '|' || v === '>' || v === '|-' || v === '>-') {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      v = block.join(v.startsWith('|') ? '\n' : ' ');
    } else if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
      v = v.slice(1, -1);
    }
    vals[m[1].toLowerCase()] = v;
  }
  const name = vals.name?.trim() || null;
  const description = vals.description?.trim() || null;
  const missing = [!name && 'a name', !description && 'a description'].filter(Boolean);
  return { name, description, problem: missing.length ? `The front matter in SKILL.md has no ${missing.join(' and no ')}.` : null };
}

// ---- reading a zip ----------------------------------------------------------------------------
export interface ZipFile { path: string; data: Buffer; executable: boolean }

function cleanPath(raw: string): string {
  if (!raw || raw.length > 400) throw bad('A name in the archive is empty or too long.');
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) throw bad(`"${raw.replace(/[\u0000-\u001f]/g, '?')}" has a backslash or a control character.`);
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw bad(`"${raw}" is an absolute name.`);
  const parts = raw.split('/');
  if (parts[parts.length - 1] === '') parts.pop();
  for (const p of parts) if (p === '' || p === '.' || p === '..') throw bad(`"${raw}" leaves its folder.`);
  if (parts.length > LIMITS.depth + 2) throw bad(`"${raw}" lies deeper than ${LIMITS.depth} folders.`);
  return parts.join('/');
}

export function readZip(buf: Buffer, limits = LIMITS): ZipFile[] {
  if (buf.length > limits.zipBytes) throw new ApiError(413, 'too_large', 'The archive is larger than 50 MB.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad('That is not a zip archive.');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw bad('Zip64 archives are not read.');
  if (count > limits.files) throw bad(`The archive holds more than ${limits.files} entries.`);
  const out: ZipFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  let packed = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad('The archive is damaged.');
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw bad('Encrypted archives are not read.');
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw bad('Zip64 archives are not read.');
    const isDirName = rawName.endsWith('/');
    const path = cleanPath(rawName);
    const mode = madeBy === 3 ? ext >>> 16 : 0;
    const type = mode & 0o170000;
    if (type === 0o120000) throw bad(`"${path}" is a link; links are not taken in.`);
    if (type && type !== 0o100000 && type !== 0o040000) throw bad(`"${path}" is a device or another special file.`);
    const isDir = isDirName || type === 0o040000 || (madeBy !== 3 && (ext & 0x10) !== 0);
    const key = path.toLowerCase();
    if (seen.has(key)) throw bad(`"${path}" is in the archive twice.`);
    seen.add(key);
    if (isDir) continue;
    if (usize > limits.fileBytes) throw bad(`"${path}" is larger than ${limits.fileBytes / 1024 / 1024} MB.`);
    total += usize;
    packed += csize;
    if (total > limits.totalBytes) throw bad(`The archive unpacks to more than ${limits.totalBytes / 1024 / 1024} MB.`);
    if (usize > 65536 && usize / Math.max(1, csize) > limits.ratio) throw bad(`"${path}" is packed suspiciously tightly (a zip bomb?).`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad('The archive is damaged.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (raw.length !== csize) throw bad('The archive is damaged.');
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(1, usize) }); } catch { throw bad(`"${path}" does not unpack to the size it claims (a zip bomb?).`); }
    } else throw bad(`"${path}" uses a compression method that is not read (${method}).`);
    if (data.length !== usize) throw bad(`"${path}" does not unpack to the size it claims.`);
    if ((crc32(data) >>> 0) !== crc) throw bad(`"${path}" is damaged (checksum).`);
    out.push({ path, data, executable: (mode & 0o111) !== 0 });
  }
  if (total > 1024 * 1024 && total / Math.max(1, packed) > limits.ratio) throw bad('The archive is packed suspiciously tightly (a zip bomb?).');
  return out;
}

// Skills in a set of files: each shallowest folder holding a SKILL.md (or the root itself).
export function findSkills(files: ZipFile[]): { name: string; folder: string; files: ZipFile[] }[] {
  const dirs = files.filter((f) => f.path === 'SKILL.md' || f.path.endsWith('/SKILL.md')).map((f) => f.path.slice(0, -'SKILL.md'.length).replace(/\/$/, ''));
  const roots = dirs.filter((d) => !dirs.some((o) => o !== d && (o === '' || d.startsWith(o + '/')))).sort();
  return roots.map((folder) => {
    const inside = files.filter((f) => folder === '' || f.path.startsWith(folder + '/'))
      .map((f) => ({ ...f, path: folder === '' ? f.path : f.path.slice(folder.length + 1) }));
    let name = folder.split('/').pop() ?? '';
    if (!name) name = frontMatter(inside.find((f) => f.path === 'SKILL.md')!.data.toString('utf8')).name ?? '';
    return { name, folder, files: inside };
  });
}

// ---- the library ------------------------------------------------------------------------------
export interface SkillsOptions {
  store: Store;
  home: string;
  policy: NetPolicy;
  github?: { web: string; api: string; codeload: string }; // tests point these at a fake
  now?: () => number;
}

const GITHUB = { web: 'https://github.com', api: 'https://api.github.com', codeload: 'https://codeload.github.com' };

export class Skills {
  o: SkillsOptions;
  store: Store;
  dir: string;
  liveDir: string;
  stageDir: string;
  now: () => number;
  github: { web: string; api: string; codeload: string };
  private live: { key: string; dir: string | null } | null = null;

  constructor(o: SkillsOptions) {
    this.o = o;
    this.store = o.store;
    this.now = o.now ?? Date.now;
    this.github = o.github ?? GITHUB;
    this.dir = join(o.home, 'data', 'skills');
    this.liveDir = join(o.home, 'data', 'skills-live');
    this.stageDir = join(o.home, 'data', 'skills-stage');
    for (const d of [this.dir, this.liveDir, this.stageDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
    rmSync(this.stageDir, { recursive: true, force: true });
    mkdirSync(this.stageDir, { mode: 0o700 });
  }

  private folder(name: string): string {
    if (!SKILL_NAME.test(name) || name === 'import') throw new ApiError(400, 'bad_name', 'Skill names are 1 to 64 of a-z, 0-9 and "-".');
    return join(this.dir, name);
  }

  // The full manifest from the installed bytes, every file at every depth: nothing is skipped; a
  // tree that is too deep, a link or a special file is a problem, never a hidden part.
  manifest(name: string): { files: { path: string; size: number; script: boolean; sha256: string }[]; problem: string | null } {
    const base = join(this.dir, name);
    const files: { path: string; size: number; script: boolean; sha256: string }[] = [];
    let problem: string | null = null;
    const walk = (dir: string, rel: string, depth: number) => {
      if (depth > LIMITS.depth) { problem ??= `"${rel}" lies deeper than ${LIMITS.depth} folders.`; return; }
      for (const n of readdirSync(dir).sort()) {
        const p = join(dir, n);
        const r = rel ? `${rel}/${n}` : n;
        const st = lstatSync(p);
        if (st.isSymbolicLink()) { problem ??= `"${r}" is a link.`; continue; }
        if (st.isDirectory()) { walk(p, r, depth + 1); continue; }
        if (!st.isFile()) { problem ??= `"${r}" is a special file.`; continue; }
        const data = readFileSync(p);
        const ext = n.includes('.') ? n.split('.').pop()!.toLowerCase() : '';
        const head = data.subarray(0, 4);
        const script = (st.mode & 0o111) !== 0 || SCRIPT_EXT.has(ext) || head.subarray(0, 2).toString() === '#!' || head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
        files.push({ path: r, size: st.size, script, sha256: createHash('sha256').update(data).digest('hex') });
      }
    };
    if (existsSync(base)) walk(base, '', 0);
    return { files, problem };
  }

  // Reads what is on disk: the manifest, its version, and why it cannot be used.
  private describe(name: string): Skill {
    const row = this.store.getSkill(name);
    const base = join(this.dir, name);
    const m = this.manifest(name);
    let problem = m.problem;
    const version = createHash('sha256').update(JSON.stringify(m.files.map((f) => [f.path, f.size, f.sha256, f.script]))).digest('hex').slice(0, 32);
    let description = '';
    if (existsSync(base)) {
      const md = join(base, 'SKILL.md');
      if (!existsSync(md)) problem ??= 'There is no SKILL.md.';
      else {
        const fm = frontMatter(readFileSync(md, 'utf8'));
        description = fm.description ?? '';
        if (fm.problem) problem ??= fm.problem;
        else if (fm.name !== name) problem ??= `The front matter names it "${fm.name}", but the skill is called "${name}".`;
      }
    } else problem = 'Its folder is missing.';
    // A skill written here is the owner's own; any other is used only in the version the owner looked at.
    const reviewed = row?.source === 'written here' || row?.reviewedVersion === version;
    return {
      name, description, enabled: !!row?.enabled && !problem && reviewed, source: row?.source ?? null, version, reviewed,
      files: m.files.length, size: m.files.reduce((n, f) => n + f.size, 0), hasScripts: m.files.some((f) => f.script),
      updatedAt: row?.updatedAt ?? 0, problem,
    };
  }

  list(): { skills: Skill[] } {
    const names = new Set([...this.store.listSkills().map((s) => s.name), ...readdirSync(this.dir).filter((n) => SKILL_NAME.test(n))]);
    return { skills: [...names].sort().map((n) => this.describe(n)) };
  }

  get(name: string): { skill: Skill; text: string; manifest: { path: string; size: number; script: boolean }[] } {
    const f = this.folder(name);
    if (!existsSync(f)) throw new ApiError(404, 'not_found', 'No such skill.');
    const md = join(f, 'SKILL.md');
    const manifest = this.manifest(name).files.map(({ path, size, script }) => ({ path, size, script }));
    return { skill: this.describe(name), text: existsSync(md) ? readFileSync(md, 'utf8') : '', manifest };
  }

  // One file of a skill, for looking at it: text up to 256 KB, else only its size.
  file(name: string, path: unknown): { text: string | null; size: number } {
    this.folder(name);
    const entry = typeof path === 'string' ? this.manifest(name).files.find((f) => f.path === path) : undefined;
    if (!entry) throw new ApiError(404, 'not_found', 'No such file in this skill.');
    const p = join(this.dir, name, ...entry.path.split('/'));
    if (lstatSync(p).isSymbolicLink() || entry.size > LIMITS.skillMdBytes) return { text: null, size: entry.size };
    const data = readFileSync(p);
    if (data.includes(0)) return { text: null, size: entry.size };
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), size: entry.size }; } catch { return { text: null, size: entry.size }; }
  }

  put(name: string, body: any): Skill {
    const f = this.folder(name);
    if (!body || typeof body !== 'object') throw new ApiError(400, 'bad_request', 'Send {enabled} or {text}.');
    if (typeof body.text === 'string') {
      if (Buffer.byteLength(body.text) > LIMITS.skillMdBytes) throw new ApiError(413, 'too_large', 'SKILL.md can be at most 256 KB.');
      const fm = frontMatter(body.text);
      if (fm.problem) throw new ApiError(400, 'bad_skill', fm.problem);
      if (fm.name !== name) throw new ApiError(400, 'bad_skill', `The front matter names it "${fm.name}"; it must be "${name}".`);
      const isNew = !existsSync(f);
      mkdirSync(f, { recursive: true, mode: 0o755 });
      const tmp = join(f, `.SKILL.md.${randomUUID()}`);
      writeFileSync(tmp, body.text.toWellFormed(), { mode: 0o644, flag: 'wx' });
      renameSync(tmp, join(f, 'SKILL.md'));
      const row = this.store.getSkill(name);
      this.store.putSkill({
        name, enabled: isNew ? false : !!row?.enabled, source: isNew ? 'written here' : row?.source ?? 'written here', updatedAt: this.now(),
        reviewedVersion: row?.reviewedVersion ?? null,
      });
      this.changed();
      return this.describe(name);
    }
    if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad_request', 'Send {enabled} or {text}.');
    if (!existsSync(f)) throw new ApiError(404, 'not_found', 'No such skill.');
    const d = this.describe(name);
    const row = this.store.getSkill(name);
    let reviewedVersion = row?.reviewedVersion ?? null;
    if (body.enabled) {
      if (d.problem) throw new ApiError(409, 'problem', `It cannot be switched on: ${d.problem}`);
      if (row?.source !== 'written here') {
        // An imported skill is switched on only in the version the owner looked at.
        if (typeof body.version !== 'string') throw Object.assign(new ApiError(428, 'review', 'Look at what is in it first, then switch it on with that version.'), { extra: { version: d.version } });
        if (body.version !== d.version) throw Object.assign(new ApiError(409, 'changed', 'It changed since you looked at it. Look again.'), { extra: { version: d.version } });
        reviewedVersion = d.version;
      }
    }
    this.store.putSkill({ name, enabled: body.enabled, source: row?.source ?? null, updatedAt: row?.updatedAt ?? this.now(), reviewedVersion });
    this.changed();
    return this.describe(name);
  }

  remove(name: string): void {
    const f = this.folder(name);
    if (!existsSync(f) && !this.store.getSkill(name)) throw new ApiError(404, 'not_found', 'No such skill.');
    rmSync(f, { recursive: true, force: true });
    this.store.deleteSkill(name);
    this.changed();
  }

  // A replaced skill goes to the trash, where it can be restored.
  private toTrash(name: string): void {
    const t = { id: randomUUID(), name, from: 'skills', kind: 'folder' as const, size: this.describe(name).size, deletedAt: this.now() };
    renameSync(join(this.dir, name), join(this.o.home, 'data', 'trash', t.id));
    this.store.insertTrash(t);
    this.store.deleteSkill(name);
  }

  // Restoring never overwrites: a taken name gets "-2", "-3", …; it comes back off and unreviewed.
  restoreFromTrash(t: { id: string; name: string }, trashPath: string): { name: string } {
    let name = t.name;
    for (let i = 2; existsSync(join(this.dir, name)) || this.store.getSkill(name); i++) name = `${t.name.slice(0, 60)}-${i}`;
    renameSync(trashPath, join(this.dir, name));
    this.store.putSkill({ name, enabled: false, source: 'restored', updatedAt: this.now(), reviewedVersion: null });
    this.changed();
    return { name };
  }

  // ---- import ---------------------------------------------------------------------------------
  // All skills of an archive go in, or none. A name that exists is a conflict: nothing changes unless the
  // owner named it in `replace`, and then the old one goes to the trash. New ones are off.
  private install(files: ZipFile[], source: (folder: string) => string, replace: string[] = []): { skills: Skill[] } {
    const found = findSkills(files);
    if (!found.length) throw bad('There is no SKILL.md in it.');
    for (const s of found) if (!SKILL_NAME.test(s.name) || s.name === 'import') throw bad(`"${s.name || '(no name)'}" is not a skill name: use 1 to 64 of a-z, 0-9 and "-".`);
    const names = found.map((s) => s.name);
    if (new Set(names).size !== names.length) throw bad('Two skills in it have the same name.');
    const conflicts = names.filter((n) => (existsSync(join(this.dir, n)) || this.store.getSkill(n)) && !replace.includes(n));
    if (conflicts.length) {
      throw Object.assign(new ApiError(409, 'conflicts', `Already in the library: ${conflicts.join(', ')}. Nothing was changed.`), { extra: { conflicts } });
    }
    const stage = join(this.stageDir, randomUUID());
    try {
      for (const s of found) {
        const root = join(stage, s.name);
        mkdirSync(root, { recursive: true, mode: 0o755 });
        for (const f of s.files) {
          const parts = f.path.split('/');
          let dir = root;
          for (const part of parts.slice(0, -1)) { dir = join(dir, part); mkdirSync(dir, { recursive: true, mode: 0o755 }); }
          const target = join(dir, parts[parts.length - 1]);
          writeFileSync(target, f.data, { flag: 'wx', mode: f.executable ? 0o755 : 0o644 });
          chmodSync(target, f.executable ? 0o755 : 0o644);
        }
      }
      for (const s of found) {
        const dest = join(this.dir, s.name);
        if (existsSync(dest)) this.toTrash(s.name);
        renameSync(join(stage, s.name), dest);
        this.store.putSkill({ name: s.name, enabled: false, source: source(s.folder), updatedAt: this.now(), reviewedVersion: null });
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
      this.changed();
    }
    return { skills: names.map((n) => this.describe(n)) };
  }

  importZip(buf: Buffer, replace: string[] = []): { skills: Skill[] } {
    return this.install(readZip(buf), () => 'upload', replace);
  }

  // https://github.com/<owner>/<repo>[/tree/<ref>[/<folder>]]: the ref is resolved to a commit first, and
  // exactly that commit is fetched from codeload.github.com.
  async importGithub(raw: unknown, replace: string[] = []): Promise<{ skills: Skill[] }> {
    if (typeof raw !== 'string' || raw.length > 500) throw new ApiError(400, 'bad_url', 'Send the link to a public GitHub repository or a folder in one.');
    let u: URL;
    try { u = new URL(raw); } catch { throw new ApiError(400, 'bad_url', 'That is not a link.'); }
    const web = new URL(this.github.web);
    if (u.origin !== web.origin || u.username || u.password) throw new ApiError(400, 'bad_url', 'Only links to github.com are taken.');
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const seg = /^[A-Za-z0-9_.-]{1,100}$/;
    const [owner, repoRaw, kind, ref, ...rest] = parts;
    const repo = repoRaw?.replace(/\.git$/, '');
    if (!owner || !repo || !seg.test(owner) || !seg.test(repo) || owner.startsWith('.') || repo.startsWith('.')) throw new ApiError(400, 'bad_url', 'That is not a GitHub repository link.');
    if (kind !== undefined && kind !== 'tree') throw new ApiError(400, 'bad_url', 'Link to the repository or to a folder in it (…/tree/<branch>/<folder>).');
    if (ref !== undefined && !/^[A-Za-z0-9_.\-]{1,100}$/.test(ref)) throw new ApiError(400, 'bad_url', 'That branch or tag name is not taken.');
    for (const p of rest) if (p === '..' || p === '.' || /[\\\u0000-\u001f]/.test(p)) throw new ApiError(400, 'bad_url', 'That folder name is not taken.');
    const sub = rest.join('/');
    const sha = await this.resolveCommit(owner, repo, ref ?? 'HEAD');
    const r = await safeFetch(`${this.github.codeload}/${owner}/${repo}/zip/${sha}`, { maxBytes: LIMITS.zipBytes, timeoutMs: 60_000 }, this.o.policy);
    if (r.status !== 200) throw new ApiError(502, 'github', `GitHub answered ${r.status} for the archive.`);
    // codeload's archive has one top folder, "<repo>-<sha>/": drop it, then keep only the folder asked for.
    const all = readZip(r.body);
    const files = all.map((f) => ({ ...f, path: f.path.split('/').slice(1).join('/') })).filter((f) => f.path)
      .filter((f) => !sub || f.path.startsWith(sub + '/'))
      .map((f) => ({ ...f, path: sub ? f.path.slice(sub.length + 1) : f.path }));
    if (!files.length) throw new ApiError(404, 'not_found', 'That folder is not in the repository.');
    const base = `${this.github.web}/${owner}/${repo}/tree/${sha}`;
    return this.install(files, (folder) => [base, sub, folder].filter(Boolean).join('/'), replace);
  }

  private async resolveCommit(owner: string, repo: string, ref: string): Promise<string> {
    const r = await safeFetch(`${this.github.api}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`, {
      headers: { accept: 'application/vnd.github.sha' }, maxBytes: 1024, timeoutMs: 15_000,
    }, this.o.policy);
    const sha = r.body.toString('utf8').trim();
    if (r.status === 404 || r.status === 422) throw new ApiError(404, 'not_found', 'That repository or branch was not found, or it is not public.');
    if (r.status !== 200 || !/^[0-9a-f]{40}$/.test(sha)) throw new ApiError(502, 'github', `GitHub answered ${r.status} for the commit.`);
    return sha;
  }

  // ---- for turns ------------------------------------------------------------------------------
  private changed(): void { this.live = null; }

  // A folder with copies of only the enabled, usable skills; null when none is on.
  forTurn(): string | null {
    const on = this.list().skills.filter((s) => s.enabled);
    const key = JSON.stringify(on.map((s) => [s.name, s.version]));
    if (this.live?.key === key && (this.live.dir === null || existsSync(this.live.dir))) return this.live.dir;
    if (!on.length) { this.live = { key, dir: null }; return null; }
    const dir = join(this.liveDir, `${this.now()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { mode: 0o755 });
    for (const s of on) {
      // verbatimSymlinks + the check in describe(): a link would have kept the skill off anyway.
      cpSync(join(this.dir, s.name), join(dir, s.name), { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false,
        filter: (src) => !lstatSync(src).isSymbolicLink() });
    }
    // Earlier folders stay a while for turns still using them; old ones go.
    const old = readdirSync(this.liveDir).sort().slice(0, -5);
    for (const n of old) if (join(this.liveDir, n) !== dir) rmSync(join(this.liveDir, n), { recursive: true, force: true });
    this.live = { key, dir };
    return dir;
  }
}
