// The workspace: a panel at the right of the chat with the folder's files, the changes of an answer, a web
// page from the folder and the commands that ran. It belongs to the folder of the open conversation and
// follows it. In a wide window it stands beside the chat; otherwise it covers the chat, which keeps its
// place and its draft. While it is closed nothing is read. Rules: js/workspace.js.

const search = new URL(import.meta.url).search;
const [{ default: filesTab }, { default: previewTab }, { default: outputTab }] = await Promise.all([
  import('./workspacefiles.js' + search), import('./workspacepreview.js' + search), import('./workspaceoutput.js' + search)]);
const LABELS = { files: ['Files', 'folder'], changes: ['Changes', 'diff'], preview: ['Preview', 'globe'], output: ['Output', 'tool'] };

export default function workspaceView(ctx) {
  const { h, icon, fill, $, astra, clock } = ctx.dom;
  const { client } = ctx;
  const rules = ctx.workspaceRules;
  const chat = $('#chat'), wide = matchMedia(`(min-width:${rules.BESIDE}px)`);
  const settings = rules.createSettings((() => { try { return globalThis.localStorage; } catch { return null; } })());
  const news = rules.createNews();
  let shown = null;                    // the tab on show; null while the panel is closed
  let away = false;                    // Files was on show since the last draw

  /** The folder of the open conversation: { id, category, path, name }, or null without one. */
  function place() {
    const conv = ctx.current(), path = ctx.folderPath(conv), category = client.state.category;
    return path ? { id: category + '\n' + path, category, path, name: ctx.folderName(conv) } : null;
  }
  const visible = (tab) => shown === tab && !ctx.inFiles();
  const internetKey = () => { const p = place(); return p ? p.category + ':' + p.path : ''; };

  const files = filesTab(ctx, { place, visible: () => visible('files'), saved: () => preview.changed(),
    preview(page) { select('preview', true); void preview.open(page); }, visit: (conv) => ctx.leave(() => ctx.choose(conv.id), conv) });
  const preview = previewTab(ctx, { place, visible: () => visible('preview'), internet: () => settings.internet(internetKey()), setInternet: (on) => settings.setInternet(internetKey(), on) });
  const output = outputTab(ctx);
  const changes = changesTab();
  const tabs = { files, changes, preview, output };

  // ---- Changes: an answer picker around the reviewer of changesview.js -----------------------------------
  function changesTab() {
    let newest = null;                 // the newest answer when the one on show was chosen
    const picker = h('select', { 'aria-label': 'Answer', onchange: () => pick(picker.value) });
    const git = ctx.git.button('wsGit', 'plain', () => ctx.liveProject(ctx.current()), true);
    const state = h('div', { class: 'wsState' });
    const review = ctx.changes.reviewer({ name: 'wsChanges', rest: () => picker.focus({ preventScroll: true }), hold() {}, gone: () => { review.end(); }, left: () => { review.end(); newest = null; draw(); }, listed: () => draw() });
    const body = h('div', { class: 'wsReview' }, h('div', { class: 'wsAnswer' }, review.meta, review.notes), review.body, review.problem, review.foot, review.live);
    const chooser = h('label', { class: 'wsPicker' }, picker, icon('down', 15));
    const node = h('div', { class: 'wsChanges' }, h('div', { class: 'wsChoose' }, chooser, git), state, body);

    function pick(id) {
      if (review.id() === id) return;
      review.end();
      if (review.begin(id)) void review.loadDetail();
      draw();
    }
    function draw() {
      if (!visible('changes')) return;
      const { state: known, reviews } = ctx.changes.known(), last = reviews.at(-1)?.messageId ?? null;
      const messages = new Map((client.state.current?.messages || []).map((m) => [m.id, m]));
      const options = [...reviews].reverse().map((r) => {
        const m = messages.get(r.messageId), n = r.files.length;
        return [r.messageId, [m && ctx.speaker(m).name, m && clock(m.createdAt), n ? n + (n === 1 ? ' file' : ' files') : 'Incomplete', r.messageId === last && 'newest'].filter(Boolean).join(' · ')];
      });
      const key = JSON.stringify(options);
      if (picker.dataset.key !== key) { picker.dataset.key = key; fill(picker, options.map(([value, text]) => h('option', { value, text }))); }
      // The newest answer is followed until the reader picks an earlier one.
      if (last !== null && (!review.id() || (last !== newest && review.id() === newest && !review.asking()))) { newest = last; if (review.id() !== last) { pick(last); return; } }
      newest = last;
      if (review.id()) picker.value = review.id();
      const why = reviews.length ? '' : !client.state.current ? 'No conversation is open\nStart one to see what its answers change.' : known === 'loading' ? 'Loading changes…'
        : known === 'failed' ? 'The changes couldn’t be loaded\nCheck the connection and try again.' : known === 'missing' ? 'Changes aren’t available\nThis server doesn’t keep what an answer changed.'
          : 'No changes yet\nWhen an answer changes files, they show here with what was added and removed.';
      if (state.dataset.why !== why) {
        state.dataset.why = why;
        const [head, text] = why.split('\n');
        fill(state, !text ? h('p', { class: 'loading', role: 'status', text: head }) : [h('strong', { text: head }), h('p', { text }),
          known === 'failed' && h('button', { type: 'button', class: 'secondary', text: 'Try again', onclick: () => ctx.changes.read() })]);
      }
      state.hidden = !why;
      body.hidden = !!why;
      chooser.hidden = !!why;
    }
    return { node, draw, show: draw, follow() {} };
  }

  // ---- The panel ---------------------------------------------------------------------------------------------
  const toggle = h('button', { type: 'button', id: 'workspaceOpen', 'aria-expanded': 'false', 'aria-controls': 'workspace', title: 'Files, changes, preview and output beside the chat',
    onclick: () => (settings.state.open ? close() : open(true)) }, icon('panel', 18), h('span', { text: 'Workspace' }));
  toggle.setAttribute('aria-label', 'Workspace');
  $('#bypass').after(toggle);

  const backState = h('span', { class: 'wsBackState' });
  const back = h('button', { type: 'button', class: 'plain wsBack', 'aria-label': 'Back to chat', title: 'Back to chat', onclick: () => close() }, icon('back', 18), h('span', { text: 'Chat' }), backState);
  const tabButtons = rules.TABS.map((id) => h('button', { type: 'button', role: 'tab', id: 'wsTab-' + id, 'aria-controls': 'wsPane-' + id, 'aria-selected': 'false', tabIndex: -1, onclick: () => select(id) },
    icon(LABELS[id][1], 16), h('span', { text: LABELS[id][0] })));
  const tablist = h('div', { class: 'wsTabs', role: 'tablist', 'aria-label': 'Workspace' }, tabButtons);
  const panes = rules.TABS.map((id) => h('div', { class: 'wsPane', role: 'tabpanel', id: 'wsPane-' + id, 'aria-labelledby': 'wsTab-' + id, hidden: true }, tabs[id].node));
  const nothing = h('div', { class: 'wsState', hidden: true });
  const divider = h('div', { class: 'wsDivider', role: 'separator', tabIndex: 0, 'aria-orientation': 'vertical', 'aria-controls': 'workspace', 'aria-label': 'Width of the workspace', title: 'Drag, or use the arrow keys' });
  const panel = h('section', { id: 'workspace', class: 'workspace', 'aria-label': 'Workspace', hidden: true }, divider,
    h('div', { class: 'wsHead' }, back, tablist, h('button', { type: 'button', class: 'icon wsClose', title: 'Close the workspace', 'aria-label': 'Close the workspace', onclick: () => close() }, icon('close', 17))), nothing, panes);
  chat.append(panel);

  tablist.addEventListener('keydown', (e) => {
    const i = tabButtons.indexOf(e.target), n = tabButtons.length;
    const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key];
    if (i < 0 || next === undefined) return;
    e.preventDefault();
    select(rules.TABS[next], true);
  });

  function select(id, focus = false) {
    if (shown === id) return;
    shown = id;
    settings.set({ tab: id });
    rules.TABS.forEach((x, i) => {
      tabButtons[i].setAttribute('aria-selected', String(x === id));
      tabButtons[i].tabIndex = x === id ? 0 : -1;
    });
    if (focus) tabButtons[rules.TABS.indexOf(id)].focus({ preventScroll: true });
    paint();
    if (place()) tabs[id].show();
    else if (nothing.hidden) tabs[id].draw?.();
  }
  /** What stands in the panel: the chosen tab, or why there is no folder. */
  function paint() {
    const conv = ctx.current(), here = !!place();
    // Output and Changes belong to the conversation: they are there without its folder too.
    const why = here || (conv && ['changes', 'output'].includes(shown)) ? '' : conv?.projectDetached ? 'This project was removed\nIts files are in Trash, in Files.'
      : client.state.busy.conversation || client.state.busy.list || client.state.busy.state ? 'Loading…' : 'No conversation is open\nStart one to see its files here.';
    if (nothing.dataset.why !== why) {
      nothing.dataset.why = why;
      const [head, text] = why.split('\n');
      fill(nothing, text ? [h('strong', { text: head }), h('p', { text })] : h('p', { class: 'loading', role: 'status', text: head }));
    }
    nothing.hidden = !why;
    panes.forEach((p, i) => { p.hidden = !!why || rules.TABS[i] !== shown; });
  }

  /** Beside the chat or over it, and how wide. */
  function layout() {
    const on = settings.state.open, had = document.activeElement;
    panel.hidden = !on;
    toggle.setAttribute('aria-expanded', String(on));
    chat.classList.toggle('wsBeside', on && wide.matches);
    chat.classList.toggle('wsCover', on && !wide.matches);
    measure();
    // What is under the panel cannot keep the focus.
    if (on && !wide.matches && chat.contains(had) && !panel.contains(had)) back.focus({ preventScroll: true });
  }
  function measure() {
    if (!settings.state.open || !wide.matches) return;
    const { min, max, now } = rules.panelWidth(settings.state.width, chat.clientWidth);
    chat.style.setProperty('--ws-width', now + 'px');
    divider.setAttribute('aria-valuemin', min);
    divider.setAttribute('aria-valuemax', max);
    divider.setAttribute('aria-valuenow', now);
    divider.setAttribute('aria-valuetext', now + ' pixels');
    return { min, max, now };
  }
  /** by: the person asked for it; otherwise it was open at the last visit, and no focus moves. */
  function open(by = false) {
    if (by) settings.set({ open: true });
    layout();
    news.forget();
    shown = null;
    select(settings.state.tab);
    if (by && !wide.matches) tabButtons[rules.TABS.indexOf(shown)].focus({ preventScroll: true });
    draw();
  }
  function close() {
    const inside = panel.contains(document.activeElement);
    settings.set({ open: false });
    shown = null;
    preview.close();
    layout();
    if (inside) toggle.focus({ preventScroll: true });
  }
  wide.addEventListener('change', layout);
  new ResizeObserver(() => { if (chat.clientWidth) measure(); }).observe(chat);

  // ---- The divider -----------------------------------------------------------------------------------------------
  const widen = (width) => { settings.state.width = width; settings.state.width = measure()?.now ?? width; };
  divider.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    e.preventDefault();
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(e.pointerId);
    const right = panel.getBoundingClientRect().right, off = panel.getBoundingClientRect().left - e.clientX;
    chat.classList.add('wsDragging');            // the page in the frame must not take the pointer
    const move = (m) => widen(right - m.clientX - off);
    const done = () => {
      divider.removeEventListener('pointermove', move);
      chat.classList.remove('wsDragging');
      settings.set({});
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('lostpointercapture', done, { once: true });
  });
  divider.addEventListener('keydown', (e) => {
    const { min, max, now } = measure() || {};
    const next = { ArrowLeft: now + (e.shiftKey ? 80 : 20), ArrowRight: now - (e.shiftKey ? 80 : 20), Home: min, End: max }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    widen(next);
    settings.set({});
  });

  // ---- Following the conversation ------------------------------------------------------------------------------------
  /** Files changed: by an answer that has ended, or by an undo. */
  function changed() {
    if (!shown) return;
    files.refresh(true);
    preview.changed();
  }
  function draw() {
    if (!settings.state.open) return;
    if (ctx.inFiles()) { away = true; return; }
    if (!shown) { open(); return; }              // open since the last visit
    const known = ctx.changes.known();
    paint();
    files.follow();
    preview.follow();
    if (news.answers(client.state.current, known.state === 'ready' ? known.reviews.map((r) => r.messageId) : null)) changed();
    else if (away && shown === 'files') files.refresh();
    away = false;
    if (nothing.hidden) tabs[shown].draw?.();
    const asks = client.pendingApprovals().length > 0;
    if (backState.hidden === asks || !backState.dataset.drawn) {
      backState.dataset.drawn = '1';
      backState.hidden = !asks;
      fill(backState, asks && [astra('waiting'), h('span', { text: 'Needs approval' })]);
      back.setAttribute('aria-label', asks ? 'Back to chat, an approval is waiting' : 'Back to chat');
    }
  }

  return {
    draw, changed, dirty: files.dirty,
    /** next(), after asking when leaving for this conversation (or none) would throw away unsaved edits. */
    guard(next, conv) { files.guard(next, conv ? client.state.category + '\n' + ctx.folderPath(conv) : null); },
    /** Something in the chat needs the person: the panel gives way when it covers the chat. */
    uncover() { if (settings.state.open && !wide.matches) close(); },
  };
}
