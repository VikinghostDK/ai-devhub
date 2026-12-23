// The workspace beside the chat: every rule, without DOM (looks: app/js/workspaceview.js). The folder tree,
// which page to preview and when to load it again, the commands in Output, and what this device remembers.

export const TABS = ['files', 'changes', 'preview', 'output'];
/** Pixels. From BESIDE the panel stands beside the chat, below it covers the chat. */
export const BESIDE = 1100, CHAT_MIN = 420, PANEL_MIN = 360;

// ---- What this device remembers ------------------------------------------------------------------------
const KEY = 'aiws:workspace', INTERNET = 'aiws:workspace:internet', MAX_REMEMBERED = 200;

/** open, width (null: never chosen) and tab; and the folders whose pages may use the internet. */
export function createSettings(storage) {
  const read = (key) => { try { return JSON.parse(storage?.getItem(key) || 'null'); } catch { return null; } };
  const write = (key, value) => { try { storage?.setItem(key, JSON.stringify(value)); } catch { /* full or off: only this visit */ } };
  const raw = read(KEY) || {};
  const state = { open: raw.open === true, width: Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : null, tab: TABS.includes(raw.tab) ? raw.tab : 'files' };
  const list = read(INTERNET);
  let allowed = Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  return {
    state,
    set(patch) { Object.assign(state, patch); write(KEY, state); },
    internet: (folder) => allowed.includes(folder),
    setInternet(folder, on) {
      allowed = allowed.filter((x) => x !== folder);
      if (on) allowed = [...allowed, folder].slice(-MAX_REMEMBERED);
      write(INTERNET, allowed);
    },
  };
}

/** How wide the panel may be and is, in a chat area of `room` pixels. Without a choice: a little under half. */
export function panelWidth(wanted, room) {
  const max = Math.max(PANEL_MIN, Math.floor(room - CHAT_MIN));
  return { min: PANEL_MIN, max, now: Math.min(max, Math.max(PANEL_MIN, Math.round(wanted ?? room * 0.46))) };
}

// ---- The folder tree --------------------------------------------------------------------------------------
const isFolder = (e) => e.kind === 'folder';
export const sorted = (entries) => [...entries].sort((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || a.name.localeCompare(b.name, undefined, { numeric: true }));

/**
 * The state of the tree under one folder. A folder is read when it is opened: ask(path) gives the turn, and
 * got() or failed() with an older turn, or from before a reset, changes nothing.
 */
export function createTree() {
  let root = null, folders = new Map(), open = new Set(), turns = 0;
  function reset(path) { root = path; folders = new Map(); open = new Set(); }
  function ask(path) {
    const f = folders.get(path) || { entries: null, error: '' };
    folders.set(path, { ...f, turn: ++turns, loading: true, error: f.entries ? f.error : '' });
    return turns;
  }
  const current = (path, turn) => folders.get(path)?.turn === turn;
  function got(path, turn, entries) {
    if (!current(path, turn)) return false;
    const list = sorted(Array.isArray(entries) ? entries : []);
    folders.set(path, { turn, loading: false, error: '', entries: list });
    // A folder that is gone takes what was known below it along.
    const here = new Set(list.filter(isFolder).map((e) => e.path)), depth = path.length + 1;
    const gone = (p) => p.startsWith(path + '/') && !here.has(p.includes('/', depth) ? p.slice(0, p.indexOf('/', depth)) : p);
    for (const p of [...folders.keys()]) if (gone(p)) folders.delete(p);
    for (const p of [...open]) if (gone(p)) open.delete(p);
    return true;
  }
  function failed(path, turn, message) {
    if (!current(path, turn)) return false;
    const f = folders.get(path);
    folders.set(path, { ...f, loading: false, error: message || 'This folder could not be read.' });
    return true;
  }
  /** Opens or closes a folder; true when it must be read now. */
  function toggle(path, on = !open.has(path)) {
    if (!on) { open.delete(path); return false; }
    open.add(path);
    const f = folders.get(path);
    return !f || (!f.entries && !f.loading);
  }
  /** Opens every folder above `path` (and `path` itself when it is a folder). Gives those that must be read. */
  function reveal(path, folder = false) {
    const need = [];
    if (root === null || !path.startsWith(root + '/')) return need;
    const parts = path.slice(root.length + 1).split('/');
    for (let i = 1; i < parts.length + (folder ? 1 : 0); i++) {
      const p = root + '/' + parts.slice(0, i).join('/');
      if (toggle(p, true)) need.push(p);
    }
    return need;
  }
  /** The visible rows, top to bottom: an entry, or a note { state: loading | empty | error } under its folder. */
  function rows() {
    const out = [];
    const walk = (path, level) => {
      const f = folders.get(path);
      const note = (state, text) => out.push({ key: path + '\n' + state, note: state, text, level, folder: path });
      if (!f?.entries) { if (f?.error) note('error', f.error); else note('loading', 'Loading…'); return; }
      if (!f.entries.length && level > 1) note('empty', 'Empty folder');
      f.entries.forEach((entry, i) => {
        const on = isFolder(entry) ? open.has(entry.path) : null;
        out.push({ key: entry.path, entry, level, pos: i + 1, size: f.entries.length, open: on, parent: level > 1 ? path : null });
        if (on) walk(entry.path, level + 1);
      });
    };
    if (root !== null) walk(root, 1);
    return out;
  }
  return {
    reset, ask, got, failed, toggle, reveal, rows,
    folder: (path) => folders.get(path) || null,
    /** What to read again: the root and every open folder that was read. */
    shown: () => (root === null ? [] : [root, ...[...open].filter((p) => folders.has(p))]),
  };
}

/** Rows the keyboard can stand on: entries, and an error, which can be tried again. */
export const reachable = (rows) => rows.filter((r) => r.entry || r.note === 'error');

/** What a key does in a tree with the focus on `key`: { focus }, { open }, { close }, { go } or null. */
export function treeKey(rows, key, pressed) {
  const list = reachable(rows), i = list.findIndex((r) => r.key === key), row = list[i];
  if (!list.length) return null;
  const focus = (r) => (r ? { focus: r.key } : null);
  switch (pressed) {
    case 'ArrowDown': return focus(list[Math.min(list.length - 1, i + 1)]);
    case 'ArrowUp': return focus(list[Math.max(0, i - 1)]);
    case 'Home': return focus(list[0]);
    case 'End': return focus(list.at(-1));
    case 'Enter': case ' ': return row ? { go: row.key } : null;
    case 'ArrowRight':
      if (!row?.entry || row.open === null || row.open === undefined) return null;
      return row.open ? (list[i + 1]?.level > row.level ? focus(list[i + 1]) : null) : { open: row.key };
    case 'ArrowLeft':
      if (row?.open) return { close: row.key };
      return row?.parent ? { focus: row.parent } : row?.note && row.level > 1 ? { focus: row.folder } : null;
  }
  // A letter goes to the next name that begins with it.
  if (typeof pressed !== 'string' || [...pressed].length !== 1) return null;
  const letter = pressed.toLowerCase();
  return focus([...list.slice(i + 1), ...list.slice(0, Math.max(0, i))].find((r) => r.entry?.name.toLowerCase().startsWith(letter)));
}

// ---- Preview ------------------------------------------------------------------------------------------------
/** Folders that usually hold a finished site: their pages count from there, not from the project. */
export const SITE_FOLDERS = ['dist', 'build', 'public', 'out'];
export const isPage = (name) => /\.html?$/i.test(name);

/** The page to begin with, or null. list(path): the entries of a folder in the project; '' is the project itself. */
export async function findPage(list) {
  const top = await list('');
  const index = (entries) => entries.some((e) => e.kind === 'file' && e.name === 'index.html');
  if (index(top)) return 'index.html';
  for (const name of SITE_FOLDERS) {
    if (!top.some((e) => isFolder(e) && e.name === name)) continue;
    if (index(await list(name))) return name + '/index.html';
  }
  return null;
}

/** What was typed in the address line as a path in the folder; null when it cannot be one. */
export function cleanPage(text) {
  let page = String(text ?? '').trim().replace(/^(\.?\/)+/, '');
  if (/[\\\x00-\x1f]/.test(page) || /^[a-z][a-z0-9+.-]*:/i.test(page)) return null;
  if (!page || page.endsWith('/')) page += 'index.html';
  if (page.split('/').some((x) => !x || x === '.' || x === '..')) return null;
  return page.split('/').at(-1).includes('.') ? page : page + '/index.html';
}

/** { base, rest }: the folder the preview covers, and the page in it. */
export function splitPage(page) {
  const i = page.indexOf('/');
  return i > 0 && SITE_FOLDERS.includes(page.slice(0, i)) ? { base: page.slice(0, i), rest: page.slice(i + 1) } : { base: '', rest: page };
}

/** The token of an address this site gave for a preview, or null: exactly /preview/<token>/ and nothing else. */
export function previewToken(url) {
  return (typeof url === 'string' && url.match(/^\/preview\/([A-Za-z0-9_-]{32,128})\/$/)?.[1]) || null;
}
export const pageAddress = (token, rest) => '/preview/' + token + '/' + rest.split('/').map(encodeURIComponent).join('/');

/** When a preview ends, in unix ms; 0 when that is not said, so it is asked for anew. */
export function endsAt(value) {
  if (typeof value === 'string') return Date.parse(value) || 0;
  return !Number.isFinite(value) ? 0 : value < 1e12 ? value * 1000 : value;
}
/** Whether a preview can still be used, with a minute to spare. */
export const alive = (preview, now = Date.now()) => !!preview && preview.expires - now > 60_000;

/**
 * When what is on show is out of date. answers(): the answers that changed files, null while that is unknown.
 * Those known when a conversation opens are not news; each later one counts once, however often it is seen.
 */
export function createNews() {
  let scope = null, known = null;
  return {
    answers(where, ids) {
      if (where !== scope) { scope = where; known = null; }
      if (!ids) return false;
      const first = !known, fresh = !first && ids.some((id) => !known.has(id));
      known = new Set([...(known || []), ...ids]);
      return fresh;
    },
    forget() { scope = known = null; },
  };
}

// ---- Output -------------------------------------------------------------------------------------------------
const CUT = /\n?\[\.\.\. (\d+) more bytes not kept\]$/;

/** The kept part of an output and how many bytes were left out (the runner says so in its last line). */
export function splitOutput(text) {
  const m = String(text ?? '').match(CUT);
  return m ? { text: text.slice(0, m.index), cut: Number(m[1]) } : { text: String(text ?? ''), cut: 0 };
}
export const isFailed = (c) => c.status === 'failed' || c.status === 'refused';

/** Every command of a conversation, newest last: { key, message, title, status, text, cut }. */
export function commands(messages) {
  return (messages || []).flatMap((message) => (message.tools || []).filter((t) => t.kind === 'command')
    .map((t) => ({ key: message.id + '\n' + t.id, message, title: t.title || 'Command', status: t.status, ...splitOutput(t.output) })));
}
/** The ones on show: all or only the failed, at most `limit` of the newest. */
export function shownCommands(list, { failed = false, limit = Infinity } = {}) {
  const chosen = failed ? list.filter(isFailed) : list;
  return { list: chosen.slice(Math.max(0, chosen.length - limit)), earlier: Math.max(0, chosen.length - limit) };
}
