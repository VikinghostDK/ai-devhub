// The workspace page: the design's "Slip" (design/a/app.html) on top of the logic in /js/client.js,
// /js/files.js, /js/mcp.js and /js/skills.js. Every module is loaded with the page's version, so a
// release never mixes old and new files (the /js/ files are cached for a day).

const v = encodeURIComponent(document.body.dataset.v || '');
const load = (p) => import(p + '?v=' + v);
const [clientMod, filesMod, mcpMod, skillsMod, dom, uiMod, threadMod, modelsMod, serversMod, mcpViewMod, skillsViewMod, filesViewMod, activityMod, settingsMod, connectionsMod, qrMod, memoryMod, memoryViewMod, diffMod, changesViewMod, gitMod, gitViewMod, githubViewMod, noticesMod, workspaceMod, workspaceViewMod,
  serverStatusMod, serverViewMod, waitingMod] = await Promise.all([
  load('/js/client.js'), load('/js/files.js'), load('/js/mcp.js'), load('/js/skills.js'),
  load('/app/js/dom.js'), load('/app/js/ui.js'), load('/app/js/thread.js'), load('/app/js/models.js'), load('/app/js/servers.js'),
  load('/app/js/mcpview.js'), load('/app/js/skillsview.js'), load('/app/js/filesview.js'),
  load('/app/js/activity.js'), load('/app/js/settings.js'), load('/app/js/connections.js'), load('/app/js/qr.js'),
  load('/js/memory.js'), load('/app/js/memoryview.js'),
  load('/js/diff.js'), load('/app/js/changesview.js'),
  load('/js/git.js'), load('/app/js/gitview.js'), load('/app/js/githubview.js'),
  load('/js/notices.js'),
  load('/js/workspace.js'), load('/app/js/workspaceview.js'),
  load('/js/serverstatus.js'), load('/app/js/serverview.js'),
  load('/app/js/waiting.js'),
]);

const { h, icon, fill, $, all, clock } = dom;
const sessionBar = h('div', { id: 'sessionBar', role: 'status', hidden: true });
document.body.prepend(sessionBar);
const connection = h('div', { id: 'connection', role: 'status', hidden: true });
$('#chat header').after(connection);
$('.headstatus').setAttribute('role', 'status');
const client = clientMod.createClient({
  // Signing out goes to the landing page's "signed out" state instead of the bare first page.
  fetch: (...a) => globalThis.fetch(...a),
});
const fm = filesMod.createFileManager(client);
const mcp = mcpMod.createMcp(client);
const skills = skillsMod.createSkills(client);

const PROVIDERS = clientMod.PROVIDERS;                       // claude, chatgpt, gemini: speaker 0, 1, 2
const NAMES = threadMod.NAMES;
const mobile = matchMedia('(max-width: 900px)');
const library = $('#drawer'), scroll = $('#scroll'), search = $('#library .search input'), input = $('#chat textarea');
const mode = $('.mode select'), rooms = $('#rooms');
const defaultPlaceholder = input.placeholder;

const ctx = {
  dom, client, fm, mcp, skills, memory: memoryMod, diff: diffMod, gitRules: gitMod, workspaceRules: workspaceMod, serverStatus: serverStatusMod, jobs: gitMod.createJobs(client),
  renderMarkdown: clientMod.renderMarkdown, isInlineImage: clientMod.isInlineImage,
  previewKind: filesMod.previewKind, highlight: threadMod.highlight, createFileManager: filesMod.createFileManager,
  skillsState: () => skills.state,
  inFiles: () => !$('#storage').hidden,
  focusComposer: () => { if (!ctx.inFiles() && !input.disabled) input.focus({ preventScroll: true }); },
  focusFallback: () => { (ctx.inFiles() ? $('#findFile') : input).focus({ preventScroll: true }); },
  address: (s) => s.user + '@' + (String(s.host).includes(':') ? '[' + s.host + ']' : s.host) + ':' + s.port,
  via: (s) => (s.jump ? ' via ' + s.jump : ''),
  categoryName: () => (client.state.categories.find((c) => c.id === client.state.category) || {}).title || '',
  current: () => client.state.current && client.state.current.conversation,
  /** The folder a conversation works in: its project, or its own folder (named by its title). */
  folderName: (conv) => (conv ? conv.project || conv.title || 'New conversation' : 'New conversation'),
  /** Its path; '' when its project is gone, even if another project has taken the name since. */
  folderPath: (conv) => (!conv || conv.projectDetached ? '' : conv.project ? 'projects/' + conv.project : 'conversations/' + conv.id),
  /** The project it belongs to now, or null. */
  liveProject: (conv) => (conv && !conv.projectDetached && conv.project) || null,
  modelName(provider, id) {
    if (!id) return '';
    const p = client.provider(provider);
    const m = p && p.models.find((x) => x.id === id);
    return m ? m.resolves || m.label : String(id);
  },
  /** Who wrote a message: { index (of its mark), name }. */
  speaker(m) {
    const index = PROVIDERS.indexOf(m.author);
    return { index, name: ctx.team.speaker(m, ctx.current()) || NAMES[index] || m.author };
  },
  /** next(), after asking when it would throw away unsaved edits. conv: the conversation it leads to. */
  leave: (next, conv) => ctx.files.guard(() => ctx.workspace.guard(next, conv)),
  choose: (id) => choose(id),
  draw: () => schedule(),
};
ctx.ui = uiMod.default(ctx);
const { toast, dialog, form, promptBox } = ctx.ui;
ctx.changes = changesViewMod.default(ctx);
ctx.thread = threadMod.default(ctx);
ctx.models = modelsMod.default(ctx);
ctx.servers = serversMod.default(ctx);
ctx.mcpView = mcpViewMod.default(ctx);
ctx.skillsView = skillsViewMod.default(ctx);
ctx.memoryView = memoryViewMod.default(ctx);
ctx.git = gitViewMod.default(ctx);
ctx.files = filesViewMod.default(ctx);
ctx.tabs = () => [...client.state.categories].sort((a, b) => a.order - b.order);
ctx.settings = settingsMod.default(ctx, qrMod, switchRoom);
ctx.serverView = serverViewMod.default(ctx);
ctx.github = githubViewMod.default(ctx);
ctx.connections = connectionsMod.default(ctx, PROVIDERS, NAMES);
ctx.workspace = workspaceViewMod.default(ctx);
const activity = activityMod.default(ctx, openActivity);
ctx.noticeKinds = noticesMod.KINDS;
ctx.notices = noticesMod.createNotices({
  storage: (() => { try { return globalThis.localStorage; } catch { return null; } })(),
  locks: navigator.locks || null, Notification: globalThis.Notification, secure: globalThis.isSecureContext, userAgent: navigator.userAgent,
  setTimeout: (f, ms) => setTimeout(f, ms),
  viewing: () => (document.hidden || ctx.inFiles() || !client.state.current ? null :
    { category: client.state.category, id: client.state.current.conversation.id, current: client.state.current }),
  tabTitle: (id) => client.state.categories.find((c) => c.id === id)?.title || '',
  open: (category, id) => { window.focus(); if (client.state.categories.some((c) => c.id === category)) openActivity(category, id); },
  refresh: () => client.refreshActivity(),
});
client.onActivity((list, askedAt) => ctx.notices.read(list, askedAt));

// ---- Categories --------------------------------------------------------------------------------
let roomsKey = '';
function drawRooms(s) {
  const key = JSON.stringify([s.categories, s.category]);
  if (key === roomsKey) return;
  roomsKey = key;
  const focused = rooms.contains(document.activeElement) && document.activeElement.dataset.id;
  const tabs = ctx.tabs();
  fill(rooms, tabs.map((c, i) => h('button', { 'data-room': i % 4, 'data-id': c.id, title: c.title, 'aria-pressed': String(c.id === s.category) },
    icon(dom.tabIcons.includes(c.icon) ? c.icon : 'folder', 21), h('span', { class: 'cut', text: c.title }))));
  const i = tabs.findIndex((c) => c.id === s.category);
  document.body.dataset.category = String(Math.max(0, i) % 4);
  $('#roomName').textContent = $('#roomName').title = ctx.categoryName();
  if (focused) [...rooms.children].find(b => b.dataset.id === focused)?.focus();
  if (i >= 0) rooms.children[i].scrollIntoView({ block: 'nearest' });
}
rooms.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-id]');
  if (!b) return;
  ctx.leave(() => switchRoom(b.dataset.id));
});

async function switchRoom(id) {
  const files = ctx.inFiles();
  search.value = '';
  toggleDrawer(false);
  await goCategory(id);
  if (files) ctx.files.navigate(ctx.folderPath(ctx.current()) || null);
  if (library.inert) $(files ? '#projectMenu' : '#menu').focus();
}

async function goCategory(id, conversationId) {
  if (client.state.search) client.search('');
  ctx.models.reset();
  // The composer belongs to the category and the conversation together: it changes at once.
  input.value = newDrafts[id] || '';
  draftFor = id + ':';
  chosenSince = false;
  const pending = client.selectCategory(id);
  await pending;
  if (client.state.category !== id) return;
  if (conversationId) await choose(conversationId);
  else if (!chosenSince) await openNewest();   // the owner may have picked one while the category loaded
}
let chosenSince = false;

function openActivity(category, id) {
  ctx.leave(async () => {
    toggleDrawer(false);
    ctx.workspace.uncover();
    if (category !== client.state.category) {
      search.value = '';
      goChat();
      await goCategory(category, id);
    } else await choose(id);
    requestAnimationFrame(() => {
      if (ctx.current()?.id === id && client.pendingApprovals().length) ctx.thread.reviewPending();
    });
  }, category === client.state.category ? client.state.conversations.find((c) => c.id === id) : null);
}
/** A category opens on its newest conversation; with none, on an empty one that is made when used. */
async function openNewest() {
  if (client.state.current || !client.state.conversations.length) return;
  await client.openConversation(client.state.conversations[0].id);
}

// ---- The library: conversation list, plan usage, skills, MCP, updates --------------------------
let listKey = '';
function drawList(s) {
  const cur = s.current && s.current.conversation.id;
  const key = JSON.stringify([s.conversations.map((c) => [c.id, c.title, c.updatedAt, c.busy, c.archived]), cur, s.archived, s.search, s.busy.list]);
  if (key === listKey) return;
  listKey = key;
  const list = $('#list');
  const out = [];
  const archive = h('button', { 'data-archived': s.archived ? '0' : '1' },
    icon(s.archived ? 'back' : 'archive', 16), s.archived ? 'Back to conversations' : 'Archived', !s.archived && icon('right', 14));
  if (s.archived) out.push(archive, h('h2', { text: 'Archived' }));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const t0 = today.getTime(), t1 = t0 - 86400000;
  let last = '';
  for (const c of s.conversations) {
    const group = s.archived ? 'Archived' : c.updatedAt >= t0 ? 'Today' : c.updatedAt >= t1 ? 'Yesterday' : 'Earlier';
    if (last !== group && !s.archived) out.push(h('h2', { text: group }));
    last = group;
    out.push(h('button', { 'data-id': c.id, 'aria-current': String(c.id === cur) }, icon('chat', 15), h('span', { text: c.title || 'New conversation' }),
      group === 'Today' ? h('time', { text: clock(c.updatedAt) }) : null));
  }
  if (!s.conversations.length) out.push(h('p', { class: 'muted', role: 'status',
    text: s.busy.list ? 'Loading conversations…' : s.search ? 'No matching conversations.' : s.archived ? 'Nothing archived yet.' : 'No conversations yet.' }));
  if (!s.archived && !s.search) out.push(archive);
  const focused = document.activeElement;
  const wasArchive = focused.matches('#list [data-archived]');
  const previous = list.contains(focused) && focused.dataset.id;
  fill(list, out);
  if (wasArchive) archive.focus();
  else if (previous) [...list.querySelectorAll('[data-id]')].find((b) => b.dataset.id === previous)?.focus();
}
$('#list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.archived) { client.showArchived(b.dataset.archived === '1'); return; }
  ctx.leave(() => choose(b.dataset.id), client.state.conversations.find((c) => c.id === b.dataset.id));
});
search.addEventListener('input', () => client.search(search.value));

async function choose(id) {
  chosenSince = true;
  toggleDrawer(false);
  goChat();
  if (!client.state.current || client.state.current.conversation.id !== id) await client.openConversation(id);
  input.focus();
}

let usageKey = '';
function drawUsage(s) {
  const key = JSON.stringify(s.providers.map((p) => [p.id, p.signedIn, p.limits, p.detail, s.signins?.[p.id]?.state]));
  if (key === usageKey) return;
  usageKey = key;
  const section = $('.usage');
  for (const row of all(':scope > :not(.planHeading)', section)) row.remove();
  if (s.providers.some(p => p.signedIn)) section.append(h('h2', { text: 'Plan remaining' }));
  for (const id of PROVIDERS) {
    const p = s.providers.find((x) => x.id === id);
    if (!p) continue;
    const limits = (p.limits || []).filter((l) => l.usedPercent != null && l.usedPercent !== '' && Number.isFinite(Number(l.usedPercent)));
    const used = limits.length ? Math.max(...limits.map((l) => Number(l.usedPercent))) : null;
    const left = used === null ? null : Math.max(0, Math.min(100, Math.round(100 - used)));
    const known = p.signedIn && left !== null;
    const index = PROVIDERS.indexOf(id);
    const row = h('div', { class: 'plan' }, h('span', { class: 'providerName' }, dom.mark(index), NAMES[index]),
      known && h('progress', { max: 100, value: left, 'aria-hidden': 'true' }),
      p.signedIn ? h('span', { text: known ? left + '%' : 'No data' }) :
        h('button', { class: 'connectOne', 'aria-haspopup': 'dialog', 'aria-label': 'Sign in to ' + NAMES[PROVIDERS.indexOf(id)],
          onclick: () => ctx.connections.open(id) }, ctx.connections.pending(id) ? 'Continue' : 'Sign in', icon('right', 13)));
    row.title = !p.signedIn ? p.detail || 'Not signed in' : limits.map((l) => `${l.label}: ${Math.round(l.usedPercent)}% used` + (l.resetsAt ? ', resets ' + dom.timestamp(l.resetsAt * 1000) : '')).join('\n');
    section.append(row);
  }
}

let sideKey = '';
function drawSideButtons() {
  // Only servers that are on and ready are used by the AIs; those that are on but not ready are named
  // as such, never as active.
  const live = mcp.state.servers.filter((x) => x.enabled && x.state === 'ready').map((x) => x.name);
  const waiting = mcp.state.servers.filter((x) => x.enabled && x.state !== 'ready').length;
  const on = skills.state.skills.filter((x) => x.enabled && !x.problem).length;
  const byProgram = { claude: 'claude', codex: 'chatgpt', agy: 'gemini' };
  const failedIds = new Set((client.state.programs || []).filter((g) => g.result === 'failed' || g.result === 'kept').map((g) => byProgram[g.program]));
  for (const p of client.state.providers) if (/(^| · )Program /.test(p.detail || '')) failedIds.add(p.id);
  const failed = client.state.providers.filter((p) => failedIds.has(p.id));
  const key = JSON.stringify([live, waiting, on, failed.map((p) => p.id)]);
  if (key === sideKey) return;
  sideKey = key;
  const mcpOpen = $('#mcpOpen');
  fill(mcpOpen, h('span', {}, icon('plug', 17), 'MCP servers', icon('right', 14)),
    h('small', { class: 'cut', text: live.length ? live.join(' · ') : 'None active' }),
    waiting ? h('small', { class: 'waiting', text: `${waiting} on, not ready` }) : null);
  mcpOpen.title = (live.join(', ') || 'Manage MCP servers') + (waiting ? `\n${waiting} switched on but not ready: not used until a check passes` : '');
  fill($('#skillsOpen'), h('span', {}, icon('skill', 17), 'Skills', h('em', { text: on + ' on' }), icon('right', 14)));
  const up = $('#updates');
  up.hidden = !failed.length;
  if (failed.length) fill(up, icon('restore', 16), (failed.length > 1 ? failed.length + ' updates' : failed[0].label + ' update') + ' failed', icon('right', 14));
}
$('#mcpOpen').onclick = () => ctx.mcpView.list();
$('#skillsOpen').onclick = () => ctx.skillsView.list();
$('#updates').onclick = () => ctx.models.showUpdates();
$('#manageModels').append(icon('right', 13));

// ---- Header ------------------------------------------------------------------------------------
// The line under the title: the folder and, in a project, its shared memory and Git.
const memoryOpen = h('button', { type: 'button', id: 'memoryOpen', hidden: true, 'aria-haspopup': 'dialog',
  onclick: () => { const project = ctx.liveProject(ctx.current()); if (project) ctx.memoryView.open(project, memoryOpen); } }, icon('memory', 15), h('span', { text: 'Memory' }));
const contextLine = h('div', { class: 'contextLine' });
$('#location').before(contextLine);
contextLine.append($('#location'), h('span', { class: 'contextDot', 'aria-hidden': 'true', text: '·' }), memoryOpen,
  h('span', { class: 'contextDot', 'aria-hidden': 'true', text: '·' }), ctx.git.button('gitOpen', '', () => ctx.liveProject(ctx.current()), true));
let headKey = '';
function drawHead(s) {
  const conv = ctx.current();
  const pending = client.pendingApprovals().length;
  const writing = [...new Set(s.current?.messages.filter((m) => m.status === 'running')
    .map((m) => ctx.team.speaker(m) || NAMES[PROVIDERS.indexOf(m.author)]).filter(Boolean))];
  const status = s.busy.conversation ? 'Loading…' : pending ? 'Awaiting approval' :
    writing.length ? writing.join(', ') + ' working' : conv?.busy ? 'Working' : 'Ready';
  const retrying = s.stream === 'retrying' && !s.reauth;
  if (connection.hidden === retrying) {
    connection.hidden = !retrying;
    fill(connection, retrying && [icon('restore', 15), 'Reconnecting…']);
  }
  const servers = conv ? conv.servers || [] : [];
  const key = JSON.stringify([conv && [conv.id, conv.title, conv.project, !!conv.projectDetached, conv.archived, conv.bypass, servers, conv.via], s.servers.map((x) => [x.name, x.jump]), status, retrying, ctx.categoryName(), ctx.inFiles()]);
  if (key === headKey) return;
  headKey = key;
  const title = conv ? conv.title || 'New conversation' : 'New conversation';
  fill($('#chat h1'), conv?.archived && icon('archive', 15), title);
  $('#chat h1').title = (conv?.archived ? 'Archived · ' : '') + title;
  more.hidden = !conv;
  const loc = $('#location');
  const detached = !!conv?.projectDetached, project = ctx.liveProject(conv);
  fill(loc, icon('folder', 15), h('span', { class: 'cut', text: ctx.folderName(conv) }), detached && h('span', { class: 'gone', text: '(removed)' }));
  loc.title = detached ? `${ctx.folderName(conv)} (removed). Open Files to see your projects and Trash.` : 'Open files in ' + ctx.folderName(conv);
  loc.setAttribute('aria-label', loc.title);
  memoryOpen.hidden = !project;
  memoryOpen.title = project ? 'Memory for ' + project : '';
  memoryOpen.setAttribute('aria-label', memoryOpen.title);
  const currentStatus = $('.headstatus');
  currentStatus.textContent = retrying && status === 'Ready' ? '' : status;
  currentStatus.classList.toggle('liveChat', !!pending || !!writing.length || !!conv?.busy);
  currentStatus.classList.toggle('needsApproval', !!pending);
  const sw = $('#bypass');
  const on = !!(conv && conv.bypass);
  sw.setAttribute('aria-checked', String(on));
  sw.title = on ? 'Bypass is on. Turn off to ask before commands.' : 'Bypass is off. Ask before running commands.';
  ctx.servers.drawRoutes();
}
$('#location').onclick = () => ctx.files.navigate(ctx.folderPath(ctx.current()) || null);

// Conversation actions: rename, archive, delete. Not in the design; built like its file action menu.
const more = dom.mini('options', 'Conversation actions', 'more');
more.setAttribute('aria-haspopup', 'dialog');
$('#chat header .space').before(more);
more.addEventListener('click', () => {
  const conv = ctx.current();
  if (!conv) return;
  const action = (id, label, symbol, disabled = false) => h('button', { type: 'button', class: id === 'delete' ? 'choice danger' : 'choice', 'data-do': id, disabled }, icon(symbol), label);
  dialog(conv.title || 'New conversation', [action('rename', 'Rename', 'edit'), action('archive', conv.archived ? 'Restore from archive' : 'Archive', conv.archived ? 'restore' : 'archive'),
    h('hr'), action('delete', 'Delete', 'trash', conv.busy)], (id) => {
    promptBox.close();
    if (id === 'rename') form('Rename', [h('label', { for: 'entryName', text: 'Name' }), h('input', { id: 'entryName', required: true, maxlength: '200', autocomplete: 'off', value: conv.title })],
      'Rename', async () => { const name = $('#entryName').value.trim(); if (!name) return 'Enter a name.'; if (!(await client.updateConversation({ title: name }))) return client.state.error?.message || 'Could not rename.'; });
    if (id === 'archive') client.updateConversation({ archived: !conv.archived }).then(() => client.loadConversations());
    if (id === 'delete') form('Delete this conversation?', h('p', { text: `“${conv.title}” and its messages will be deleted. Files in its folder go to Trash.` }), 'Delete', async () => {
      await client.deleteConversation();
      if (ctx.current()) return client.state.error?.message || 'Could not delete.';
      await openNewest();
    });
  }, more);
});

// ---- Composer ----------------------------------------------------------------------------------
let imageOn = false;
const newDrafts = Object.create(null);      // per category: the text typed before a conversation exists
let draftFor;              // "category:conversation id" whose draft is in the box

function selectedProviders(conv) {
  return (conv?.mode === 'team' ? conv.members : conv?.participants || ctx.models.parts()).map(p => p.provider);
}

let composerKey = '';
function drawComposer(s) {
  const conv = ctx.current();
  const id = conv ? conv.id : null;
  const where = (s.category || '') + ':' + (id || '');
  if (where !== draftFor) {
    draftFor = where;
    input.value = id ? client.draft() : newDrafts[s.category] || '';
    imageOn = false;
  }
  const parts = selectedProviders(conv);
  const names = parts.map((p) => NAMES[PROVIDERS.indexOf(p)]);
  const saving = ctx.models.saving();
  const team = ctx.team.enabled() && ctx.team.members();
  const key = JSON.stringify([where, parts, team, ctx.models.localMode(), conv && [conv.busy, conv.mode, conv.participants], saving, imageOn, s.attachments.map((f) => f.id), s.uploads.map((u) => [u.name, u.status, u.error, u.percent]), s.busy.send]);
  if (key === composerKey) return;
  composerKey = key;
  const pick = $('#pick');
  const m = conv ? conv.mode : ctx.models.localMode();
  const role = m === 'lead' ? ' leads' : m === 'compare' ? ' merges' : '';
  ctx.team.hide();
  input.placeholder = team ? 'Message ' + (team[0].name.length > 18 ? 'your lead' : team[0].name) + ' or type @…' : m === 'compare' ? 'Ask for independent answers…' :
    m === 'lead' ? 'Message ' + names[0] + ', your lead…' : defaultPlaceholder;
  pick.classList.toggle('hasRole', !!role || !!team);
  pick.classList.toggle('hasTeam', !!team);
  fill(pick.querySelector('span'), team ? [dom.mark(PROVIDERS.indexOf(parts[0])), h('strong', { class: 'cut', text: team[0].name }),
    team.length > 1 && h('small', { text: '+' + (team.length - 1) })] : role ? [dom.mark(PROVIDERS.indexOf(parts[0])), names[0] + role,
    names.length > 1 && h('small', { text: '+' + (names.length - 1) })] : names.join(', '));
  pick.dataset.count = String(names.length);
  pick.title = team ? 'Edit team · ' + team.map((p, i) => p.name + (i ? '' : ' leads')).join(', ') :
    (role ? names[0] + role + '. ' : '') + 'Participants & models · ' + names.join(', ');
  pick.setAttribute('aria-label', pick.title);
  if (!saving) mode.value = m;
  mode.setAttribute('aria-busy', String(saving));
  mode.disabled = saving || !!conv?.busy || !!s.busy.send;
  pick.disabled = !!team && mode.disabled;
  $('#stop').title = team ? 'Stop everyone' : 'Stop';
  $('#stop').setAttribute('aria-label', $('#stop').title);
  $('#new').disabled = saving;
  $('#stop').disabled = !(conv && conv.busy);
  $('#send').title = conv?.busy ? 'Send at the next break. Ctrl+Enter interrupts and sends now' : 'Send message';
  $('#send').setAttribute('aria-label', conv?.busy ? 'Send at the next break' : 'Send message');
  $('#send').disabled = saving || !!s.busy.send || s.uploads.some(u => u.status === 'uploading');
  $('#image').setAttribute('aria-pressed', String(imageOn));
  const chips = [];
  if (imageOn) chips.push('Make an image ');
  for (const f of s.attachments) {
    if (ctx.isInlineImage(f)) {
      chips.push(h('div', { class: 'draftPicture' }, ctx.thread.picture(f, true),
        h('button', { type: 'button', class: 'removePicture', 'data-file': f.id, title: 'Remove ' + f.name,
          'aria-label': 'Remove ' + f.name }, icon('close', 15))));
    } else chips.push(h('button', { class: 'chip', 'data-file': f.id, 'aria-label': 'Remove ' + f.name },
      icon('clip', 15), h('span', { text: f.name }), icon('close', 14)));
  }
  for (const [n, u] of s.uploads.entries()) {
    if (u.status === 'done') continue;
    if (u.preview) {
      chips.push(h('div', { class: 'draftPicture pending' },
        h('img', { src: u.preview, alt: u.name }), h('small', { text: 'Uploading…' })));
      continue;
    }
    const sending = u.status === 'uploading';
    const large = sending && u.percent !== undefined;
    const detail = sending ? (large ? `Uploading ${u.percent}%` : 'Uploading…') : u.error || 'Upload failed';
    chips.push(h(sending && !large ? 'span' : 'button', { class: 'chip ' + (sending ? 'sending' : 'failed'),
      'data-upload': sending && !large ? null : n, 'aria-label': sending && !large ? null : (large ? 'Cancel ' : 'Dismiss ') + u.name + ' · ' + detail },
    icon(sending ? 'upload' : 'alert', 16), h('span', {}, u.name, h('small', { text: detail })), (!sending || large) && icon('close', 14)));
  }
  const focusedChip = $('#extras').contains(document.activeElement);
  fill($('#extras'), chips);
  if (focusedChip) ($('#extras button') || input).focus();
  if (!saving && ctx.models.isOpen()) ctx.models.paint();
}
$('#extras').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.image) ctx.thread.viewImage(b);
  if (b.dataset.file) client.removeAttachment(b.dataset.file);
  const drop = b.dataset.upload && client.state.uploads[b.dataset.upload];
  if (drop) client.dropUpload(drop);
});
$('#image').onclick = () => { imageOn = !imageOn; composerKey = ''; schedule(); input.focus(); };
$('#attach').onclick = () => $('#file').click();
$('#file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  await attachFiles(files);
});
let creatingForUpload = null;
async function attachFiles(files) {
  if (!ctx.current()) {
    // Two quick pastes into an empty chat should create only one conversation.
    const category = client.state.category;
    if (creatingForUpload?.category !== category) {
      creatingForUpload = { category, promise: ensureConversation() };
    }
    const pending = creatingForUpload;
    const conv = await pending.promise;
    if (creatingForUpload === pending) creatingForUpload = null;
    if (!conv || category !== client.state.category || ctx.current()?.id !== conv.id) return;
  }
  await client.upload(files);
}
// Pasting pictures and files (Ctrl+V, Cmd+V) attaches them exactly as picking them does. Text stays
// text: a clipboard that holds text as well (Word, a spreadsheet) pastes the text and attaches nothing.
// In the chat it works from the composer or the conversation; in the files view, into the open folder.
const PASTE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/tiff': 'tif' };
function pastedFiles(dt) {
  if (!dt) return [];
  if ((dt.getData('text/plain') || '').trim()) return [];
  let files = [...(dt.files || [])];
  if (!files.length) files = [...(dt.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  const d = new Date(), two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}`;
  return files.map((f, i) => {
    // A picture from the clipboard has no name of its own (browsers call it "image.png").
    if (f.name && !/^image\.[a-z0-9]+$/i.test(f.name)) return f;
    const ext = PASTE_EXT[f.type] || (f.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
    return new File([f], `pasted ${stamp}${files.length > 1 ? ' ' + (i + 1) : ''}.${ext}`, { type: f.type, lastModified: Date.now() });
  });
}
document.addEventListener('paste', async (e) => {
  if ($('dialog[open]') || !$('#noTabs').hidden) return;
  const t = e.target instanceof Element ? e.target : document.activeElement;
  const inChat = !ctx.inFiles() && (t === input || (t && t.closest && t.closest('#scroll')) || t === document.body);
  const inFolder = ctx.inFiles() && t && t.closest && t.closest('#storage') && !t.closest('input,textarea,select,[contenteditable]');
  if (!inChat && !inFolder) return;
  const files = pastedFiles(e.clipboardData);
  if (!files.length) return;
  e.preventDefault();
  if (inFolder) { ctx.files.upload(files); return; }
  await attachFiles(files);
});

input.addEventListener('input', () => {
  if (ctx.current()) client.saveDraft(input.value); else { newDrafts[client.state.category] = input.value; client.noteTyping(); }
  ctx.skillsView.showMatches();
  ctx.team.matches();
});
input.addEventListener('keydown', (e) => {
  if (e.isComposing || ctx.team.key(e) || ctx.skillsView.key(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(e.ctrlKey || e.metaKey ? 'now' : 'break'); }
});
$('#stop').onclick = () => client.stop();

/** The conversation to work in; a new one when the category has none open yet. */
async function ensureConversation() {
  if (ctx.current()) return ctx.current();
  const setup = ctx.models.creation();
  if (setup.mode === 'round' && setup.participants.length < 2) setup.mode = 'solo';
  const c = await client.createConversation(setup);
  if (c) { client.saveDraft(input.value); draftFor = client.state.category + ':' + c.id; delete newDrafts[client.state.category]; }
  return c;
}
ctx.ensureConversation = ensureConversation;

/** The image goes through ChatGPT or Gemini: the first of them in the conversation, else ChatGPT. */
function imageProvider(conv) {
  return selectedProviders(conv).find((p) => p === 'chatgpt' || p === 'gemini') || 'chatgpt';
}

async function sendText(text, { image = false, when = 'break' } = {}) {
  if (ctx.models.saving() || creatingForUpload || client.state.uploads.some(u => u.status === 'uploading')) return false;
  if (ctx.team.enabled() && client.state.roles?.length && ctx.team.members().some(m => !ctx.team.roleOf(m.role))) {
    ctx.team.open();
    return false;
  }
  const missing = (image ? [imageProvider(ctx.current())] : selectedProviders(ctx.current())).find(id => !client.provider(id)?.signedIn);
  if (missing) { ctx.connections.open(missing); return false; }
  let conv = await ensureConversation();
  if (!conv) return false;
  if (conv.mode === 'compare' && conv.participants.length < 2) {
    toast('Add another AI to use Compare.');
    ctx.models.open();
    return false;
  }
  if (conv.mode === 'round' && !conv.busy && conv.participants.length === 1) { await client.updateConversation({ mode: 'solo' }); conv = ctx.current(); }
  const sent = await client.send(text, { image: image ? imageProvider(conv) : null, when });
  return !!sent;
}
ctx.sendText = sendText;

/** when: only while an AI answers. 'break' waits for its next break, 'now' interrupts it. */
async function submit(when) {
  if ($('#send').disabled) return;
  const text = input.value.trim();
  if (!text && !client.state.attachments.length) { input.focus(); return; }
  ctx.skillsView.hide();
  const explicit = text.match(/^\/([^\s/]+)(?:\s|$)/);
  if (explicit) {
    const called = skills.state.skills.find((s) => s.name.toLowerCase() === explicit[1].toLowerCase());
    if (!called || !called.enabled || called.problem) { input.focus(); ctx.skillsView.showMatches(explicit[1]); return; }
  }
  const wasImage = imageOn;
  if (await sendText(text, { image: wasImage, when })) {
    input.value = '';
    delete newDrafts[client.state.category];
    imageOn = false;
    composerKey = '';
    schedule();
  }
  if (!$('dialog[open]')) input.focus();
}
$('#send').onclick = () => submit('break');

// Edit puts a waiting message back into the box, in front of what is typed there.
const waiting = waitingMod.default(ctx, { edit(w) {
  input.value = [w.text, input.value].filter((t) => t.trim()).join('\n\n');
  client.saveDraft(input.value);
  client.attach(w.files);
  if (w.image) imageOn = true;
  composerKey = '';
  input.focus();
  input.setSelectionRange(w.text.length, w.text.length);
} });

mode.addEventListener('change', () => ctx.models.setMode(mode.value));
$('#pick').onclick = $('#manageModels').onclick = () => ctx.models.open();

// ---- Bypass ------------------------------------------------------------------------------------
$('#bypass').onclick = async () => {
  const conv = await ensureConversation();
  if (!conv) return;
  if (conv.bypass) { if (await client.setBypass(false)) toast('Commands will ask for approval.'); return; }
  ctx.servers.turnOnBypass();
};

// ---- New conversation --------------------------------------------------------------------------
$('#new').onclick = () => {
  const conv = ctx.current();
  const shared = client.state.projects;
  const sel = h('select', { id: 'projectChoice' }, h('option', { value: '', text: 'Own folder' }),
    h('optgroup', { label: 'Shared projects' }, shared.map((p) => h('option', { value: p.name, selected: p.name === ctx.liveProject(conv), text: p.name }))));
  const hint = h('p', { id: 'folderHint' });
  const choice = ctx.team.chooser(ctx.models.creation());
  form('New conversation', [h('label', { for: 'projectChoice', text: ctx.categoryName() + ' · Folder' }), sel, hint, choice.nodes], 'Start conversation', async () => {
    search.value = '';
    if (client.state.search) client.search('');
    const setup = choice.value();
    if (setup.mode === 'compare' && setup.participants.length < 2) return 'Add another AI to use Compare.';
    const project = sel.value || null;
    let error;
    const start = async () => {
      const c = await client.createConversation({ ...setup, project });
      if (!c) { error = client.state.error?.message || 'The conversation could not be started.'; return; }
      goChat();
      setTimeout(() => input.focus());
    };
    let begun;
    ctx.workspace.guard(() => { begun = start(); }, { id: '', project });
    await begun;                       // undefined while the question about unsaved edits stands here instead
    return error;
  });
  sel.onchange = () => { hint.textContent = sel.value ? 'All conversations in this project share its files and memory. Shared memory entries go to every AI you work with here.' : 'Start with an empty folder just for this conversation.'; };
  sel.onchange();
};

// ---- Drawer, views and keys ----------------------------------------------------------------------
function toggleDrawer(on) {
  library.classList.toggle('open', on);
  library.inert = mobile.matches && !on;
  $('#veil').hidden = !on;
  $('#menu').setAttribute('aria-expanded', String(on));
  for (const el of all('main')) el.inert = on;
  if (on) (ctx.inFiles() ? $('#close') : search).focus();
}
ctx.toggleDrawer = toggleDrawer;
$('#menu').onclick = () => toggleDrawer(true);
$('#close').onclick = $('#veil').onclick = () => { toggleDrawer(false); (ctx.inFiles() ? $('#projectMenu') : $('#menu')).focus(); };
function layout() { toggleDrawer(false); }
mobile.addEventListener('change', layout);

function goChat() {
  ctx.files.leave();
  headKey = '';
  schedule();
}
ctx.goChat = goChat;
$('#chatsTab').onclick = $('#backChat').onclick = () => ctx.files.guard(() => { goChat(); requestAnimationFrame(() => { if (ctx.thread.atBottom) scroll.scrollTop = scroll.scrollHeight; }); });
$('#filesTab').onclick = () => ctx.files.navigate(ctx.folderPath(ctx.current()) || null);
$('#filesTab').prepend(icon('folder', 16));
$('#chatsTab').prepend(icon('chat', 16));

document.addEventListener('keydown', (e) => {
  if ($('dialog[open]') || !$('#noTabs').hidden) return;
  if (e.key === 'Escape' && library.classList.contains('open')) $('#close').click();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (ctx.inFiles()) { ctx.files.focusSearch(); return; }
    if (mobile.matches) toggleDrawer(true);
    search.focus();
    search.select();
  }
});
for (const el of all('.dismiss,.done')) el.onclick = () => el.closest('dialog').close();

// ---- Signed out, errors -------------------------------------------------------------------------
let reauthShown = null, errorShown = null;
function drawNotices(s) {
  if (s.error && s.error !== errorShown) {
    errorShown = s.error;
    toast(s.error.message);
    setTimeout(() => { if (client.state.error === errorShown) client.dismissError(); }, 3300);
  }
  if (s.reauth !== reauthShown) {
    reauthShown = s.reauth;
    sessionBar.hidden = !s.reauth;
    fill(sessionBar, s.reauth && [icon('lock', 17), s.reauth === 'waiting' ? 'Use the other window to sign in.' :
      'You’re signed out. Sign in to continue.', h('button', { class: 'secondary', text: s.reauth === 'waiting' ? 'Reopen sign-in' : 'Sign in again',
        onclick: () => { ctx.settings.reauthenticate(); } })]);
  }
}

// ---- Drawing -----------------------------------------------------------------------------------
let queued = false, started = false;
function schedule() {
  ctx.notices.look();
  // Background tabs can suspend animation frames indefinitely.
  if (document.hidden) activity.tab(client.state);
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; draw(); });
}
function draw() {
  const s = client.state;
  const empty = started && !s.categories.length && !s.error && !s.signedOut;
  const noTabs = $('#noTabs');
  if (noTabs.hidden === empty) {
    noTabs.hidden = !empty;
    if (empty) {
      toggleDrawer(false);
      $('#emptyAdd').focus();
    }
  }
  if (empty) {
    document.title = 'AI DevHub';
    drawNotices(s);
    return;
  }
  drawRooms(s);
  ctx.settings.refresh();
  ctx.connections.refresh();
  drawList(s);
  drawUsage(s);
  drawSideButtons();
  drawHead(s);
  drawComposer(s);
  waiting.draw();
  if (!ctx.inFiles()) ctx.thread.draw();
  ctx.workspace.draw();
  ctx.files.draw();
  ctx.git.draw();
  activity.draw(s, roomsKey, listKey);
  drawNotices(s);
  // The address keeps the category and the conversation, so a reload opens the same place.
  const q = new URLSearchParams();
  if (s.category) q.set('c', s.category);
  if (s.current && !ctx.inFiles()) q.set('id', s.current.conversation.id);
  const next = (ctx.inFiles() ? '/files' : '/chat') + (q.toString() ? '?' + q : '');
  if (location.pathname + location.search !== next) history.replaceState(null, '', next);
}
client.subscribe(schedule);
document.addEventListener('visibilitychange', schedule);
fm.subscribe(schedule);
mcp.subscribe(schedule);
skills.subscribe(schedule);

let toolsFor = null;
client.subscribe((s) => {
  if (s.category && s.category !== toolsFor) { toolsFor = s.category; mcp.load(); skills.load(); }
});

const params = new URLSearchParams(location.search);
await client.start({ category: params.get('c'), conversationId: params.get('id') });
started = true;
ctx.settings.identify();
if (client.state.category) await openNewest();
client.loadPrograms();
if (client.state.category && document.body.dataset.view === 'files') ctx.files.navigate(ctx.folderPath(ctx.current()) || null);
schedule();
