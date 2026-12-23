// Review changes: the row under an answer that changed files, and the dialog with each file's diff and its
// undo. The list is read when a conversation opens and when a run ends; a diff only when it is looked at.
// File names and contents are text nodes only. The file names, counts and the diff table: diffview.js.

const { default: diffView, plural } = await import('./diffview.js' + new URL(import.meta.url).search);

const UNDO = {
  added: { go: 'Remove file', ask: (p) => `Remove ${p}? This answer added it, so undoing deletes the file.` },
  modified: { go: 'Revert file', ask: (p) => `Revert ${p}? Its contents go back to what they were before this answer.` },
  deleted: { go: 'Restore file', ask: (p) => `Restore ${p}? This answer deleted it, so undoing puts the file back.` },
};

export default function changesView(ctx) {
  const { h, fill, icon } = ctx.dom;
  const { client } = ctx;
  const { summarize } = ctx.diff;
  const { labelOf, counts, typeIcon, name, pathOf, note, contents } = diffView(ctx);
  const enc = encodeURIComponent;
  const undoOf = (f) => UNDO[f?.status] || UNDO.modified;

  // ---- The list, per open conversation -----------------------------------------------------------------
  // scope is client.state.current itself: a new object for every opened conversation, also the same one
  // again, so an answer for an earlier visit never lands in this one.
  let scope = null, base = '', reviews = new Map(), listTurn = 0, active = false, failed = false, stream = '';
  let view = null, opener = null, undoing = null;

  const working = (s) => !!s.current && (!!s.current.conversation.busy || s.current.messages.some((m) => m.status === 'running'));

  function watch(s) {
    const reconnected = s.stream === 'open' && stream !== 'open';
    stream = s.stream;
    if (s.current !== scope) {
      scope = s.current;
      listTurn++;
      reviews = new Map();
      failed = false;
      active = working(s);
      base = scope ? client.categoryPath('/conversations/' + enc(scope.conversation.id) + '/changes') : '';
      if (view) finish();
      if (scope?.messages.length) void load();
      return;
    }
    if (!scope) return;
    const was = active;
    active = working(s);
    if (was && !active) void refresh();
    else if (failed && reconnected) void load();
    if (view && was !== active) drawFoot();
  }

  /** Never an error on the page: a runner without this feature answers 404, and the chat works without it. */
  async function load() {
    const at = scope, turn = ++listTurn;
    if (!at) return;
    let r, error;
    try { r = await client.api('GET', base); } catch (e) { error = e; }
    if (at !== scope || turn !== listTurn) return;
    if (error || !Array.isArray(r?.reviews)) { failed = !!error && error.status !== 404; return; }
    failed = false;
    reviews = new Map(r.reviews.filter((x) => x && Array.isArray(x.files) && (x.files.length || x.partial)).map((x) => [x.messageId, x]));
    ctx.draw();
    if (view) sync();
  }
  const refresh = () => Promise.all([load(), view && loadDetail(true)]);

  const reviewOf = (id) => (scope && scope === client.state.current ? reviews.get(id) : null);
  /** Changes when the row under this message must be drawn again. */
  function key(id) {
    const r = reviewOf(id);
    return r ? JSON.stringify([summarize(r.files), r.partial]) : '';
  }
  function row(id) {
    const r = reviewOf(id);
    if (!r) return null;
    const s = summarize(r.files), undone = s.restored > 0 && s.restored === s.files;
    const files = s.files ? plural(s.files, 'file') : 'Incomplete';
    const restored = undone ? 'Restored' : s.restored ? s.restored + ' restored' : '';
    const label = ['Review changes', files, s.additions !== null && `${plural(s.additions, 'line')} added, ${plural(s.deletions, 'line')} removed`, restored].filter(Boolean).join(', ');
    const b = h('button', { type: 'button', class: 'changeRow', 'data-review': id, 'aria-haspopup': 'dialog', 'aria-label': label, onclick: () => open(id, b) },
      icon('diff', 16), h('strong', { text: 'Review changes' }), h('span', { text: files }), counts(s),
      restored && h('span', { class: 'changeRestored' }, icon('check', 13), restored), icon('right', 14));
    return b;
  }

  // ---- The dialog --------------------------------------------------------------------------------------
  const title = h('h2', { id: 'changesTitle', tabIndex: -1, text: 'Review changes' });
  const meta = h('div', { class: 'changesMeta' });
  const notes = h('div', { class: 'changesNotes' });
  const list = h('ul', { class: 'changesList', role: 'list', 'aria-label': 'Changed files' });
  const picker = h('select', { 'aria-label': 'Changed file', onchange: () => choose(picker.value) });
  const fileHead = h('div', { class: 'changesFile' });
  const code = h('div', { class: 'changesCode', role: 'region', 'aria-label': 'File changes', tabIndex: 0 });
  const problem = h('div', { class: 'changesProblem', role: 'alert' });
  const foot = h('div', { class: 'changesFoot' });
  const live = h('span', { class: 'visuallyHidden', role: 'status' });
  const box = h('dialog', { id: 'changesDialog', 'aria-labelledby': 'changesTitle' },
    h('div', { class: 'changesHead' }, icon('diff', 20), title, meta,
      h('button', { type: 'button', class: 'icon', title: 'Close', 'aria-label': 'Close review changes', onclick: () => finish() }, icon('close'))),
    notes,
    h('div', { class: 'changesBody' }, list, h('label', { class: 'changesPicker' }, picker, icon('down', 15)),
      h('div', { class: 'changesPane' }, fileHead, code)),
    problem, foot, live);
  document.body.append(box);

  const say = (text) => { live.textContent = text || ''; };
  const holdFocus = () => { if (view && !box.contains(document.activeElement)) title.focus(); };
  const summaryOf = () => reviews.get(view.id)?.files.find((f) => f.path === view.path) || null;
  /** The file on show: the detail is newest, but an undo is known from either answer. */
  function fileOf() {
    const listed = summaryOf(), read = view.detail?.file;
    return read ? { ...read, restored: !!(read.restored || listed?.restored) } : listed;
  }

  function open(id, from) {
    const r = reviewOf(id);
    if (!r || box.open) return;
    opener = from || document.activeElement;
    view = { id, path: (r.files.find((f) => !f.restored) || r.files[0])?.path ?? null, detail: null, loading: false, error: '', problem: '', asking: false, turn: 0, shown: null, footKey: '' };
    drawHead();
    drawFiles();
    box.showModal();
    title.focus();
    return loadDetail();
  }
  function finish() {
    const id = view?.id, back = opener;
    view = opener = null;
    if (box.open) box.close();
    for (const part of [meta, notes, list, picker, fileHead, code, problem, foot]) fill(part);
    say();
    setTimeout(() => {
      // Until the next frame the browser may still name an element of the closed dialog as the focused one.
      const now = document.activeElement;
      if (view || (now && now !== document.body && !box.contains(now))) return;
      // The row is drawn again when its counts change: then the new one takes the focus.
      const target = back?.isConnected ? back : [...document.querySelectorAll('[data-review]')].find((b) => b.dataset.review === id);
      if (target && !target.closest('[inert],[hidden]')) target.focus({ preventScroll: true });
      else ctx.focusFallback();
    });
  }
  const escape = () => { if (view?.asking) ask(false); else finish(); };
  // As a key, as in memoryview.js: the page behind must not act on the same Escape.
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    escape();
  });
  box.addEventListener('cancel', (e) => { e.preventDefault(); escape(); });
  box.addEventListener('close', () => { if (view && !box.open) finish(); });
  list.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || !view) return;
    const buttons = [...view.buttons.values()], i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    buttons[(i + step + buttons.length) % buttons.length].focus();
  });

  /** A newer list arrived while the dialog is open. */
  function sync() {
    const r = reviews.get(view.id);
    if (!r) { finish(); ctx.ui.toast('These changes are no longer available.'); return; }
    drawHead();
    if (!r.files.some((f) => f.path === view.path)) {
      view.path = r.files[0]?.path ?? null;
      drawFiles();
      void loadDetail();
    } else { drawFiles(); drawDiff(); drawFoot(); }
    holdFocus();
  }

  function choose(path) {
    if (!view || path === view.path) return;
    view.path = path;
    view.problem = '';
    say();
    markSelected();
    return loadDetail();
  }

  async function loadDetail(quiet = false) {
    const mine = view, turn = ++mine.turn;
    mine.asking = false;
    mine.error = '';
    if (!quiet) mine.detail = null;
    mine.loading = mine.path !== null;
    drawDiff();
    drawFoot();
    if (mine.path === null) return;
    let r, error;
    try {
      r = await client.api('GET', `${base}/${enc(mine.id)}?path=${enc(mine.path)}`);
      if (!r?.file) throw new Error('The server returned no file details.');
    } catch (e) { error = e; }
    if (view !== mine || turn !== mine.turn) return;
    mine.loading = false;
    mine.detail = error ? null : r;
    mine.error = error ? error.message || 'The file could not be loaded.' : '';
    drawDiff();
    drawFoot();
    holdFocus();
  }

  // ---- Header and files -------------------------------------------------------------------------------
  function drawHead() {
    const r = reviews.get(view.id);
    fill(meta, h('span', { text: plural(r.files.length, 'file') }),
      r.branch && h('span', { class: 'changesBranch', title: 'Branch ' + r.branch }, icon('branch', 14), h('span', { class: 'cut', text: r.branch })));
    fill(notes, h('span', { text: 'Local work folder only.' }),
      r.remote && h('span', { class: 'changesWarn' }, icon('server', 14), 'SSH changes aren’t included.'),
      r.partial && h('span', { class: 'changesWarn' }, icon('alert', 14), 'Some changes couldn’t be captured. This list may be incomplete.'));
  }

  const stateOf = (f) => (f.restored ? h('span', { class: 'changeRestored', title: 'Restored' }, icon('check', 14), h('span', { class: 'visuallyHidden', text: 'Restored' })) : counts(f));

  function drawFiles() {
    const { files } = reviews.get(view.id);
    const had = list.contains(document.activeElement);
    view.buttons = new Map();
    fill(list, files.map((f) => {
      const b = h('button', { type: 'button', title: f.path, onclick: () => choose(f.path) }, typeIcon(f), name(f.path), stateOf(f));
      view.buttons.set(f.path, b);
      return h('li', {}, b);
    }));
    fill(picker, files.map((f) => h('option', { value: f.path, text: `${f.path} · ${f.restored ? 'Restored' : labelOf(f)}` })));
    picker.disabled = !files.length;
    markSelected();
    if (had) view.buttons.get(view.path)?.focus();
  }
  function markSelected() {
    for (const [path, b] of view.buttons) b.setAttribute('aria-current', String(path === view.path));
    if (view.path !== null) picker.value = view.path;
  }

  // ---- The diff ---------------------------------------------------------------------------------------
  function drawDiff() {
    const f = fileOf(), d = view.detail;
    if (f) {
      fill(fileHead, typeIcon(f), pathOf(f.path),
        f.member && h('span', { class: 'changesMember' }, icon('user', 13), f.member),
        f.restored ? h('span', { class: 'changeRestored' }, icon('check', 14), 'Restored') : counts(f));
    } else fill(fileHead);
    // The same contents again (after a run, or an undo) keep the reader's place and open folds.
    const shown = d ? [view.path, d.before, d.after, f.status, f.binary] : [view.path, view.loading, view.error];
    if (view.shown?.length === shown.length && shown.every((x, i) => x === view.shown[i])) return;
    view.shown = shown;
    code.setAttribute('aria-busy', String(!d && view.loading));
    fill(code, d ? contents(d, f, code) : view.path === null ? note('No file details were captured', 'The changes in this answer couldn’t be recorded.')
      : view.error ? note('The file couldn’t be loaded', view.error, h('button', { type: 'button', class: 'secondary', text: 'Try again', onclick: () => loadDetail() }))
        : note('Loading changes…'));
    code.scrollTop = code.scrollLeft = 0;
  }

  // ---- Undo -------------------------------------------------------------------------------------------
  /** Why undo can't be used now; '' when it can. */
  function blocked() {
    const f = fileOf(), d = view.detail;
    if (undoing) return 'Undoing a change…';
    if (!f) return 'There is no file change to undo.';
    if (f.restored) return 'This file change has been undone.';
    if (active) return 'Undo is available when the current run finishes.';
    if (view.loading) return 'Checking the file…';
    if (!d) return 'File details are needed before this can be undone.';
    if (!d.canUndo || !d.token) return d.reason || 'This change can’t be undone safely.';
    return '';
  }
  function drawFoot() {
    const why = blocked(), f = fileOf();
    if (why) view.asking = false;
    const next = JSON.stringify([why, view.asking, view.path, f?.status, view.problem]);
    if (next === view.footKey) return;
    view.footKey = next;
    const had = foot.contains(document.activeElement);
    fill(problem, view.problem && [icon('alert', 16), h('span', { text: view.problem })]);
    if (view.asking) {
      view.stay = h('button', { type: 'button', class: 'secondary', 'aria-describedby': 'changesAsk', text: 'Cancel', onclick: () => ask(false) });
      fill(foot, h('p', { id: 'changesAsk', text: undoOf(f).ask(view.path) }), view.stay,
        h('button', { type: 'button', class: 'changesDanger', 'aria-describedby': 'changesAsk', text: undoOf(f).go, onclick: undo }));
    } else {
      view.start = h('button', { type: 'button', class: 'secondary', disabled: !!why, 'aria-describedby': 'changesWhy', onclick: () => ask(true) }, icon('restore', 15), 'Undo file change');
      fill(foot, h('p', { id: 'changesWhy', text: why || 'Undo changes only this local file.' }), view.start);
    }
    if (had) title.focus();
  }
  function ask(on) {
    if (!view || (on && blocked())) return;
    view.asking = on;
    view.problem = '';
    drawFoot();
    (on ? view.stay : view.start).focus();
  }

  /** One POST for one yes, never repeated here. Whatever it answers, list and file are read again. */
  async function undo() {
    if (!view?.asking || blocked()) return;
    const mine = view, at = scope, { id, path } = mine, { token } = mine.detail;
    undoing = path;
    mine.asking = false;
    drawFoot();
    say('Undoing the change…');
    let error;
    try {
      const r = await client.api('POST', `${base}/${enc(id)}/undo`, { path, token }, { timeoutMs: 60_000 });
      if (r?.ok !== true) throw new Error('The server gave no clear answer. Check the file before trying again.');
    } catch (e) { error = e; }
    undoing = null;
    const text = !error ? `Undone: ${path}` : error.status === 0 ? `The connection was lost, so it’s unknown whether ${path} was undone. Check the file before trying again.`
      : error.code === 'signed_out' ? `You’re signed out. ${path} was not undone.` : `${path}: ${error.message}`;
    if (view === mine) {
      mine.problem = error ? text : '';
      say(error ? '' : text);
    } else ctx.ui.toast(text);                       // the dialog was closed meanwhile
    if (at !== scope) return;
    if (!error) {
      const r = reviews.get(id);
      if (r) reviews.set(id, { ...r, files: r.files.map((f) => (f.path === path ? { ...f, restored: true } : f)) });
      ctx.draw();
      if (view) sync();
      if (ctx.inFiles()) void ctx.fm.refresh();       // Files reads its folder again whenever it is opened
    }
    await refresh();
  }
  client.addBusyCheck(() => !!undoing);               // no silent sign-in round trip meanwhile

  client.subscribe(watch);
  return { row, key, open };
}
