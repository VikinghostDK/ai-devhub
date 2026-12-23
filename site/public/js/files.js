// The file manager's logic: browse, search, preview, edit text with the version check, upload files and
// whole folders with progress, download, rename, move, copy, trash and restore. No looks live here.
// It uses the workspace client (client.js) for the category, the CSRF token and sign-out handling.
// Contract: the /projects and /fs routes in runner/src/contract.ts.

export const MAX_PROJECT_UPLOAD = 2 * 1024 * 1024 * 1024;
// Cloudflare refuses request bodies over 100 MB on the owner's plan, so larger files go in pieces
// (/fs/upload/start, PUT /fs/upload/:id?offset=, finish), each continuing where the last one ended.
export const CHUNK_OVER = 90 * 1000 * 1000;
export const PIECE = 64 * 1024 * 1024;
const MAX_TRIES = 8;
const RASTER = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'];
const TEXT_NAME = /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|css|scss|less|html?|xml|svg|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|fish|ps1|bat|py|rb|php|pl|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|sql|lua|r|vue|svelte|log|csv|tsv|diff|patch|gitignore|gitattributes|dockerfile|makefile|lock)$/i;

export function parentOf(path) {
  const i = String(path).lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** How a file may be previewed: image (raster only), pdf, text (source, never rendered: HTML and SVG too) or none. */
export function previewKind(e) {
  if (!e || e.kind !== 'file') return 'none';
  const mime = String(e.mime || '').toLowerCase();
  if (RASTER.includes(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/') || /(json|xml|javascript|yaml|toml|svg|x-sh|sql)/.test(mime) || TEXT_NAME.test(e.name)) return 'text';
  return 'none';
}

export function createFileManager(client, env = {}) {
  const XHR = env.XMLHttpRequest || globalThis.XMLHttpRequest;
  const timers = env.timers || { setTimeout: (f, ms) => globalThis.setTimeout(f, ms), clearTimeout: (t) => globalThis.clearTimeout(t) };
  const state = {
    path: '', entries: [], loading: false,
    selected: [],                 // paths
    search: { q: '', entries: null, truncated: false },
    preview: null,                // { entry, kind, url?, text?, version?, truncated?, dirty?, conflict?, saving? }
    trash: null,                  // TrashEntry[] once loaded
    clipboard: null,              // { op: 'copy' | 'cut', paths }
    uploads: [],                  // { name, size, loaded, status: queued | uploading | done | failed | too_large, error }
    error: null,
  };
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(state); };
  const q = (params) => new URLSearchParams(params).toString();
  const url = (p, params) => client.categoryPath(p) + (params ? '?' + q(params) : '');
  // An upload's own address: the category it was queued in, never the one on screen now.
  const urlIn = (category, p, params) => `/api/${category}${p}` + (params ? '?' + q(params) : '');
  const shown = (entry) => client.state.category === entry.category && entry.folder === state.path;
  let searchTimer = null, generation = 0;
  const filesOf = new Map();   // upload entry -> its File, so a stopped upload can be resumed
  const sleep = (ms) => new Promise((r) => timers.setTimeout(r, ms));
  if (client.addBusyCheck) client.addBusyCheck(() => state.uploads.some((u) => u.status === 'uploading' || u.status === 'queued'));

  async function call(method, p, params, body) {
    try {
      state.error = null;
      return await client.api(method, url(p, params), body);
    } catch (e) {
      if (e.code !== 'signed_out') { state.error = { code: e.code || 'error', message: e.message, status: e.status }; changed(); }
      throw e;
    }
  }
  const quiet = (p) => p.catch(() => null);

  // ---- Browsing --------------------------------------------------------------------------------
  async function open(path = '') {
    const g = ++generation;
    state.loading = true; changed();
    try {
      const r = await call('GET', '/fs', { path });
      if (g !== generation) return;
      Object.assign(state, { path: r.path ?? path, entries: r.entries || [], selected: [] });
    } catch { /* state.error says why */ } finally { if (g === generation) { state.loading = false; changed(); } }
  }
  const refresh = () => open(state.path);
  const up = () => open(parentOf(state.path));

  function select(path, on) {
    const set = new Set(state.selected);
    if (on) set.add(path); else set.delete(path);
    state.selected = [...set]; changed();
  }
  function selectOnly(path) { state.selected = path ? [path] : []; changed(); }

  function search(text) {
    state.search = { ...state.search, q: String(text || '') };
    changed();
    if (searchTimer) timers.clearTimeout(searchTimer);
    if (!state.search.q) { state.search = { q: '', entries: null, truncated: false }; changed(); return; }
    searchTimer = timers.setTimeout(async () => {
      searchTimer = null;
      const asked = state.search.q;
      const r = await quiet(call('GET', '/fs/search', { q: asked, path: state.path }));
      if (r && state.search.q === asked) { state.search = { q: asked, entries: r.entries || [], truncated: !!r.truncated }; changed(); }
    }, 250);
  }
  function clearSearch() { state.search = { q: '', entries: null, truncated: false }; changed(); }

  // ---- Preview and text editing ----------------------------------------------------------------
  const fileUrl = (path, download = false) => url('/fs/file', { path, download: download ? '1' : '0' });
  const zipUrl = (path) => url('/fs/zip', { path });
  const downloadUrl = (e) => (e.kind === 'folder' ? zipUrl(e.path) : fileUrl(e.path, true));

  async function openPreview(e) {
    const kind = previewKind(e);
    if (kind === 'image' || kind === 'pdf') { state.preview = { entry: e, kind, url: fileUrl(e.path) }; changed(); return; }
    if (kind !== 'text') { state.preview = { entry: e, kind: 'none' }; changed(); return; }
    const mine = state.preview = { entry: e, kind: 'text', loading: true };
    changed();
    // A late answer never takes the place of a file opened since: a save would go to the wrong one.
    try {
      const r = await call('GET', '/fs/text', { path: e.path });
      if (state.preview !== mine) return;
      state.preview = { entry: e, kind: 'text', text: r.text, original: r.text, version: r.version, truncated: !!r.truncated, dirty: false, conflict: false };
    } catch (err) {
      if (state.preview !== mine) return;
      state.preview = { entry: e, kind: 'none', error: err.message };
    }
    changed();
  }

  function editText(text) {
    const p = state.preview;
    if (!p || p.kind !== 'text' || p.truncated) return;
    p.text = String(text); p.dirty = p.text !== p.original; changed();
  }

  /** Saves with the version it was read at. On 409 the own text stays and preview.conflict is set;
   *  reloadText() then shows the other version (the own edit is lost only if the owner chooses that). */
  async function saveText() {
    const p = state.preview;
    if (!p || p.kind !== 'text' || p.truncated) return false;
    p.saving = true; changed();
    try {
      const r = await client.api('PUT', url('/fs/text', { path: p.entry.path }), { text: p.text, version: p.version });
      Object.assign(p, { version: r.version, original: p.text, dirty: false, conflict: false });
      return true;
    } catch (e) {
      if (e.status === 409) p.conflict = true;
      else if (e.code !== 'signed_out') state.error = { code: e.code || 'error', message: e.message, status: e.status };
      return false;
    } finally { p.saving = false; changed(); }
  }
  async function reloadText() { if (state.preview) await openPreview(state.preview.entry); }
  function closePreview() { state.preview = null; changed(); }

  // ---- Changes ---------------------------------------------------------------------------------
  async function change(p, body, method = 'POST') {
    try { await call(method, p, null, body); return true; } catch { return false; } finally { await refresh(); }
  }
  const rename = (path, name) => change('/fs/move', { path, name: String(name) });
  const move = (paths, to) => change('/fs/move', { paths, to });
  const copy = (paths, to) => change('/fs/copy', { paths, to });
  const makeFolder = (name) => change('/fs/folder', { path: (state.path ? state.path + '/' : '') + String(name) });
  async function trash(paths) { const ok = await change('/fs/trash', { paths }); if (state.trash) await loadTrash(); return ok; }
  async function loadTrash() { const r = await quiet(call('GET', '/fs/trash')); state.trash = r ? r.entries || [] : state.trash; changed(); }
  async function restore(ids) { const ok = await change('/fs/restore', { ids }); await loadTrash(); return ok; }
  async function emptyTrash() { const ok = await change('/fs/trash', undefined, 'DELETE'); state.trash = []; changed(); return ok; }

  function cut(paths) { state.clipboard = { op: 'cut', paths: [...paths] }; changed(); }
  function copyToClipboard(paths) { state.clipboard = { op: 'copy', paths: [...paths] }; changed(); }
  async function paste() {
    const c = state.clipboard;
    if (!c) return false;
    const ok = c.op === 'cut' ? await move(c.paths, state.path) : await copy(c.paths, state.path);
    if (ok && c.op === 'cut') { state.clipboard = null; changed(); }
    return ok;
  }

  // Projects are the top folders of projects/: renaming or deleting one goes through the project routes,
  // so its conversations follow (client.js keeps the project list).
  async function renameProject(name, newName) { const p = await client.renameProject(name, newName); await refresh(); return p; }
  async function deleteProject(name) { const ok = await client.deleteProject(name); await refresh(); return ok; }
  const isProject = (e) => !!e && e.kind === 'folder' && /^projects\/[^/]+$/.test(e.path);

  // ---- Uploads ---------------------------------------------------------------------------------
  /** One request with upload progress. Resolves {status, data}; status 0 when the connection broke. */
  function xhr(method, u, body, headers, onProgress) {
    return new Promise((resolve) => {
      const x = new XHR();
      x.open(method, u);
      for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
      x.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(ev.loaded); };
      x.onload = () => { let data = null; try { data = JSON.parse(x.responseText); } catch { data = null; } resolve({ status: x.status, data }); };
      x.onerror = () => resolve({ status: 0, data: null });
      x.send(body);
    });
  }
  const errorOf = (r) => (r.data && r.data.error ? r.data.error.message : r.status === 413 ? 'Too large for the connection.' : `The server answered ${r.status}.`);

  async function sendWhole(file, folder, entry) {
    let repaired = false;
    for (;;) {
      const r = await xhr('POST', urlIn(entry.category, '/fs/upload', { path: folder }), file, {
        'X-CSRF-Token': client.state.csrf || '', 'X-Filename': encodeURIComponent(entry.name), 'Content-Type': file.type || 'application/octet-stream',
      }, (n) => { entry.loaded = n; changed(); });
      if (r.status >= 200 && r.status < 300) { entry.status = 'done'; entry.loaded = entry.size; entry.result = r.data; return; }
      if (r.status === 401 && client.whenSignedIn) { await quiet(client.api('GET', '/api/session')); await client.whenSignedIn(); continue; }
      // The CSRF token was replaced by another tab's renewal: the file was refused before any of it was
      // read (nginx asks PHP first and answers a bare 403), so the whole file goes once more with a fresh token.
      if (r.status === 403 && !repaired && (r.data === null || (r.data.error && r.data.error.code === 'csrf')) && client.refreshSession && await client.refreshSession()) { repaired = true; entry.loaded = 0; continue; }
      entry.status = 'failed';
      entry.error = r.status === 0 ? 'The upload broke off.' : errorOf(r);
      return;
    }
  }

  async function sendChunked(file, folder, entry) {
    if (!entry.uploadId) {
      try {
        const r = await client.api('POST', urlIn(entry.category, '/fs/upload/start'), { path: folder, name: entry.name, size: file.size });
        entry.uploadId = r.id; entry.offset = 0;
      } catch (e) { entry.status = 'failed'; entry.error = e.message; return; }
    }
    let tries = 0;
    while (entry.offset < file.size) {
      if (entry.cancelled) return;
      const end = Math.min(entry.offset + PIECE, file.size);
      const r = await xhr('PUT', urlIn(entry.category, '/fs/upload/' + encodeURIComponent(entry.uploadId), { offset: String(entry.offset) }), file.slice(entry.offset, end), {
        'X-CSRF-Token': client.state.csrf || '', 'Content-Type': 'application/octet-stream',
      }, (n) => { entry.loaded = entry.offset + n; changed(); });
      const told = r.data && (typeof r.data.offset === 'number' ? r.data.offset : r.data.error && typeof r.data.error.offset === 'number' ? r.data.error.offset : null);
      if (r.status === 200) { entry.offset = told ?? end; tries = 0; }
      else if (r.status === 409 && told !== null) { entry.offset = told; }      // the runner says where to go on
      else if (r.status === 401 && client.whenSignedIn) { await quiet(client.api('GET', '/api/session')); await client.whenSignedIn(); }
      else if (r.status === 0 || r.status >= 500 || r.status === 408 || r.status === 429) {
        if (++tries >= MAX_TRIES) {
          Object.assign(entry, { status: 'failed', resumable: true, error: 'The connection kept breaking. Resume to go on from where it stopped.' });
          changed();
          return;
        }
        await sleep(Math.min(30_000, 1000 * 2 ** (tries - 1)));
      } else { entry.status = 'failed'; entry.error = errorOf(r); return; }
      entry.loaded = entry.offset;
      changed();
    }
    try {
      entry.result = await client.api('POST', urlIn(entry.category, '/fs/upload/' + encodeURIComponent(entry.uploadId) + '/finish'), {});
      entry.status = 'done'; entry.loaded = entry.size; entry.resumable = false;
    } catch (e) { entry.status = 'failed'; entry.error = e.message; }
  }

  async function sendOne(file, folder, entry) {
    entry.status = 'uploading'; entry.error = null; changed();
    await (file.size > CHUNK_OVER ? sendChunked(file, folder, entry) : sendWhole(file, folder, entry));
    changed();
  }

  /** Uploads Files into the current folder (or `folder`). A folder upload's files carry
   *  webkitRelativePath ("site/css/a.css"); the runner recreates the folders. Nothing is overwritten. */
  async function upload(files, { folder = state.path } = {}) {
    // Category and folder are fixed here, for every file, piece, retry, finish and cancel.
    const category = client.state.category;
    const list = Array.from(files).map((f) => ({ file: f, entry: { name: f.webkitRelativePath || f.name, size: f.size, loaded: 0, status: 'queued', error: null, folder, category } }));
    state.uploads = [...state.uploads.filter((u) => u.status === 'uploading' || u.status === 'queued' || u.resumable), ...list.map((x) => x.entry)];
    changed();
    for (const { file, entry } of list) {
      filesOf.set(entry, file);
      if (file.size > MAX_PROJECT_UPLOAD) { entry.status = 'too_large'; entry.error = 'Files can be at most 2 GB.'; changed(); continue; }
      await sendOne(file, folder, entry);
    }
    if (client.state.category === category && folder === state.path) await refresh();
  }

  /** Goes on with a chunked upload that stopped (same page, same file), from the last confirmed piece. */
  async function resumeUpload(entry) {
    const file = filesOf.get(entry);
    if (!file || !entry.resumable) return;
    await sendOne(file, entry.folder, entry);
    if (shown(entry)) await refresh();
  }
  async function cancelUpload(entry) {
    entry.cancelled = true;
    if (entry.uploadId && entry.status !== 'done') await quiet(client.api('DELETE', urlIn(entry.category, '/fs/upload/' + encodeURIComponent(entry.uploadId))));
    Object.assign(entry, { status: 'cancelled', resumable: false });
    filesOf.delete(entry);
    changed();
  }
  function clearUploads() { state.uploads = state.uploads.filter((u) => u.status === 'uploading' || u.status === 'queued' || u.resumable); changed(); }

  return {
    state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    open, refresh, up, select, selectOnly, search, clearSearch,
    openPreview, editText, saveText, reloadText, closePreview,
    rename, move, copy, makeFolder, trash, loadTrash, restore, emptyTrash, cut, copyToClipboard, paste,
    renameProject, deleteProject, isProject,
    upload, resumeUpload, cancelUpload, clearUploads, fileUrl, zipUrl, downloadUrl,
    dismissError() { state.error = null; changed(); },
  };
}
