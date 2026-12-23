// The Files tab of the workspace: the folder as a tree, a filter by name, and one file at a time with the
// viewer and editor that Files uses too (fileviewer.js). Folders are read when they are opened. Tree rules:
// js/workspace.js. File names and contents are text nodes only.

const search = new URL(import.meta.url).search;
const [{ default: fileViewer, kind, download }, { default: diffView }] = await Promise.all([import('./fileviewer.js' + search), import('./diffview.js' + search)]);

/** panel: { place(), visible(), preview(page), saved(), visit(conversation) }, see workspaceview.js. */
export default function workspaceFiles(ctx, panel) {
  const { h, icon, folderMark, fill, bytes } = ctx.dom;
  const { client } = ctx;
  const rules = ctx.workspaceRules;
  const { typeIcon } = diffView(ctx);

  // Everything here belongs to the folder it was opened in, whatever the page shows by then.
  let place = null;             // { id, category, path, name }: the folder of this tab
  let stale = false;            // files changed while another tab was on show
  let held = false;             // unsaved edits keep the last folder on show although the chat moved on
  const api = (path, params) => client.api('GET', `/api/${place.category}${path}?` + new URLSearchParams(params));
  const fm = ctx.createFileManager({ ...client, state: client.state, categoryPath: (p) => `/api/${place ? place.category : client.state.category}${p}` });
  const viewer = fileViewer(ctx, { fm, editorId: 'wsEditor', numbers: true });
  client.addBusyCheck(viewer.dirty);          // no silent sign-in round trip over unsaved edits

  const btn = (label, symbol, cls, onclick, title) => h('button', { type: 'button', class: cls, onclick, title: title || null, 'aria-label': title || null }, symbol && icon(symbol, 16), label && h('span', { text: label }));

  // ---- The tree -------------------------------------------------------------------------------------------
  const tree = rules.createTree();
  const name = h('strong', { class: 'cut' });
  const again = btn('', 'restore', 'icon', () => { refresh(); say('Reading the folder again.'); }, 'Read the folder again');
  const inFiles = btn('Show in Files', 'folder', 'plain', () => ctx.files.navigate(place.path), 'Show in Files');
  const filter = h('input', { type: 'search', placeholder: 'Filter by name', 'aria-label': 'Filter files by name', autocomplete: 'off', spellcheck: 'false' });
  const box = h('div', { class: 'wsTree', role: 'tree' });
  const state = h('div', { class: 'wsState', hidden: true });
  const live = h('span', { class: 'visuallyHidden', role: 'status' });
  const browse = h('div', { class: 'wsBrowse' }, h('div', { class: 'wsRoot' }, folderMark(20), name, h('div', { class: 'space' }), again, inFiles),
    h('label', { class: 'search' }, icon('search', 16), filter), state, box);
  const file = h('div', { class: 'wsFile', hidden: true });
  const node = h('div', { class: 'wsFiles' }, browse, file, live);
  const say = (text) => { live.textContent = text; };

  let nodes = new Map(), active = null;
  let term = '', hits = null, hitError = '', hitsMore = false, filterTimer = null, filterTurn = 0;

  async function read(path) {
    const at = place, turn = tree.ask(path);
    let r, error;
    try { r = await api('/fs', { path }); } catch (e) { error = e; }
    if (at !== place) return;
    if (error) tree.failed(path, turn, error.status === 404 && path === at.path ? 'This folder is not there any more.' : error.message);
    else tree.got(path, turn, r?.entries);
    drawTree();
  }
  /** Reads again what is on show. all: an answer or an undo may have changed the open file, of whatever kind. */
  function refresh(all = false) {
    if (!place) return;
    if (held || !panel.visible()) { stale ||= all; return; }
    stale = false;
    for (const path of tree.shown()) void read(path);
    if (term) void find();
    drawTree();
    const n = viewer.entry();
    if (n && !viewer.editing() && (all || viewer.editable(n))) void openFile(n, { quiet: true });
  }

  async function find() {
    const at = place, asked = term, turn = ++filterTurn;
    let r, error;
    try { r = await api('/fs/search', { q: asked, path: at.path }); } catch (e) { error = e; }
    if (at !== place || turn !== filterTurn) return;
    hits = error ? [] : rules.sorted(r?.entries || []);
    hitError = error ? error.message : '';
    hitsMore = !!r?.truncated;
    drawTree();
    say(hitError || (hits.length ? `${hits.length}${hitsMore ? ' or more' : ''} ${hits.length === 1 ? 'name matches' : 'names match'}` : 'No matching names'));
  }
  filter.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTurn++;
    term = filter.value.trim();
    hits = null;
    hitError = '';
    if (term) filterTimer = setTimeout(() => { if (place && panel.visible()) void find(); }, 250);
    drawTree();
  });
  filter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown') return;
    e.preventDefault();
    focusRow(active) || focusRow(rules.reachable(rows())[0]?.key);
  });
  function clearFilter() {
    clearTimeout(filterTimer);
    filterTurn++;
    filter.value = term = '';
    hits = null;
  }

  function rows() {
    if (!term) return tree.rows();
    return (hits || []).map((entry, i) => ({ key: entry.path, entry, level: 1, pos: i + 1, size: hits.length, open: null, parent: null,
      where: entry.path.slice(place.path.length + 1).split('/').slice(0, -1).join('/') }));
  }
  /** What the newest answer that changed files did, by path. */
  function marks() {
    const out = new Map(), now = panel.place();
    if (!place || now?.id !== place.id) return out;
    for (const f of ctx.changes.known().reviews.at(-1)?.files || []) {
      if (f.restored || f.status === 'deleted') continue;
      out.set(place.path + '/' + f.path, f);
      for (let p = f.path; p.includes('/');) { p = p.slice(0, p.lastIndexOf('/')); out.set(place.path + '/' + p, null); }
    }
    return out;
  }

  function row(r, mark) {
    if (r.note && r.note !== 'error') return h('div', { class: 'wsNote', role: 'none', 'data-note': r.note, text: r.text });
    if (r.note) return h('div', { class: 'wsRow wsBad', role: 'treeitem', 'aria-level': r.level, tabIndex: -1 }, icon('alert', 15), h('span', {}, r.text + ' ', h('u', { text: 'Try again' })));
    const e = r.entry, k = kind(e), isFolder = k === 'folder';
    return h('div', { class: 'wsRow', role: 'treeitem', 'aria-level': r.level, 'aria-posinset': r.pos, 'aria-setsize': r.size, 'aria-expanded': r.open === null ? null : String(r.open), tabIndex: -1, title: e.name },
      h('span', { class: 'wsTwist' }, r.open !== null && icon('right', 13)), isFolder ? folderMark(17) : h('span', { class: 'glyph ' + k }, icon(k, 17)),
      h('span', { class: 'cut wsName' }, e.name, r.where && h('small', { text: r.where })),
      mark ? h('span', { class: 'wsMark' }, typeIcon(mark), h('span', { class: 'visuallyHidden', text: 'by the newest answer' }))
        : mark === null && !r.open && h('span', { class: 'wsMark', title: 'Files changed by the newest answer' }, h('i'), h('span', { class: 'visuallyHidden', text: 'Holds files changed by the newest answer' })));
  }

  function drawTree() {
    if (!place) return;
    if (name.textContent !== place.name) name.textContent = name.title = place.name;
    box.setAttribute('aria-label', 'Files in ' + place.name);
    const list = rows(), changed = marks(), root = tree.folder(place.path);
    // What stands instead of the tree.
    const why = term ? (!hits ? 'Searching…' : hitError ? 'The names couldn’t be searched.\n' + hitError : !hits.length ? 'No matching names\nTry another file or folder name.' : '')
      : !root?.entries ? (root?.error ? 'The folder couldn’t be read\n' + root.error : 'Loading files…') : root.entries.length ? '' : 'This folder is empty\nFiles appear here when an AI makes them, or when you add them in Files.';
    if (state.dataset.why !== why) {
      state.dataset.why = why;
      const [head, text] = why.split('\n'), waits = head.endsWith('…');
      fill(state, waits ? h('p', { class: 'loading', role: 'status', text: head }) : [h('strong', { text: head }), text && h('p', { text }),
        head.includes('couldn’t') && btn('Try again', '', 'secondary', () => (term ? find() : read(place.path)))]);
    }
    state.hidden = !why;
    box.hidden = !!why;
    if (why) { nodes = new Map(); box.replaceChildren(); return; }

    const had = box.contains(document.activeElement), old = nodes;
    nodes = new Map();
    for (const r of list) {
      const mark = r.entry ? changed.get(r.entry.path) : undefined;
      const sig = JSON.stringify([r.level, r.pos, r.size, r.open, r.text, r.where, r.entry?.name, r.entry?.mime, mark === null ? 0 : mark && mark.status]);
      const was = old.get(r.key);
      const el = was?.sig === sig ? was.el : row(r, mark);
      if (el !== was?.el) { el.dataset.key = r.key; el.style.setProperty('--level', String(r.level - 1)); }
      nodes.set(r.key, { el, sig });
    }
    const wanted = [...nodes.values()].map((x) => x.el);
    wanted.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
    while (box.children.length > wanted.length) box.lastElementChild.remove();
    // One row is in the tab order. When it is gone, the folder it was in takes its place.
    const can = rules.reachable(list);
    if (!can.some((r) => r.key === active)) {
      const above = (key) => { for (let p = key || ''; p.includes('/');) { p = p.slice(0, p.lastIndexOf('/')); if (can.some((r) => r.key === p)) return p; } return null; };
      active = above(active) || can[0]?.key || null;
    }
    for (const r of can) nodes.get(r.key).el.tabIndex = r.key === active ? 0 : -1;
    if (had && !box.contains(document.activeElement)) nodes.get(active)?.el.focus({ preventScroll: true });
  }
  function focusRow(key) {
    const next = nodes.get(key)?.el;
    if (!next || next.tabIndex === undefined) return false;
    const before = nodes.get(active)?.el;
    if (before) before.tabIndex = -1;
    active = key;
    next.tabIndex = 0;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
    return true;
  }
  function toggle(key, on) {
    if (tree.toggle(key, on)) void read(key);
    drawTree();
  }
  function go(key) {
    const r = rows().find((x) => x.key === key);
    if (!r) return;
    active = key;
    if (r.note) { void read(r.folder); return; }
    if (r.entry.kind !== 'folder') { void openFile(r.entry); return; }
    if (!term) { toggle(key); return; }
    // A folder that was found: show it open in the tree.
    clearFilter();
    for (const path of tree.reveal(key, true)) void read(path);
    drawTree();
    requestAnimationFrame(() => focusRow(key));
  }
  box.addEventListener('click', (e) => {
    const el = e.target.closest('[data-key]');
    if (!el || el.dataset.key.includes('\n') && !el.classList.contains('wsBad')) return;
    focusRow(el.dataset.key);
    go(el.dataset.key);
  });
  box.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const el = e.target.closest('[data-key]');
    const act = el && rules.treeKey(rows(), el.dataset.key, e.key);
    if (!act) { if (/^(Arrow(Left|Right)| )$/.test(e.key)) e.preventDefault(); return; }
    e.preventDefault();
    if (act.focus) focusRow(act.focus);
    else if (act.open) toggle(act.open, true);
    else if (act.close) toggle(act.close, false);
    else if (act.go) go(act.go);
  });

  // ---- One file ------------------------------------------------------------------------------------------------
  const lockLine = h('div', { role: 'status' });
  const content = h('div', { class: 'wsContent' });
  const actions = h('div', { class: 'fileActions' });
  const about = h('div', { class: 'line' });
  file.append(h('div', { class: 'wsFileNav' }, btn('Files', 'back', 'plain', () => viewer.guard(back, () => {}), 'Back to the files'), h('div', { class: 'space' }), actions), about, lockLine, content);

  /** Moves the focus, after the question about unsaved edits has gone: nothing behind an open dialog takes it. */
  const focusSoon = (move) => { if (ctx.ui.promptBox.open) setTimeout(move); else move(); };
  function back() {
    const path = viewer.entry()?.path;
    viewer.clear();
    content.replaceChildren();
    file.hidden = true;
    browse.hidden = false;
    if (follow()) return;
    drawTree();
    focusSoon(() => { if (!focusRow(path)) (nodes.get(active)?.el || filter).focus({ preventScroll: true }); });
  }

  /** quiet: the same file again, with its place kept and without "Opening…". focus: where it goes afterwards. */
  async function openFile(n, { editing = false, quiet = false, focus = '' } = {}) {
    const scroller = () => content.querySelector('pre,textarea') || content;
    const same = viewer.entry()?.path === n.path && !file.hidden, from = scroller(), top = same ? from.scrollTop : 0, left = same ? from.scrollLeft : 0;
    const inside = file.contains(document.activeElement);
    const edit = viewer.begin(n, editing), k = kind(n);
    browse.hidden = true;
    file.hidden = false;
    if (!quiet || !same) {
      fill(actions, edit ? [btn('Cancel', '', 'plain', () => viewer.guard(() => openFile(n, { focus: 'edit' }), () => {})), btn('Save', '', 'primary wsSave', save)] : [
        k !== 'folder' && rules.isPage(n.name) && btn('Preview', 'globe', 'plain wsShow', () => panel.preview(n.path.slice(place.path.length + 1))),
        viewer.editable(n) && btn('Edit', 'edit', 'secondary wsEdit', () => openFile(n, { editing: true })),
        btn('', 'download', 'icon', () => download(ctx, fm, n), 'Download')]);
      const dir = n.path.slice(place.path.length + 1).split('/').slice(0, -1).join('/');
      fill(about, icon(k, 18), h('span', { class: 'wsTitle' }, h('strong', { text: n.name }), dir && h('small', { text: dir })), h('span', { class: 'muted', text: bytes(n.size) }));
      if (!same) fill(content, h('p', { class: 'loading', role: 'status', text: 'Opening…' }));
    }
    drawLock();
    if (!edit && !quiet && (focus || inside || !same)) focusSoon(() => (focus === 'edit' && actions.querySelector('.wsEdit') || file.querySelector('button')).focus({ preventScroll: true }));
    await viewer.show(content, {
      ready() {
        const to = scroller();
        if (to.tagName === 'TEXTAREA') to.setSelectionRange(0, 0);
        to.scrollTop = top;
        to.scrollLeft = left;
        drawLock();
      },
      again: () => openFile(n), noEdit: () => actions.querySelector('.wsEdit')?.remove(), save: () => actions.querySelector('.wsSave')?.click(),
    });
  }
  async function save() {
    const b = actions.querySelector('.wsSave'), n = viewer.entry();
    if (b.disabled) return;
    b.disabled = true;
    const { ok, here } = await viewer.save();
    if (ok) panel.saved();
    if (!here) return;
    b.disabled = false;
    if (ok) {
      ctx.ui.toast('Saved ' + n.name);
      if (held) { back(); return; }
      await openFile(n, { focus: 'edit' });
    } else if (!fm.state.preview?.conflict) ctx.ui.toast(fm.state.error?.message || client.state.error?.message || 'The file was not saved.');
    drawLock();
  }

  function drawLock() {
    const n = viewer.entry();
    if (!n) return;
    const item = viewer.writer(n.path), here = item && item.id === ctx.current()?.id && !held;
    const said = viewer.notice(item) || (held ? { key: 'held', text: `This edit belongs to “${place.name}”. Save or cancel it to see the files of this conversation.` } : null);
    const key = JSON.stringify([said?.key, here]);
    if (lockLine.dataset.key !== key) {
      lockLine.dataset.key = key;
      fill(lockLine, said && h('div', { class: 'lock' }, icon(said.key === 'held' ? 'info' : 'lock', 16), h('span', { text: said.text }),
        said.action && !here && btn(said.label, '', 'visit', () => (said.action === 'reload' ? openFile(n, { editing: true }) : panel.visit(item)))));
    }
    for (const b of actions.querySelectorAll('.wsEdit,.wsSave')) b.disabled = !!item || viewer.saving();
    viewer.lock();
  }

  // ---- The folder it belongs to -----------------------------------------------------------------------------------
  /** Goes to the conversation's folder; true when that was another one than on show. Unsaved edits stay until they are saved or left. */
  function follow() {
    const next = panel.place();
    if (next?.id === place?.id) { held = false; if (place && next) place = Object.assign(place, next); return false; }
    if (viewer.dirty()) { held = true; drawLock(); return false; }
    held = false;
    viewer.clear();
    clearFilter();
    content.replaceChildren();
    file.hidden = true;
    browse.hidden = false;
    place = next && { ...next };
    stale = false;
    active = null;
    tree.reset(place ? place.path : null);
    delete state.dataset.why;
    if (place && panel.visible()) void read(place.path);
    drawTree();
    return true;
  }

  return {
    node, refresh, follow,
    /** The panel or this tab is on show (again). */
    show() { if (!follow() && place && !held) { if (tree.folder(place.path)) refresh(stale); else void read(place.path); } drawTree(); },
    draw() { drawTree(); drawLock(); },
    dirty: viewer.dirty,
    /** next(conversation's folder id): asks first when that would throw away unsaved edits. */
    guard(next, id) {
      if (!viewer.dirty() || id === place.id) { next(); return; }
      viewer.guard(next, () => { viewer.clear(); content.replaceChildren(); file.hidden = true; browse.hidden = false; });
    },
  };
}
