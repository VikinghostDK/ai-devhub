// Git for a project: the quiet button beside Memory, and the dialog with what changed, the branch menu and
// one next step (commit, push, update, pull request). A project is read when its conversation or folder
// opens, when a run in it ends and when the dialog opens; only a running job is polled. Every write is one
// request for one click and never repeated here. All text from the server is a text node only.
// Rules: /js/git.js. The file names and the diff table: diffview.js.

const { default: diffView, plural } = await import('./diffview.js' + new URL(import.meta.url).search);

export default function gitView(ctx) {
  const { h, fill, icon } = ctx.dom;
  const { client, jobs } = ctx;
  const { repoName, githubLink, branchProblem, onDefault, nextStep } = ctx.gitRules;
  const { labelOf, counts: lines, typeIcon, name, pathOf, note, contents } = diffView(ctx);
  const enc = encodeURIComponent;
  const counts = (f) => (f.additions || f.deletions) && lines(f) || null;   // a plain rename has none

  // ---- What is known, per project of the open tab ------------------------------------------------------
  // A new Map for every tab, and a turn per project: an answer for a tab that was left, or one overtaken
  // by a newer read or a write, is dropped.
  let tab = null, scope = null, project = null, entries = new Map(), writing = new Set(), stream = '';
  let view = null, opener = null;
  const running = new Map();                          // tab and project -> { kind, label }: one write at a time
  const drafts = new Map();                           // tab and project -> the person's texts, also after a failure
  const keyOf = (p, t = tab) => t + '\n' + p;
  const base = () => client.categoryPath('');
  const at = (p) => `${base()}/projects/${enc(p)}/git`;
  const entry = (p) => { if (!entries.has(p)) entries.set(p, { state: null, gone: false, error: null, loading: false, turn: 0 }); return entries.get(p); };
  function draft(p) {
    const k = keyOf(p);
    if (!drafts.has(k)) drafts.set(k, { message: '', skipped: new Set(), allowed: new Set(), pulls: new Map(), made: new Map() });
    return drafts.get(k);
  }

  function writers(s) {
    // The list of conversations is only as new as its last read; what is going on now is in activity.
    const active = new Set((s.activity?.[s.category] || []).map((a) => a.id));
    const out = new Set(s.conversations.filter((c) => active.has(c.id)).map(ctx.liveProject).filter(Boolean));
    const open = s.current && ctx.liveProject(s.current.conversation);
    if (open && (s.current.conversation.busy || s.current.messages.some((m) => m.status === 'running'))) out.add(open);
    return out;
  }
  function watch(s) {
    const reconnected = s.stream === 'open' && stream !== 'open';
    stream = s.stream;
    if (s.category !== tab) {
      tab = s.category;
      entries = new Map();
      writing = new Set();
      scope = project = null;
      if (view) finish();
      jobs.nudge();                                   // back in a job's tab: tell its end soon
    }
    const before = writing, now = s.current ? ctx.liveProject(s.current.conversation) : null;
    writing = writers(s);
    if (s.current !== scope || now !== project) {
      scope = s.current;
      project = now;
      if (view?.chat && view.project !== project) finish();
      if (project) void read(project);
    } else if (project && reconnected && entry(project).error && !entry(project).gone) void read(project);
    for (const p of before) if (!writing.has(p) && entries.has(p)) void read(p);
    draw();
  }

  function clean(r) {
    if (!r || typeof r.repository !== 'boolean') throw new Error('The server returned no Git details.');
    return { ...r, files: Array.isArray(r.files) ? r.files.filter((f) => typeof f?.path === 'string') : [], branches: Array.isArray(r.branches) ? r.branches : [] };
  }
  /** Reads a project again. Never an error on the page; an older runner answers 404 and nothing shows. */
  async function read(p) {
    const e = entry(p), turn = ++e.turn, mine = entries;
    e.loading = true;
    draw();
    let state, error;
    try { state = clean(await client.api('GET', at(p), undefined, { timeoutMs: 60_000 })); } catch (x) { error = x; }
    if (entries !== mine || turn !== e.turn) return;
    e.loading = false;
    e.error = error || null;
    e.gone = error?.status === 404;
    if (state || e.gone) e.state = state || null;
    changed(p);
  }
  function accept(p, state) {
    const e = entry(p);
    e.turn++;
    Object.assign(e, { state, error: null, gone: false, loading: false });
    changed(p);
  }
  function changed(p) {
    if (view?.project === p) sync();
    draw();
  }

  // ---- The buttons: in the chat header and in Files ----------------------------------------------------
  const buttons = [];
  function button(id, cls, projectOf, chat) {
    const b = h('button', { type: 'button', id, class: cls, hidden: true, 'aria-haspopup': 'dialog', onclick: () => open(projectOf(), b, chat) });
    buttons.push({ b, projectOf, key: null });
    return b;
  }
  function draw() {
    for (const x of buttons) {
      const p = x.projectOf(), e = p ? entries.get(p) : null, s = e?.state;
      const show = !!e && !e.gone && (!!s || (!!e.error && e.error.status > 0 && e.error.code !== 'signed_out'));
      const n = s?.files.length || 0, more = s?.truncated ? '+' : '';
      const key = JSON.stringify([show, p, s?.branch, n, more]);
      if (key === x.key) continue;
      x.key = key;
      x.b.hidden = !show;
      if (!show) continue;
      fill(x.b, icon('branch', 15), h('span', { class: 'cut', text: s?.branch || 'Git' }), n > 0 && h('small', { class: 'gitCount', text: n > 99 ? '99+' : n + more }));
      x.b.title = `Git for ${p}` + (s?.branch ? `, branch ${s.branch}` : '') + (n ? `, ${n}${more} changed ${n === 1 && !more ? 'file' : 'files'}` : '');
      x.b.setAttribute('aria-label', x.b.title);
    }
    if (view) drawFoot();
  }

  // ---- The dialog ----------------------------------------------------------------------------------------
  const title = h('h2', { id: 'gitTitle', tabIndex: -1, text: 'Git' });
  const branchButton = h('button', { type: 'button', class: 'gitBranch', 'aria-expanded': 'false', 'aria-controls': 'gitMenu', hidden: true, onclick: () => (view?.menu ? closeMenu() : openMenu()) });
  const again = h('button', { type: 'button', class: 'icon', title: 'Read again', 'aria-label': 'Read the project again', onclick: refresh }, icon('restore', 17));
  const menu = h('div', { id: 'gitMenu', class: 'gitMenu', role: 'group', 'aria-label': 'Branches', hidden: true });
  const notes = h('div', { class: 'changesNotes' });
  const every = h('input', { type: 'checkbox', onchange: () => pickAll(every.checked) });
  const total = h('span');
  const list = h('ul', { class: 'changesList', role: 'list', 'aria-label': 'Changed files' });
  const picker = h('select', { 'aria-label': 'Changed file', onchange: () => choose(picker.value) });
  const include = h('input', { type: 'checkbox', 'aria-label': 'Commit this file', onchange: () => pick(view.path, include.checked) });
  const fileHead = h('div', { class: 'changesFile' });
  const code = h('div', { class: 'changesCode', role: 'region', 'aria-label': 'File changes', tabIndex: 0 });
  const files = h('div', { class: 'gitFiles' }, h('label', { class: 'gitAll' }, every, total), list,
    h('div', { class: 'gitPicker' }, h('label', { class: 'gitInclude' }, include), h('label', { class: 'changesPicker' }, picker, icon('down', 15))));
  const pane = h('div', { class: 'changesPane' }, fileHead, code);
  const panel = h('div', { class: 'gitPanel' });
  const problem = h('div', { class: 'changesProblem', role: 'alert' });
  const foot = h('div', { class: 'changesFoot gitFoot' });
  const live = h('span', { class: 'visuallyHidden', role: 'status' });
  const message = h('textarea', { id: 'gitMessage', rows: 2, spellcheck: 'true', placeholder: 'What changed, and why',
    oninput: () => { draft(view.project).message = message.value; } });
  const box = h('dialog', { id: 'gitDialog', 'aria-labelledby': 'gitTitle' },
    h('div', { class: 'changesHead' }, icon('branch', 20), title, branchButton, again,
      h('button', { type: 'button', class: 'icon', title: 'Close', 'aria-label': 'Close Git', onclick: () => finish() }, icon('close'))),
    menu, notes, h('div', { class: 'changesBody' }, files, pane, panel), problem, foot, live);
  document.body.append(box);

  const btn = (text, onclick, cls = 'secondary', symbol) => h('button', { type: 'button', class: cls, onclick }, symbol && icon(symbol, 15), h('span', { text }));
  const say = (text) => { live.textContent = text || ''; };
  const holdFocus = () => { if (view && !box.contains(document.activeElement)) title.focus(); };
  const stateOf = () => (view && entries.get(view.project)?.state) || null;
  // A file whose name usually holds passwords or keys is only taken when the person ticks it.
  const taken = (f) => { const d = draft(view.project); return f.status !== 'conflict' && !d.skipped.has(f.path) && (!f.sensitive || d.allowed.has(f.path)); };
  const chosen = () => (stateOf()?.files || []).filter(taken);
  const fileOf = () => stateOf()?.files.find((f) => f.path === view.path) || null;
  const busy = () => !!stateOf()?.busy || writing.has(view.project);
  const acting = () => running.get(keyOf(view.project));
  const shortSha = (sha) => String(sha || '').slice(0, 7);

  function open(p, from, chat = false) {
    if (!p || box.open) return;
    opener = from || document.activeElement;
    view = { project: p, chat, path: null, detail: null, loading: false, error: '', turn: 0, stamp: null, shown: null, listKey: '', headKey: '', bodyKey: '', footKey: '',
      pull: null, asking: null, menu: false, problem: null, done: '' };
    message.value = draft(p).message;
    box.showModal();
    title.focus();
    sync();
    jobs.nudge();                                     // a job of an earlier visit: look at it now
    return Promise.all([read(p), ctx.github.load()]);
  }
  function finish() {
    const back = opener;
    view = opener = null;
    if (box.open) box.close();
    menu.hidden = true;
    for (const part of [menu, notes, list, picker, fileHead, code, panel, problem, foot]) fill(part);
    message.value = '';
    say();
    setTimeout(() => {
      // Until the next frame the browser may still name an element of the closed dialog as the focused one.
      const now = document.activeElement;
      if (view || (now && now !== document.body && !box.contains(now))) return;
      if (back?.isConnected && !back.hidden && !back.closest('[inert],[hidden]')) back.focus({ preventScroll: true });
      else ctx.focusFallback();
    });
  }
  function escape() {
    if (view?.menu) closeMenu();
    else if (view?.asking) ask(null);
    else if (view?.pull) leavePull();
    else finish();
  }
  // As a key, as in memoryview.js: the page behind must not act on the same Escape.
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    escape();
  });
  box.addEventListener('cancel', (e) => { e.preventDefault(); escape(); });
  box.addEventListener('close', () => { if (view && !box.open) finish(); });
  box.addEventListener('pointerdown', (e) => { if (view?.menu && !menu.contains(e.target) && !branchButton.contains(e.target)) closeMenu(false); });
  list.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || !view?.rows) return;
    const rows = [...view.rows.values()], part = rows.some((r) => r.check === document.activeElement) ? 'check' : 'show';
    const i = rows.findIndex((r) => r[part] === document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    rows[(i + step + rows.length) % rows.length][part].focus();
  });
  message.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); void commit(); } });

  function refresh() {
    if (!view) return;
    say('Reading the project…');
    view.problem = null;
    view.done = '';
    drawFoot();
    void ctx.github.load();
    return read(view.project).then(() => { if (view) say('Read again.'); });
  }

  /** The dialog after a new state of its project. */
  function sync() {
    const s = stateOf();
    if (view.pull && (nextStep(s, 0) !== 'pull-request' || s.branch !== view.pull.head || s.remote !== view.pull.remote)) view.pull = null;
    if (s && !s.files.some((f) => f.path === view.path)) {
      view.path = s.files[0]?.path ?? null;
      view.detail = null;
    }
    drawHead();
    drawBody();
    if (s && view.path !== null && (s.stamp !== view.stamp || !view.detail)) void loadDetail(s.stamp);
    drawFoot();
    if (view.menu) drawMenu();
    holdFocus();
  }

  // ---- Header and files ------------------------------------------------------------------------------------
  function drawHead() {
    const s = stateOf(), repo = repoName(s?.remote);
    const key = JSON.stringify([s?.repository, s?.problem, s?.branch, repo, s?.ahead, s?.behind, s?.upstream, s?.truncated, s?.files.length]);
    if (key === view.headKey) return;
    view.headKey = key;
    const ready = !!s?.repository;
    branchButton.hidden = !ready;
    branchButton.disabled = !!s?.problem;           // the name stays, but no switching while a merge is not finished
    if (ready) {
      fill(branchButton, h('span', { class: 'cut', text: s.branch || 'No branch' }), icon('down', 14));
      branchButton.title = (s.branch ? 'Branch ' + s.branch : 'No branch is open') + (s.problem ? '' : '. Switch or make a branch');
      branchButton.setAttribute('aria-label', branchButton.title);
    }
    fill(notes, h('span', { text: view.project }),
      ready && (repo ? h('span', { class: 'gitRepo', title: 'Repository on GitHub' }, icon('globe', 13), repo) : h('span', { text: 'Not linked to GitHub' })),
      ready && s.ahead > 0 && h('span', { class: 'gitTrack' }, icon('up', 13), plural(s.ahead, 'commit') + ' to push'),
      ready && s.behind > 0 && h('span', { class: 'gitTrack' }, icon('down', 13), plural(s.behind, 'commit') + ' behind GitHub'),
      ready && s.truncated && h('span', { class: 'changesWarn' }, icon('alert', 14), `Only the first ${plural(s.files.length, 'changed file')} are listed.`));
  }

  function drawBody() {
    const e = entry(view.project), s = e.state;
    const mode = view.pull ? 'pull' : !s ? (e.error ? 'error' : 'loading') : !s.repository ? (s.problem ? 'problem' : 'none') : s.files.length ? 'files' : 'clean';
    files.hidden = pane.hidden = mode !== 'files';
    panel.hidden = mode === 'files';
    if (mode === 'files') { view.bodyKey = ''; drawFiles(); drawDiff(); return; }
    view.listKey = '';
    const key = JSON.stringify([mode, e.error?.message, s?.problem, s?.head]);
    if (key === view.bodyKey) return;
    view.bodyKey = key;
    fill(panel, mode === 'pull' ? pullForm() : mode === 'loading' ? note('Reading the project…')
      : mode === 'error' ? note(e.gone ? 'Git isn’t available here' : 'The project couldn’t be read', e.gone ? 'The project may have been renamed or removed.' : e.error.message, !e.gone && btn('Try again', refresh))
        : mode === 'problem' ? note('Git can’t be used here', s.problem)
          : mode === 'none' ? note('This project isn’t a Git repository', 'To work with a repository from GitHub, clone it. It becomes a project of its own.', btn('Clone from GitHub', () => { finish(); ctx.github.clone(); }, 'primary', 'download'))
            : note('Nothing to commit', s.head ? `The files match the last commit: ${shortSha(s.head.sha)} ${s.head.subject}` : 'There are no commits or files here yet.'));
  }

  function drawFiles() {
    const s = stateOf();
    const key = JSON.stringify(s.files);
    if (key !== view.listKey) {
      view.listKey = key;
      const old = view.rows, had = old && [...old].flatMap(([path, r]) => ['check', 'show'].filter((k) => r[k] === document.activeElement).map((k) => [path, k]))[0];
      view.rows = new Map();
      fill(list, s.files.map((f) => {
        const check = h('input', { type: 'checkbox', disabled: f.status === 'conflict', 'aria-label': 'Commit ' + f.path, onchange: () => pick(f.path, check.checked) });
        const show = h('button', { type: 'button', title: f.from ? `${f.path}, was ${f.from}` : f.path, onclick: () => choose(f.path) }, typeIcon(f), name(f.path), f.sensitive && h('span', { class: 'gitSensitive', title: 'May hold passwords or keys' }, icon('alert', 14), h('span', { class: 'visuallyHidden', text: 'May hold passwords or keys' })), counts(f));
        view.rows.set(f.path, { check, show });
        return h('li', {}, h('label', { class: 'gitCheck' }, check), show);
      }));
      if (had) (view.rows.get(had[0]) || view.rows.get(view.path))?.[had[1]].focus();
    }
    const n = chosen().length, plain = s.files.filter((f) => f.status !== 'conflict' && !f.sensitive), able = plain.length;
    fill(picker, s.files.map((f) => h('option', { value: f.path, text: `${f.path} · ${labelOf(f)}${f.status !== 'conflict' && !taken(f) ? ' · not selected' : ''}` })));
    for (const f of s.files) {
      const { check, show } = view.rows.get(f.path);
      check.checked = taken(f);
      show.setAttribute('aria-current', String(f.path === view.path));
    }
    const open_ = fileOf();
    include.checked = !!open_ && taken(open_);
    include.disabled = !open_ || open_.status === 'conflict';
    if (view.path !== null) picker.value = view.path;
    every.checked = able > 0 && plain.every(taken);
    every.indeterminate = n > 0 && !every.checked;
    every.disabled = !able;
    total.textContent = `${n} of ${plural(s.files.length, 'file')} selected`;
  }
  function picked() {
    view.done = '';
    view.problem = null;
    view.asking = null;
    drawFiles();
    drawFoot();
  }
  function pick(path, on) {
    const { skipped, allowed } = draft(view.project);
    if (on) { skipped.delete(path); allowed.add(path); } else { skipped.add(path); allowed.delete(path); }
    picked();
  }
  function pickAll(on) {
    const { skipped, allowed } = draft(view.project);
    for (const f of stateOf().files) {
      if (on && !f.sensitive) skipped.delete(f.path);
      if (!on) { skipped.add(f.path); allowed.delete(f.path); }
    }
    picked();
  }

  // ---- The diff of one file ----------------------------------------------------------------------------------
  function choose(path) {
    if (!view || path === view.path) return;
    view.path = path;
    view.detail = null;
    drawFiles();
    return loadDetail(stateOf().stamp);
  }
  async function loadDetail(stamp) {
    const mine = view, turn = ++mine.turn, { path } = mine;
    mine.stamp = stamp;
    mine.error = '';
    mine.loading = true;
    drawDiff();
    let r, error;
    try {
      r = await client.api('GET', `${at(mine.project)}/diff?path=${enc(path)}`, undefined, { timeoutMs: 60_000 });
      if (!r?.file) throw new Error('The server returned no file details.');
    } catch (e) { error = e; }
    if (view !== mine || turn !== mine.turn) return;
    mine.loading = false;
    mine.detail = error ? null : r;
    mine.error = error ? error.message || 'The file could not be loaded.' : '';
    drawDiff();
    holdFocus();
  }
  function drawDiff() {
    const d = view.detail, f = d ? { ...fileOf(), ...d.file } : fileOf();
    if (pane.hidden || !f) return;
    fill(fileHead, typeIcon(f), pathOf(f.path), f.from && h('span', { class: 'changesMember', text: 'was ' + f.from }), counts(f));
    // The same contents again keep the reader's place and open folds.
    const shown = d ? [view.path, d.before, d.after, f.status, f.binary] : [view.path, view.loading, view.error];
    if (view.shown?.length === shown.length && shown.every((x, i) => x === view.shown[i])) return;
    view.shown = shown;
    code.setAttribute('aria-busy', String(!d && view.loading));
    fill(code, d ? contents(d, f, code) : view.error ? note('The file couldn’t be loaded', view.error, btn('Try again', () => loadDetail(stateOf()?.stamp))) : note('Loading changes…'));
    code.scrollTop = code.scrollLeft = 0;
  }

  // ---- The next step ---------------------------------------------------------------------------------------------
  const why = () => 'An AI is working in this project. Wait until it finishes.';
  const doneMark = () => view.done && h('span', { class: 'gitDone' }, icon('check', 14), view.done);
  const offline = () => ctx.github.state()?.connected === false;

  function drawFoot() {
    const s = stateOf(), n = chosen().length, act = acting(), step = nextStep(s, view.pull ? 0 : n);
    if (view.asking && (act || busy() || step !== 'push' || view.asking.sha !== s.head.sha || view.asking.branch !== s.branch || view.asking.remote !== s.remote)) view.asking = null;
    const made = s && draft(view.project).made.get(s.remote + '\n' + s.branch);
    const key = JSON.stringify([step, s?.problem, n, act?.label, busy(), view.asking, !!view.pull, view.problem, view.done, ctx.github.state(), made, s && [s.branch, s.remote, s.ahead, s.upstream, s.head?.sha, s.defaultBranch, s.files.length, s.files.filter((f) => f.sensitive).map(taken)]]);
    if (key === view.footKey) return;
    view.footKey = key;
    const focused = document.activeElement, had = foot.contains(focused), writes = focused === message;
    fill(problem, view.problem && [icon('alert', 16), h('span', { text: view.problem.text }), view.problem.connect && btn(view.problem.connect, () => ctx.github.open())]);
    foot.className = 'changesFoot gitFoot';
    foot.hidden = false;
    view.main = null;
    const text = (...parts) => h('p', { id: 'gitWhy' }, parts);
    const main = (label, go, cls = 'primary', off = false) => {
      view.main = h('button', { type: 'button', class: cls, disabled: off, 'aria-describedby': 'gitWhy', onclick: go }, h('span', { class: 'cut', text: label }));
      return view.main;
    };
    const update = (cls = 'plain') => { const b = btn('Update from GitHub', pullIn, cls); b.disabled = busy(); return b; };

    if (act) fill(foot, h('p', { id: 'gitWhy', class: 'gitWorking' }, h('span', { text: act.label })));
    else if (step === 'none') { fill(foot); foot.hidden = true; }
    else if (step === 'blocked') fill(foot, text(h('span', { class: 'changesWarn' }, icon('alert', 14), h('span', { text: s.problem }))));
    else if (view.pull) drawPullFoot(text, main);
    else if (view.asking) {
      const { branch, remote } = view.asking, straight = onDefault(s);
      const stay = btn('Cancel', () => ask(null));
      stay.setAttribute('aria-describedby', 'gitAsk');
      view.stay = stay;
      const go = h('button', { type: 'button', class: straight ? 'changesDanger' : 'primary', 'aria-describedby': 'gitAsk', text: straight ? `Push to ${branch}` : 'Push', onclick: push });
      fill(foot, h('p', { id: 'gitAsk' }, h('span', { text: `Push ${s.ahead > 0 ? plural(s.ahead, 'commit') : 'this branch'} to ${remote}, branch ${branch}?` }),
        straight && h('span', { class: 'changesWarn' }, icon('alert', 14), h('span', { text: `${branch} is the default branch. The commits go straight to it, without a pull request.` }))), stay, go);
    } else if (step === 'commit') {
      foot.className += ' gitCommit';
      const me = ctx.github.state(), nameless = !!me && (!me.name || !me.email);
      const hint = (words, action, go) => [h('span', { text: words }), h('button', { type: 'button', class: 'inlineLink', text: action, onclick: go })];
      const warn = busy() ? why() : '';
      const risky = s.files.filter((f) => f.sensitive), inside = risky.filter(taken);
      const care = risky.length > 0 && h('span', { class: 'changesWarn' }, icon('alert', 14), h('span', { text: inside.length
        ? `${plural(inside.length, 'selected file')} may hold passwords or keys. A commit keeps them, also after you delete the file.`
        : `${plural(risky.length, 'file')} may hold passwords or keys and ${risky.length === 1 ? 'is' : 'are'} not selected.` }));
      const more = warn ? h('span', { text: warn }) : nameless ? hint('Your commits have no name yet.', 'Add your name', () => ctx.github.open())
        : onDefault(s) ? hint(`You’re on ${s.branch}, the default branch.`, 'Use a new branch', () => openMenu(true))
          : s.ahead > 0 && repoName(s.remote) ? h('span', { text: `${plural(s.ahead, 'commit')} to push. Clear the selection to push first.` }) : null;
      fill(foot, h('div', { class: 'gitMessage' }, h('label', { for: 'gitMessage', text: 'Commit message' }), message),
        h('p', { id: 'gitWhy' }, doneMark(), care, more),
        main('Commit ' + plural(n, 'file'), commit, 'primary', busy()));
    } else if (step === 'detached') fill(foot, text(doneMark(), 'No branch is open here. Make one to keep new commits.'), main('New branch', () => openMenu(true), 'primary', busy()));
    else if (step === 'empty') fill(foot, text('There are no commits yet.'));
    else if (step === 'local') fill(foot, text(doneMark(), h('span', { text: 'This project isn’t linked to a repository on GitHub, so its commits stay here.' })));
    else if (step === 'diverged') fill(foot, text(doneMark(), h('span', { text: 'This branch and GitHub both have new commits. Push yours on a new branch instead.' })), main('New branch', () => openMenu(true), 'primary', busy()));
    else if (step === 'pull') fill(foot, text(doneMark(), h('span', { text: busy() ? why() : `GitHub has ${plural(s.behind, 'newer commit')} on ${s.branch}.` })), main('Update from GitHub', pullIn, 'primary', busy()));
    else if (step === 'push') {
      fill(foot, text(doneMark(), h('span', { text: offline() ? 'Connect GitHub to push from this tab.' : busy() ? why() : !s.upstream ? 'This branch isn’t on GitHub yet.' : `${plural(s.ahead, 'commit')} ready to push.` })), s.upstream && update(),
        offline() ? main('Connect GitHub', () => ctx.github.open()) : main(`Push to ${s.remote} · ${s.branch}`, () => ask({ remote: s.remote, branch: s.branch, sha: s.head.sha }), 'primary', busy()));
    } else if (step === 'pull-request') {
      const href = made && githubLink(made.url);
      fill(foot, text(doneMark(), made ? !view.done && h('span', { text: `You opened pull request #${made.number}.` }) : h('span', { text: offline() ? 'Connect GitHub to open a pull request.' : `${s.branch} is on GitHub.` })), update(),
        made ? href && h('a', { class: 'primary gitOut', href, target: '_blank', rel: 'noopener noreferrer' }, 'Open on GitHub', icon('arrow', 15))
          : offline() ? main('Connect GitHub', () => ctx.github.open()) : main('Create pull request', startPull));
    } else fill(foot, text(doneMark(), h('span', { text: busy() ? why() : 'Your commits are on GitHub.' })), update('secondary'));

    if (writes && message.isConnected) message.focus();
    else if (had && !foot.contains(document.activeElement)) (view.main && !view.main.disabled ? view.main : title).focus();
  }
  function ask(what) {
    if (!view || acting()) return;
    view.asking = what;
    view.problem = null;
    view.done = '';
    drawFoot();
    (what ? view.stay : view.main || title)?.focus();
  }

  /**
   * One write for one click. While it runs nothing else is written in this project, also when the dialog is
   * closed and opened again. The result goes to the dialog, or to a toast when that is gone or elsewhere.
   */
  async function write({ kind, label, path, body, timeoutMs = 60_000, done, failed, lost }) {
    const mine = view, p = mine.project, k = keyOf(p), room = tab, roomName = ctx.categoryName(), own = entries, here = base();
    if (running.has(k)) return null;
    running.set(k, { kind, label });
    mine.problem = mine.asking = null;
    mine.done = '';
    say(label);
    drawFoot();
    let r, error, ended = true;
    try {
      r = await client.api('POST', `${at(p)}/${path}`, body, { timeoutMs });
      if (kind === 'job') {
        if (!r?.id) throw Object.assign(new Error(lost), { unclear: true });
        r = await jobs.follow(here, r, () => view?.project === p && tab === room);
        if (r.state === 'failed') throw new Error(r.message || failed);
        if (r.state !== 'done') throw Object.assign(new Error(lost), { unclear: true });
      } else if (kind === 'state') r = clean(r);
      else ended = !!r;
      if (!ended) throw Object.assign(new Error(lost), { unclear: true });
    } catch (e) { error = e; }
    // After a push or an update the next step is only known once the project is read: until then it still runs.
    const known = !error && kind === 'job' && entries === own;
    if (known) await read(p);
    running.delete(k);
    const text = !error ? done(r) : error.status === 0 ? 'The connection was lost. ' + lost : error.code === 'signed_out' ? 'You’re signed out. ' + failed
      : error.code === 'stale' ? 'The project changed since it was read here, so nothing was done. Check it and try again.' : error.message || failed;
    const seen = view?.project === p && tab === room;
    if (seen) {
      if (error) view.problem = { text, connect: { not_connected: 'Connect GitHub', no_identity: 'Set your name' }[error.code] };
      else view.done = text;
      say(error ? '' : text);
    } else ctx.ui.toast((tab === room ? '' : roomName + ' · ') + p + ': ' + text);
    if (entries === own) {
      if (!error && kind === 'state') accept(p, r);
      else { draw(); if (!known) await read(p); }
      if (!error && ctx.inFiles()) void ctx.fm.refresh();
    }
    return error ? null : r;
  }

  async function commit() {
    const s = stateOf(), picks = chosen();
    if (!view || acting() || busy() || view.pull || nextStep(s, picks.length) !== 'commit') return;
    const d = draft(view.project), text = d.message.trim();
    if (!text) {
      view.problem = { text: 'Write a commit message first.' };
      drawFoot();
      return message.focus();
    }
    const n = picks.length, mine = view;
    const r = await write({ kind: 'state', label: `Committing ${plural(n, 'file')}…`, path: 'commit', body: { message: text, paths: picks.map((f) => f.path), stamp: s.stamp }, timeoutMs: 120_000,
      done: (x) => `Committed ${plural(n, 'file')}${x.head ? ' as ' + shortSha(x.head.sha) : ''}.`, failed: 'Nothing was committed.', lost: 'It’s unknown whether the commit was made. Look at the list before you try again.' });
    if (!r) { if (view === mine && message.isConnected && document.activeElement === title) message.focus(); return; }
    // Only the text that was committed goes away, not what was typed since.
    if (d.message.trim() === text) { d.message = ''; if (view === mine) message.value = ''; }
  }
  function push() {
    const a = view?.asking;
    if (!a || acting() || busy()) return;
    return write({ kind: 'job', label: `Pushing to ${a.remote} · ${a.branch}…`, path: 'push', body: a, done: () => `Pushed to ${a.remote} · ${a.branch}.`,
      failed: 'Nothing was pushed.', lost: 'It’s unknown whether the push finished. Look on GitHub before you try again.' });
  }
  function pullIn() {
    const s = stateOf();
    if (!view || acting() || busy() || !repoName(s?.remote) || !s.branch) return;
    return write({ kind: 'job', label: `Updating ${s.branch} from ${s.remote}…`, path: 'pull', body: { remote: s.remote, branch: s.branch }, done: (x) => x.message || `${s.branch} is up to date with GitHub.`,
      failed: 'Nothing was changed.', lost: 'It’s unknown whether the update finished.' });
  }

  // ---- The pull request -----------------------------------------------------------------------------------------------
  function startPull() {
    const s = stateOf();
    if (!view || acting()) return;
    const { pulls } = draft(view.project), k = s.remote + '\n' + s.branch;
    if (!pulls.has(k)) pulls.set(k, { title: s.head.subject || '', body: '', base: s.defaultBranch || '', draft: false });
    view.pull = { remote: s.remote, head: s.branch, text: pulls.get(k) };
    view.problem = null;
    view.done = '';
    drawBody();
    drawFoot();
    view.pullTitle.focus();
  }
  function leavePull() {
    view.pull = null;
    view.problem = null;
    drawBody();
    drawFoot();
    (view.main || title).focus();
  }
  function pullForm() {
    const { text, head } = view.pull, others = stateOf().branches.filter((b) => b !== head);
    const row = (label, id, input) => h('div', { class: 'gitField' }, h('label', { for: id, text: label }), input);
    const input = (id, key, props) => { const e = h(props?.rows ? 'textarea' : 'input', { id, value: text[key], ...props, oninput: () => { text[key] = e.value; view?.pullText?.(); } }); return e; };
    view.pullTitle = input('gitPullTitle', 'title', { maxlength: 256, autocomplete: 'off' });
    const into = input('gitPullBase', 'base', { maxlength: 200, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', list: 'gitPullBases' });
    const check = h('input', { type: 'checkbox', checked: text.draft, onchange: () => { text.draft = check.checked; } });
    // Enter in a field must not write to GitHub: only the button does.
    return h('form', { class: 'gitPull', onsubmit: (e) => e.preventDefault() }, h('h3', { text: 'New pull request' }),
      row('Title', 'gitPullTitle', view.pullTitle), row('Description', 'gitPullBody', input('gitPullBody', 'body', { rows: 5, placeholder: 'What should a reviewer know?' })),
      h('div', { class: 'gitPullEnd' }, row('Merge into', 'gitPullBase', into), h('datalist', { id: 'gitPullBases' }, others.map((b) => h('option', { value: b }))),
        h('label', { class: 'gitDraft' }, check, 'Draft, not ready for review')));
  }
  function drawPullFoot(text, main) {
    const { remote, head, text: t } = view.pull, line = h('span');
    view.pullText = () => { line.textContent = `Opens in ${remote}, from ${head} into ${t.base.trim() || '…'}.`; };
    view.pullText();
    fill(foot, text(line), btn('Cancel', leavePull), main('Create pull request', createPull));
  }
  async function createPull() {
    if (!view?.pull || acting()) return;
    const mine = view, { remote, head, text: t } = mine.pull, p = mine.project, d = draft(p), subject = t.title.trim(), into = t.base.trim();
    const wrong = !subject ? ['Enter a title.', 'gitPullTitle'] : !into || into === head ? ['Enter the branch to merge into. It can’t be the same branch.', 'gitPullBase'] : null;
    if (wrong) {
      mine.problem = { text: wrong[0] };
      drawFoot();
      return panel.querySelector('#' + wrong[1]).focus();
    }
    panel.inert = true;
    const k = remote + '\n' + head;
    const r = await write({ kind: 'pull-request', label: `Creating the pull request in ${remote}…`, path: 'pull-request', body: { remote, head, base: into, title: subject, body: t.body, draft: t.draft },
      done: (x) => {
        d.made.set(k, { number: x.number, url: x.url });
        d.pulls.delete(k);
        if (view?.project === p) { view.pull = null; drawBody(); }
        return `Pull request #${x.number} created.`;
      }, failed: 'No pull request was created.', lost: 'It’s unknown whether the pull request was created. Look on GitHub before you try again.' });
    panel.inert = false;
    if (view === mine) { if (!r && mine.pull) view.pullTitle.focus(); else (foot.querySelector('a') || title).focus(); }
  }

  // ---- The branch menu ---------------------------------------------------------------------------------------------------
  function openMenu(fresh = false) {
    if (!view || acting() || !stateOf()?.repository || stateOf().problem) return;
    view.menu = true;
    view.newBranch = '';
    view.menuProblem = '';
    view.menuKey = '';
    menu.hidden = false;
    branchButton.setAttribute('aria-expanded', 'true');
    drawMenu();
    const target = !fresh && menu.querySelector('.gitBranches button:not([disabled])');
    (target || menu.querySelector('input') || title).focus();
  }
  function closeMenu(back = true) {
    if (!view?.menu) return;
    view.menu = false;
    menu.hidden = true;
    fill(menu);
    branchButton.setAttribute('aria-expanded', 'false');
    if (back) (branchButton.hidden || branchButton.disabled ? title : branchButton).focus();
  }
  function drawMenu() {
    const s = stateOf(), off = busy() || !!acting();
    const key = JSON.stringify([s?.branch, s?.branches, s?.defaultBranch, s?.files.length > 0, off, view.menuProblem]);
    if (!s?.repository || s.problem) return closeMenu();
    if (key === view.menuKey) return;
    view.menuKey = key;
    const had = menu.contains(document.activeElement);
    const field = h('input', { id: 'gitNewBranch', value: view.newBranch, maxlength: 200, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'feature/short-name', disabled: off, oninput: () => { view.newBranch = field.value; } });
    const make = h('button', { type: 'submit', class: 'primary', disabled: off, text: 'Create' });
    const others = s.branches.filter((b) => b !== s.branch);
    fill(menu,
      h('form', { onsubmit: (e) => { e.preventDefault(); return create(); } }, h('label', { for: 'gitNewBranch', text: s.branch ? `New branch from ${s.branch}` : 'New branch from here' }), h('div', { class: 'gitNew' }, field, make)),
      h('p', { class: 'gitMenuProblem', role: 'alert', text: view.menuProblem }),
      off ? h('p', { text: why() }) : s.files.length > 0 && h('p', { text: 'Changes you haven’t committed come along.' }),
      others.length > 0 && [h('h3', { text: 'Switch to' }), h('ul', { class: 'gitBranches', role: 'list' }, others.map((b) => h('li', {},
        h('button', { type: 'button', title: b, disabled: off, onclick: () => go(b, false) }, icon('branch', 15), h('span', { class: 'cut', text: b }), b === s.defaultBranch && h('small', { text: 'default' })))))]);
    if (had) (off ? title : field).focus();
    function create() {
      const text = view.newBranch.trim(), wrong = branchProblem(text, s.branches);
      if (!wrong) return go(text, true);
      view.menuProblem = wrong;
      drawMenu();
    }
  }
  menu.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const all = [...menu.querySelectorAll('.gitBranches button')], i = all.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    all[(i + step + all.length) % all.length].focus();
  });
  async function go(branch, create) {
    if (!view || acting() || busy()) return;
    const mine = view, typed = mine.newBranch;
    closeMenu();
    const r = await write({ kind: 'state', label: create ? `Creating ${branch}…` : `Switching to ${branch}…`, path: 'branch', body: { name: branch, create },
      done: () => (create ? `Created ${branch}.` : `Switched to ${branch}.`), failed: 'The branch was not changed.', lost: 'It’s unknown whether the branch was changed.' });
    // A refused name stays in the field, with the reason beside it.
    if (!r && create && view === mine && !mine.menu) {
      const reason = mine.problem?.text || '';
      mine.problem = null;
      openMenu(true);
      mine.newBranch = typed;
      mine.menuProblem = reason;
      drawMenu();
      drawFoot();
    }
  }

  // The connection may have been made or changed in the settings dialog above this one.
  document.querySelector('#settings')?.addEventListener('close', () => {
    if (!view) return;
    const g = ctx.github.state();
    if (view.problem?.connect === 'Connect GitHub' ? g?.connected : view.problem?.connect && g?.name && g.email) view.problem = null;
    drawFoot();
    setTimeout(holdFocus);
  });
  client.addBusyCheck(() => running.size > 0);        // no silent sign-in round trip meanwhile
  client.subscribe(watch);

  return { open, button, draw, read, known: (p) => entries.has(p) };
}
