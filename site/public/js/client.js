// The workspace's logic: API calls, snapshot then live stream, reconnects, a state store, and a safe
// markdown renderer. No looks live here, so a finished design can sit on top of it unchanged.
// Contract: runner/src/contract.ts (passed through by the site under /api/<category>/ and /live/<category>/).

const { teamFrom } = await import('./teamwork.js' + new URL(import.meta.url).search);

export const PROVIDERS = ['claude', 'chatgpt', 'gemini'];
export const MODES = ['solo', 'round', 'compare', 'lead', 'team']; // compare needs at least two participants (400 too_few); lead: participants[0] leads; team: members[0] leads
export const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;
const WHOLE_UPLOAD = 50 * 1024 * 1024;   // larger files go in pieces (/fs/upload), so that a broken line costs one piece
const UPLOAD_PIECE = 16 * 1024 * 1024;
const UPLOAD_TRIES = 8;
const RASTER = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'];
const STREAM_EVENTS = ['message', 'text', 'thinking', 'tool', 'file', 'approval', 'conversation', 'limits', 'task', 'resume', 'waiting'];

export class ApiError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

export function isInlineImage(file) { return RASTER.includes(String(file?.mime || '').toLowerCase()); }

/**
 * createClient({ fetch, EventSource, timers, onSignedOut }) — every dependency can be swapped for tests.
 * Read client.state; call client.subscribe(fn) to hear about every change.
 */
export function createClient(env = {}) {
  const fetchFn = env.fetch || ((...a) => globalThis.fetch(...a));
  const ES = env.EventSource || globalThis.EventSource;
  const timers = env.timers || { setTimeout: (f, ms) => globalThis.setTimeout(f, ms), clearTimeout: (t) => globalThis.clearTimeout(t) };
  const now = env.now || (() => Date.now());
  const navigate = env.navigate || ((u) => globalThis.location.assign(u));
  const openWindow = env.openWindow || ((u) => globalThis.open(u, 'aiws-signin', 'popup,width=520,height=680'));
  const storage = env.storage !== undefined ? env.storage : (() => { try { return globalThis.localStorage; } catch { return null; } })();
  const onSignedOut = env.onSignedOut || (() => navigate('/login?return=' + encodeURIComponent(here())));
  const RENEW_BEFORE = 10 * 60_000, QUIET_AFTER_TYPING = 20_000;

  const state = {
    user: null, csrf: null, categories: [], category: null,   // categories: the tabs, [{ id, title, icon, order }]
    providers: [], mcp: [], conversations: [], search: '', archived: false,
    programs: [],           // the vendor programs' versions from the nightly update (GET /api/programs)
    activity: {},           // per category id: Activity[] (contract.ts) of every conversation working or waiting, in all windows
    projects: [],           // Project[] of this category
    servers: [],            // Server[] of this category
    current: null,          // { conversation, messages, approvals, team: { tasks, resume }, cursor }
    stream: 'idle',         // idle | connecting | open | retrying
    attachments: [],        // FileRefs uploaded for the next message
    uploads: [],            // { name, size, status: uploading | done | failed | too_large, error }
    busy: {},               // what is being loaded or sent right now
    error: null,            // the last error worth showing: { code, message }
    signedOut: false,
    expiresAt: null,        // when the site session ends at the latest (ms)
    renewal: 'ok',          // ok | due: a silent round trip to the dashboard happens at the next quiet moment
    reauth: null,           // null | needed | waiting: signed out while work was in hand; signInAgain() opens a popup
    signins: {},            // per AI of this tab: the SignIn (contract.ts) running or just ended; never anything typed
    roles: [],              // Role[] of this tab (team mode): the seven built-ins, then the person's own
    teams: [],              // Team[] saved in this tab
    server: null,           // { status, error }: how the server is doing, as last asked (GET /api/account/server)
  };
  const listeners = new Set();
  let es = null, retryTimer = null, retries = 0, searchTimer = null, generation = 0;
  let tabGeneration = 0;          // changes with the open tab only; generation also with the conversation
  let lastTyping = 0, renewTimer = null;
  const busyChecks = new Set();
  const waiters = [];
  const resuming = new Set();     // "tab:conversation" of every resume that waits for its answer

  const changed = () => { for (const fn of listeners) fn(state); };
  const setBusy = (k, v) => { state.busy = { ...state.busy, [k]: v }; changed(); };
  const fail = (e) => {
    state.error = { code: e.code || 'error', message: e.message || String(e) };
    changed();
  };
  // Quiet: nothing being uploaded or sent, and no typing for a while. Only then may the page leave.
  function quiet() {
    for (const f of busyChecks) if (f()) return false;
    return !state.busy.send && !state.busy.memory && !resuming.size && !state.uploads.some(u => u.status === 'uploading') && now() - lastTyping > QUIET_AFTER_TYPING;
  }
  function here() {
    const q = new URLSearchParams();
    if (state.category) q.set('c', state.category);
    if (state.current) q.set('id', state.current.conversation.id);
    return '/chat' + (q.toString() ? '?' + q : '');
  }
  const signedOut = () => {
    if (state.signedOut || state.reauth) return;
    if (!quiet()) { state.reauth = 'needed'; changed(); return; }   // keep the page: work is in hand
    state.signedOut = true;
    closeStream();
    changed();
    onSignedOut();
  };

  // ---- Staying signed in -----------------------------------------------------------------------
  // The dashboard forbids framing, so there is no hidden renewal. Before the session ends, at a quiet
  // moment, the page makes a silent round trip (prompt=none; drafts are kept locally). If the session
  // ends while work is in hand, it asks for a sign-in in a popup and carries on afterwards.
  function scheduleRenewal() {
    if (renewTimer) timers.clearTimeout(renewTimer);
    if (!state.expiresAt) return;
    renewTimer = timers.setTimeout(checkRenewal, Math.max(0, state.expiresAt - RENEW_BEFORE - now()));
  }
  function checkRenewal() {
    renewTimer = null;
    if (!state.expiresAt) return;
    if (state.expiresAt - now() > RENEW_BEFORE) { state.renewal = 'ok'; scheduleRenewal(); return; }
    state.renewal = 'due';
    changed();
    if (quiet()) return renewNow();
    renewTimer = timers.setTimeout(checkRenewal, 30_000);
  }
  // Several tabs of one browser share one session. Before leaving to renew, a tab asks whether another
  // tab has done it already; if so it takes the new end and stays. Only one tab leaves: the one holding
  // the browser's lock (Web Locks); without them, each waits a short random while and asks first.
  const locks = env.locks !== undefined ? env.locks : (globalThis.navigator && globalThis.navigator.locks) || null;
  const random = env.random || Math.random;
  let renewing = false;
  async function renewNow() {
    if (renewing) return;
    renewing = true;
    const stillDue = async () => {
      const s = await refreshSession();
      if (s && s.expiresAt && s.expiresAt - now() > RENEW_BEFORE) { state.renewal = 'ok'; changed(); return false; }   // another tab renewed
      return !!s && quiet();
    };
    const leave = () => navigate('/login?prompt=none&return=' + encodeURIComponent(here()));
    try {
      if (locks && locks.request) {
        const left = await locks.request('aiws-renew', { ifAvailable: true }, async (lock) => {
          if (!lock) return false;
          if (await stillDue()) { leave(); await new Promise(() => {}); }   // hold the lock until this page is gone
          return true;
        });
        if (left === false) await new Promise((r) => timers.setTimeout(r, 15_000 + random() * 5_000));   // another tab is renewing
      } else {
        await new Promise((r) => timers.setTimeout(r, random() * 4_000));
        if (await stillDue()) { leave(); return; }
      }
    } finally { renewing = false; }
    if (state.renewal === 'due') checkRenewal();
  }
  function signInAgain() {
    openWindow('/login?return=' + encodeURIComponent('/signed-in'));
    state.reauth = 'waiting';
    changed();
    const until = now() + 15 * 60_000;
    const poll = async () => {
      let ok = false, s = null;
      try {
        const res = await fetchFn('/api/session', { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (res.status === 200) { s = await res.json(); ok = true; }
      } catch { ok = false; }
      if (ok) {
        Object.assign(state, { user: s.user, csrf: s.csrf, expiresAt: s.expiresAt ?? null, reauth: null, renewal: 'ok', signedOut: false });
        scheduleRenewal();
        changed();
        for (const w of waiters.splice(0)) w();
        if (state.current && !es) openStream();
        return;
      }
      if (now() < until) timers.setTimeout(poll, 2000); else { state.reauth = 'needed'; changed(); }
    };
    timers.setTimeout(poll, 2000);
  }
  /** Resolves once signed in (at once when nothing is wrong); uploads wait on this after a 401. */
  function whenSignedIn() { return state.reauth ? new Promise((r) => waiters.push(r)) : Promise.resolve(); }

  // ---- Drafts ----------------------------------------------------------------------------------
  const draftKey = () => (state.current ? `aiws:draft:${state.category}:${state.current.conversation.id}` : null);
  function saveDraft(text) {
    lastTyping = now();
    const k = draftKey();
    if (!k || !storage) return;
    try { if (text) storage.setItem(k, String(text)); else storage.removeItem(k); } catch { /* storage full or off */ }
  }
  function draft() { const k = draftKey(); try { return (k && storage && storage.getItem(k)) || ''; } catch { return ''; } }

  // ---- Requests ----------------------------------------------------------------------------------
  // Every write carries the session's CSRF token. Another tab may have renewed the session meanwhile;
  // a refusal for the token (403 csrf) then fetches /api/session once and repeats the request once.
  // Only whole requests are repeated (JSON, or a whole file); a second refusal is shown as before.
  let sessionAsk = null;
  function refreshSession() {
    if (!sessionAsk) sessionAsk = (async () => {
      try {
        const res = await fetchFn('/api/session', { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (res.status === 401) { signedOut(); return null; }
        if (res.status !== 200) return null;
        const s = await res.json();
        Object.assign(state, { user: s.user, csrf: s.csrf, expiresAt: s.expiresAt ?? null });
        scheduleRenewal();
        return s;
      } catch { return null; } finally { sessionAsk = null; }
    })();
    return sessionAsk;
  }
  const whole = (payload) => payload === undefined || payload === null || typeof payload === 'string' || (typeof Blob !== 'undefined' && payload instanceof Blob);

  /** One request: {status, ok, data}; status 0 when the connection failed. Never throws. */
  async function request(method, path, { body, raw, headers: extraHeaders, timeoutMs } = {}) {
    const payload = body !== undefined ? JSON.stringify(body) : raw;
    for (let attempt = 0; ; attempt++) {
      const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
      if (method !== 'GET') headers['X-CSRF-Token'] = state.csrf || '';
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      let res, timer = null;
      const ctl = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (ctl) timer = timers.setTimeout(() => ctl.abort(), timeoutMs);
      try { res = await fetchFn(path, { method, headers, body: payload, credentials: 'same-origin', cache: 'no-store', ...(ctl ? { signal: ctl.signal } : {}) }); }
      catch { return { status: 0, ok: false, data: null }; }
      finally { if (timer) timers.clearTimeout(timer); }
      let data = null;
      if (res.status !== 204) { try { data = await res.json(); } catch { data = null; } }
      if (res.status === 403 && data && data.error && data.error.code === 'csrf' && attempt === 0 && method !== 'GET' && whole(payload)) {
        if (await refreshSession()) continue;
      }
      if (res.status === 401) signedOut();
      return { status: res.status, ok: !!res.ok, data };
    }
  }

  async function api(method, path, body, extra = {}) {
    const r = await request(method, path, { body, raw: extra.raw, headers: extra.headers, timeoutMs: extra.timeoutMs });
    if (r.status === 0) throw new ApiError(0, 'network', 'The connection to the server failed.');
    if (r.status === 204) return null;
    if (r.status === 401) throw new ApiError(401, 'signed_out', 'Signed out.');
    if (!r.ok) {
      const data = r.data;
      const err = data && data.error ? data.error : { code: 'http_' + r.status, message: r.status === 413 ? 'The file is too large.' : 'The server answered ' + r.status + '.' };
      const e = new ApiError(r.status, err.code, err.message);
      e.data = data;
      throw e;
    }
    return r.data;
  }
  const cat = (p) => `/api/${state.category}${p}`;
  const enc = encodeURIComponent;

  // ---- Session and categories ----------------------------------------------------------------
  async function start({ category, conversationId } = {}) {
    try {
      const s = await api('GET', '/api/session');
      state.user = s.user; state.csrf = s.csrf; state.categories = byOrder(s.categories || []); state.expiresAt = s.expiresAt ?? null;
      scheduleRenewal();
      state.activity = Object.fromEntries(s.categories.map((c) => [c.id, state.activity[c.id] || []]));
      changed();
      pollActivity();
      planStateRefresh();
      watchServer();
      const first = s.categories.some((c) => c.id === category) ? category : s.categories[0]?.id;
      await selectCategory(first);
      if (conversationId) await openConversation(conversationId);
    } catch (e) { if (e.code !== 'signed_out') fail(e); }
  }

  async function selectCategory(id) {
    if (!state.categories.some((c) => c.id === id)) throw new ApiError(0, 'category', 'No such category.');
    closeStream();
    generation++;
    tabGeneration++;
    Object.assign(state, { category: id, providers: [], mcp: [], conversations: [], projects: [], servers: [], current: null, attachments: [], uploads: [], error: null,
      signins: signinsByTab[id] || (signinsByTab[id] = {}), roles: [], teams: [] });
    changed();
    await Promise.all([loadState(false), loadConversations(), loadProjects(), loadServers(), loadRoles(), loadTeams()]);
  }

  // A background GET issued before a manual check must not overwrite its results.
  let stateRevision = 0;
  async function loadState(refresh) {
    const g = generation, revision = ++stateRevision;
    setBusy('state', true);
    try {
      const s = refresh ? await api('POST', cat('/state/refresh'), {}, { timeoutMs: 120_000 }) : await api('GET', cat('/state'));
      if (g !== generation || revision !== stateRevision) return;
      if (!Array.isArray(s?.providers)) throw new Error('The server returned no model list.');
      state.providers = s.providers; state.mcp = s.mcp || [];
      stateAt = now();
      return { ok: true };
    } catch (e) {
      if (g !== generation || revision !== stateRevision) return;
      if (e.code !== 'signed_out' && !refresh) fail(e);
      return { ok: false, message: e.message };
    } finally { if (revision === stateRevision) setBusy('state', false); }
  }

  // The plan numbers follow without a reload: the plain GET /state (never /state/refresh, which asks
  // every program) every 5 minutes while the window is shown, when it is shown again after more than a
  // minute, and 20 s after a turn ends here. Quiet: no busy mark, no redraw when nothing changed, and
  // never two at a time. Uses the same timers as the activity poll (none in tests that bring their own).
  let stateAt = 0, stateAsking = false, stateTimer = null, afterTurnTimer = null;
  async function refreshStateQuietly() {
    if (stateAsking || state.busy.state || !state.category || state.signedOut) return;
    stateAsking = true;
    const c = state.category, revision = stateRevision;
    try {
      const s = await api('GET', cat('/state'));
      if (c !== state.category || revision !== stateRevision) return;
      stateAt = now();
      const next = { providers: s.providers || [], mcp: s.mcp || [] };
      if (JSON.stringify(next) !== JSON.stringify({ providers: state.providers, mcp: state.mcp })) { Object.assign(state, next); changed(); }
    } catch { /* the next round tries again */ } finally { stateAsking = false; }
  }
  function planStateRefresh() {
    if (!pollTimers) return;
    if (stateTimer) pollTimers.clearTimeout(stateTimer);
    stateTimer = pollTimers.setTimeout(async () => { stateTimer = null; if (!hidden()) await refreshStateQuietly(); planStateRefresh(); }, 5 * 60_000);
  }
  function stateAfterTurn() {
    if (!pollTimers) return;
    if (afterTurnTimer) pollTimers.clearTimeout(afterTurnTimer);
    afterTurnTimer = pollTimers.setTimeout(() => { afterTurnTimer = null; refreshStateQuietly(); }, 20_000);
  }

  async function setMcp(name, enabled) {
    try {
      const s = await api('PUT', cat('/mcp/' + enc(name)), { enabled: !!enabled });
      if (s && s.mcp) { state.mcp = s.mcp; state.providers = s.providers || state.providers; }
      else state.mcp = state.mcp.map((m) => (m.name === name ? { ...m, enabled: !!enabled } : m));
      changed();
    } catch (e) { fail(e); }
  }

  // ---- Vendor programs (the same on the whole server) -------------------------------------------
  async function loadPrograms() {
    try {
      state.programs = (await api('GET', '/api/programs', undefined, { timeoutMs: 20_000 })).programs || [];
      changed();
      return true;
    } catch (e) { if (e.code !== 'signed_out') fail(e); return false; }
  }

  // ---- Tabs ------------------------------------------------------------------------------------
  // The tabs come from GET /api/session as [{ id, title, icon, order }]. Every change below updates
  // state.categories before it resolves. Failures throw ApiError with the server's plain sentence.
  const byOrder = (list) => [...list].sort((a, b) => a.order - b.order);
  function setTabs(list) {
    state.categories = byOrder(list);
    const activity = {};
    for (const c of state.categories) activity[c.id] = state.activity[c.id] || [];
    state.activity = activity;
    for (const id of Object.keys(signinsByTab)) if (!state.categories.some((c) => c.id === id)) delete signinsByTab[id];
    changed();
  }
  async function reloadTabs() {
    const s = await refreshSession();
    if (s && Array.isArray(s.categories)) setTabs(s.categories);
    return state.categories;
  }
  // Adding a tab makes a user, a folder and a runner: it can take a minute. No timeout before 90 s
  // (the helper's own limit), and a second call while one runs gets the same answer: no double tab.
  let adding = null;
  function addTab({ title, icon } = {}) {
    if (!adding) adding = (async () => {
      const before = new Set(state.categories.map((c) => c.id));
      try {
        const r = await api('POST', '/api/tabs', { title: String(title ?? ''), icon: String(icon ?? 'folder') }, { timeoutMs: 150_000 });
        setTabs([...state.categories.filter((c) => c.id !== r.tab.id), r.tab]);
        await reloadTabs();
        return state.categories.find((c) => c.id === r.tab.id) || r.tab;
      } catch (e) {
        // The answer was lost (connection, proxy timeout): the tab may still have been made.
        if (e.status === 0 || e.status >= 502) {
          const made = (await reloadTabs()).find((c) => !before.has(c.id) && c.title === String(title));
          if (made) return made;
        }
        throw e;
      } finally { adding = null; }
    })();
    return adding;
  }
  async function updateTab(id, patch = {}) {
    const body = {};
    if (patch.title !== undefined) body.title = String(patch.title);
    if (patch.icon !== undefined) body.icon = String(patch.icon);
    const r = await api('PATCH', '/api/tabs/' + enc(id), body);
    setTabs(state.categories.map((c) => (c.id === id ? { ...c, ...r.tab } : c)));
    return r.tab;
  }
  async function orderTabs(ids) {
    const r = await api('PUT', '/api/tabs/order', { ids: [...ids] });
    setTabs(r.tabs);
    return state.categories;
  }
  /** confirm: the tab's title typed again; password (password sign-in): given again first (recent-auth). */
  async function removeTab(id, { confirm, password } = {}) {
    if (password !== undefined && password !== null) await reauth({ password });
    await api('DELETE', '/api/tabs/' + enc(id), { confirm: String(confirm ?? '') });
    stopSignInPolls(id);
    setTabs(state.categories.filter((c) => c.id !== id));
    if (state.category === id) {
      closeStream();
      generation++;
      tabGeneration++;
      Object.assign(state, { category: state.categories.length ? state.category : null, current: null, conversations: [], providers: [], mcp: [], projects: [], servers: [], signins: {} });
      changed();
    }
    return true;
  }

  // ---- The account ---------------------------------------------------------------------------------
  // GET /api/account: { name, auth: 'password' | 'oidc', totp, sessions }. Passwords and codes are only
  // passed on: never kept in state, storage or a log.
  const account = () => api('GET', '/api/account');
  const changePassword = ({ current, new: next } = {}) => api('POST', '/api/account/password', { current: String(current ?? ''), new: String(next ?? '') });
  const totpStart = () => api('POST', '/api/account/totp/start', {});
  const totpConfirm = (code) => api('POST', '/api/account/totp/confirm', { code: String(code ?? '').trim() });
  const totpOff = ({ password } = {}) => api('DELETE', '/api/account/totp', { password: String(password ?? '') });
  const reauth = ({ password } = {}) => api('POST', '/api/account/reauth', { password: String(password ?? '') });
  // How the server is doing: { status: the server's document or null, error: { code, message } or null }. It never
  // throws and never shows a message by itself: an older or half-installed server may have no status helper.
  // An install asks for a recent password (403 reauth_required), as removing a tab does.
  let serverAsking = null, serverTimer = null;
  function serverStatus() {
    return serverAsking ||= (async () => {
      try { state.server = { status: await api('GET', '/api/account/server', undefined, { timeoutMs: 30_000 }), error: null }; }
      catch (e) { state.server = { status: e.code === 'ops_unavailable' ? null : state.server?.status || null, error: { code: e.code, message: e.message } }; }
      serverAsking = null;
      changed();
      return state.server;
    })();
  }
  const serverBackup = () => api('POST', '/api/account/server/backup', {});
  const serverTool = (id) => api('POST', '/api/account/server/tools/' + enc(id), {});
  /** Once after signing in, then every hour, for the dot on the account button. */
  function watchServer(wait = 1500) {
    if (!pollTimers) return;
    if (serverTimer) pollTimers.clearTimeout(serverTimer);
    serverTimer = pollTimers.setTimeout(async () => {
      serverTimer = null;
      if (state.signedOut) return;
      if (!state.reauth) await serverStatus();
      watchServer(3600_000);
    }, wait);
  }
  async function signOutAll() {
    const r = await api('POST', '/api/account/signout-all', {});
    closeStream();
    state.signedOut = true;      // this page leaves by itself (the caller goes to the landing page)
    changed();
    return r || { next: '/' };
  }

  // ---- Signing the AIs in (per tab) ------------------------------------------------------------------
  // The runner runs the vendor's own sign-in and relays it as a SignIn. While a sign-in runs and its
  // dialog is open (watchSignIns(true)), it is read about once a second; polling stops when it ends or
  // the dialog closes. What the owner types (signInInput) goes to the server and nowhere else.
  const signinsByTab = {};
  const ACTIVE = (si) => !!si && !['done', 'failed'].includes(si.state);
  let watching = false;
  const signinTimers = new Map();     // sign-in id -> timer
  // Each change makes a new object, so a view can tell old from new; state.signins is this tab's.
  function setSignIns(tab, map) {
    signinsByTab[tab] = map;
    if (tab === state.category) state.signins = map;
    changed();
  }
  const putSignIn = (tab, si) => setSignIns(tab, { ...(signinsByTab[tab] || {}), [si.provider]: si });
  function dropSignIn(tab, provider) {
    const map = { ...(signinsByTab[tab] || {}) };
    if (!(provider in map)) return;
    delete map[provider];
    setSignIns(tab, map);
  }
  function findSignIn(id) {
    for (const [tab, map] of Object.entries(signinsByTab)) for (const si of Object.values(map)) if (si.id === id) return { tab, si };
    return null;
  }
  const shape = (tab, provider, x, prev = {}) => ({
    id: String(x.id ?? prev.id), provider: x.provider || provider, state: x.state || prev.state || 'starting',
    url: x.url ?? null, userCode: x.userCode ?? null, prompt: x.prompt ?? null, detail: x.detail ?? null,
    startedAt: x.startedAt ?? prev.startedAt ?? now(),
  });
  async function signinEnded(tab, si) {
    stopSignInPoll(si.id);
    if (si.state === 'done' && tab === state.category) await loadState(false);   // signed in: status and limits again
  }
  function stopSignInPoll(id) { const t = signinTimers.get(id); if (t) { (pollTimers || timers).clearTimeout(t); signinTimers.delete(id); } }
  function stopSignInPolls(tab) { for (const si of Object.values(signinsByTab[tab] || {})) stopSignInPoll(si.id); }
  function planSignInPoll(tab, si) {
    stopSignInPoll(si.id);
    if (!watching || !ACTIVE(si) || tab !== state.category || state.signedOut) return;
    const t = (pollTimers || timers);
    signinTimers.set(si.id, t.setTimeout(() => { signinTimers.delete(si.id); if (watching) readSignIn(tab, si.id); }, 1000));
  }
  const reading = new Set();
  async function readSignIn(tab, id) {
    const k = findSignIn(id);
    if (reading.has(id) || !k || !ACTIVE(k.si)) return;
    reading.add(id);
    let r;
    try { r = await request('GET', `/api/${tab}/signin/${enc(id)}`); } finally { reading.delete(id); }
    const cur = findSignIn(id);
    if (!cur) return;                                   // cancelled meanwhile
    if (r.status === 200 && r.data) {
      const si = shape(tab, cur.si.provider, r.data, cur.si);
      putSignIn(tab, si);
      if (ACTIVE(si)) planSignInPoll(tab, si); else await signinEnded(tab, si);
    } else if (r.status === 404) {                      // ended long ago, or the runner restarted
      const si = { ...cur.si, state: 'failed', url: null, userCode: null, prompt: null, detail: 'The sign-in ended. Start it again.' };
      putSignIn(tab, si);
      stopSignInPoll(id);
    } else if (r.status !== 401) planSignInPoll(tab, cur.si);   // a passing fault: ask again
  }
  /** The dialog that shows sign-ins opened (true) or closed (false). */
  function watchSignIns(on) {
    watching = !!on;
    for (const [tab, map] of Object.entries(signinsByTab)) for (const si of Object.values(map)) {
      if (!watching) stopSignInPoll(si.id);
      else if (ACTIVE(si) && tab === state.category && !signinTimers.has(si.id)) void readSignIn(tab, si.id);
    }
  }
  async function signIn(provider) {
    const tab = state.category;
    const r = await api('POST', `/api/${tab}/signin/${enc(provider)}`, {});
    const si = shape(tab, provider, r || {});
    putSignIn(tab, si);
    watching = true;
    if (ACTIVE(si)) await readSignIn(tab, si.id); else await signinEnded(tab, si);
    return findSignIn(si.id)?.si || si;
  }
  /** Hands the owner's answer (a code, a choice) to the vendor program. Not kept anywhere here. */
  async function signInInput(id, text) {
    const known = findSignIn(id);
    if (!known) throw new ApiError(0, 'not_found', 'This sign-in has ended.');
    const r = await api('POST', `/api/${known.tab}/signin/${enc(id)}/input`, { text: String(text ?? '') });
    const cur = findSignIn(id);
    if (!cur) return null;
    const si = shape(known.tab, cur.si.provider, r && r.id ? r : { ...cur.si, ...(r || {}) }, cur.si);
    putSignIn(known.tab, si);
    if (ACTIVE(si)) planSignInPoll(known.tab, si); else await signinEnded(known.tab, si);
    return si;
  }
  async function signInCancel(id) {
    const known = findSignIn(id);
    if (!known) return true;
    stopSignInPoll(id);
    try { await api('DELETE', `/api/${known.tab}/signin/${enc(id)}`); }
    catch (e) { if (e.status !== 404) throw e; }
    dropSignIn(known.tab, known.si.provider);
    return true;
  }
  async function signOutAi(provider) {
    const tab = state.category;
    const p = await api('POST', `/api/${tab}/signout/${enc(provider)}`, {});
    dropSignIn(tab, provider);
    if (tab === state.category && p && p.id) { state.providers = state.providers.map((x) => (x.id === p.id ? { ...x, ...p } : x)); changed(); }
    return p || true;
  }

  // ---- Roles and saved teams (team mode), per tab ---------------------------------------------------
  // Like the other tab data: failures set state.error and give null (false for a removal); each change
  // updates state before it resolves.
  async function loadRoles() {
    const g = generation;
    try { const r = await api('GET', cat('/roles')); if (g === generation) { state.roles = r.roles || []; changed(); } }
    catch (e) { if (e.code !== 'signed_out') fail(e); }
  }
  async function loadTeams() {
    const g = generation;
    try { const r = await api('GET', cat('/teams')); if (g === generation) { state.teams = r.teams || []; changed(); } }
    catch (e) { if (e.code !== 'signed_out') fail(e); }
  }
  const roleBody = (d = {}) => Object.fromEntries(['title', 'brief', 'writes'].filter((k) => d[k] !== undefined).map((k) => [k, k === 'writes' ? !!d[k] : String(d[k])]));
  const memberBody = (m) => ({ role: m.role, name: m.name, provider: m.provider, model: m.model ?? null, effort: m.effort ?? null, ...(m.id ? { id: m.id } : {}) });
  async function addRole(data) {
    try { const { role } = await api('POST', cat('/roles'), roleBody(data)); state.roles = [...state.roles.filter((r) => r.id !== role.id), role]; changed(); return role; }
    catch (e) { fail(e); return null; }
  }
  async function updateRole(id, patch) {
    try { const { role } = await api('PATCH', cat('/roles/' + enc(id)), roleBody(patch)); state.roles = state.roles.map((r) => (r.id === id ? role : r)); changed(); return role; }
    catch (e) { fail(e); return null; }
  }
  /** Refused (409) while a saved team or an open conversation uses the role. */
  async function removeRole(id) {
    try { await api('DELETE', cat('/roles/' + enc(id))); state.roles = state.roles.filter((r) => r.id !== id); changed(); return true; }
    catch (e) { fail(e); return false; }
  }
  async function addTeam({ name, members = [] } = {}) {
    try { const { team } = await api('POST', cat('/teams'), { name: String(name ?? ''), members: members.map(memberBody) }); state.teams = [...state.teams, team]; changed(); return team; }
    catch (e) { fail(e); return null; }
  }
  async function updateTeam(id, patch = {}) {
    const body = {};
    if (patch.name !== undefined) body.name = String(patch.name);
    if (patch.members !== undefined) body.members = patch.members.map(memberBody);
    try { const { team } = await api('PATCH', cat('/teams/' + enc(id)), body); state.teams = state.teams.map((t) => (t.id === id ? team : t)); changed(); return team; }
    catch (e) { fail(e); return null; }
  }
  async function removeTeam(id) {
    try { await api('DELETE', cat('/teams/' + enc(id))); state.teams = state.teams.filter((t) => t.id !== id); changed(); return true; }
    catch (e) { fail(e); return false; }
  }

  // ---- Projects --------------------------------------------------------------------------------
  async function loadProjects() {
    const g = generation;
    try {
      const r = await api('GET', cat('/projects'));
      if (g === generation) { state.projects = r.projects || []; changed(); }
    } catch (e) { if (e.code !== 'signed_out') fail(e); }
  }

  async function createProject(name) {
    try {
      const p = await api('POST', cat('/projects'), { name: String(name) });
      state.projects = [...state.projects.filter((x) => x.name !== p.name), p];
      changed();
      return p;
    } catch (e) { fail(e); return null; }
  }

  /** Renames a project; its conversations follow. */
  async function renameProject(name, newName) {
    try {
      const p = await api('PATCH', cat('/projects/' + enc(name)), { name: String(newName) });
      state.projects = state.projects.map((x) => (x.name === name ? p : x));
      // A detached conversation belonged to an earlier project of this name, not to this one.
      const follow = (c) => (c.project === name && !c.projectDetached ? { ...c, project: p.name } : c);
      if (state.current) state.current.conversation = follow(state.current.conversation);
      state.conversations = state.conversations.map(follow);
      changed();
      return p;
    } catch (e) { fail(e); return null; }
  }
  /** Moves a project to the trash (refused with 409 while an AI is writing in it). */
  async function deleteProject(name) {
    try {
      await api('DELETE', cat('/projects/' + enc(name)));
      state.projects = state.projects.filter((x) => x.name !== name);
      changed();
      return true;
    } catch (e) { fail(e); return false; }
  }

  /**
   * Reads again which project each conversation belongs to, after one was trashed or restored here. The open
   * conversation takes only its project from the answer: everything else about it comes from the live stream.
   */
  async function refreshProjectLinks() {
    const open = state.current, g = generation;
    const link = async () => {
      if (!open) return;
      try {
        const { conversation: c } = await api('GET', cat('/conversations/' + enc(open.conversation.id)));
        if (g !== generation || state.current !== open || !c) return;
        open.conversation = { ...open.conversation, project: c.project, projectDetached: !!c.projectDetached };
        changed();
      } catch { /* the next event or snapshot brings it */ }
    };
    await Promise.all([loadProjects(), loadConversations(), link()]);
  }

  // ---- Project memory --------------------------------------------------------------------------
  // Read only when it is opened, never with the page. Both calls throw ApiError (409 stale_memory: saved
  // elsewhere since it was read) and give null when the answer no longer belongs to the open tab or a
  // newer read took over. A memory remembers its tab and project, so a write goes where it was read.
  let memoryTurn = 0;
  const memoryPath = (m) => `/api/${m.category}/projects/${enc(m.project)}/memory`;
  const memoryEntry = (e) => ({ id: String(e.id), kind: e.kind, text: String(e.text), enabled: !!e.enabled });
  function memoryFrom(r, { category, project }) {
    if (!r || typeof r.revision !== 'string' || !Array.isArray(r.entries)) throw new ApiError(0, 'bad_answer', 'The server returned no project memory.');
    return { category, project, revision: r.revision, entries: r.entries.map(memoryEntry) };
  }
  async function loadMemory(project) {
    const at = { category: state.category, project: String(project) };
    const g = tabGeneration, turn = ++memoryTurn;
    const stale = () => g !== tabGeneration || turn !== memoryTurn;
    try {
      const r = await api('GET', memoryPath(at), undefined, { timeoutMs: 30_000 });
      return stale() ? null : memoryFrom(r, at);
    } catch (e) { if (stale()) return null; throw e; }
  }
  /** Replaces the whole list, on top of the revision it was read at. One save at a time. */
  async function saveMemory(memory, entries) {
    if (state.busy.memory) throw new ApiError(0, 'busy', 'Memory is still being saved.');
    const g = tabGeneration;
    memoryTurn++;                 // a read still under way is older than this
    setBusy('memory', true);
    try {
      const r = await api('PUT', memoryPath(memory), { revision: memory.revision, entries: entries.map(memoryEntry) }, { timeoutMs: 30_000 });
      return g === tabGeneration ? memoryFrom(r, memory) : null;
    } finally { setBusy('memory', false); }
  }

  // ---- Servers ---------------------------------------------------------------------------------
  async function loadServers() {
    const g = generation;
    try {
      const r = await api('GET', cat('/servers'));
      if (g === generation) { state.servers = r.servers || []; changed(); }
    } catch (e) { if (e.code !== 'signed_out') fail(e); }
  }

  const putServer = (sv) => {
    const i = state.servers.findIndex((x) => x.name === sv.name);
    state.servers = i >= 0 ? state.servers.map((x, k) => (k === i ? sv : x)) : [...state.servers, sv];
    changed();
    return sv;
  };

  /** {name, host, port?, user, jump?, note?}: the runner makes a key; show sv.publicKey to the owner. */
  async function addServer(input) {
    try { return putServer(await api('POST', cat('/servers'), input)); } catch (e) { fail(e); return null; }
  }
  async function updateServer(name, patch) {
    try { return putServer(await api('PATCH', cat('/servers/' + enc(name)), patch)); } catch (e) { fail(e); return null; }
  }
  /** Without a fingerprint: reads the host key (state "unconfirmed", fingerprint shown). With the
   *  fingerprint the owner confirmed: pins it and signs in once. */
  async function checkServer(name, fingerprint) {
    const body = fingerprint ? { fingerprint: String(fingerprint) } : {};
    try { return putServer(await api('POST', cat('/servers/' + enc(name) + '/check'), body)); } catch (e) { fail(e); return null; }
  }
  /** A server whose host key no longer matches the pinned one: state failed, `offered` is the key it shows
   *  now. Sending that fingerprint back is the owner's yes to pin it. */
  function hostKeyChange(sv) {
    if (!sv || sv.state !== 'failed' || !sv.offered) return null;
    return { pinned: sv.fingerprint, now: sv.offered };
  }
  function hostKeyQuestion(sv, change) {
    return `The identity of ${sv.name} (${sv.host}) has changed.\n\nPinned: ${change.pinned || 'unknown'}\nNow:    ${change.now}\n\n`
      + 'This is expected after the server was reinstalled or its SSH keys were replaced. Otherwise another machine may be answering '
      + 'at that address, and it would receive what the AIs send there. Compare the new fingerprint with the one the server itself shows '
      + '(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on its console) before you accept it.\n\nAccept the new key?';
  }
  /** Asks first (confirm is required), then pins the new key. */
  async function acceptHostKey(name, confirm) {
    const sv = state.servers.find((x) => x.name === name);
    const change = hostKeyChange(sv);
    if (!change || !change.now) return false;
    if (typeof confirm !== 'function') throw new Error('Accepting a changed host key needs a confirm(message) callback.');
    if (!(await confirm(hostKeyQuestion(sv, change)))) return false;
    return !!(await checkServer(name, change.now));
  }

  async function deleteServer(name) {
    try {
      await api('DELETE', cat('/servers/' + enc(name)));
      state.servers = state.servers.filter((x) => x.name !== name);
      if (state.current) state.current.conversation = { ...state.current.conversation, servers: (state.current.conversation.servers || []).filter((n) => n !== name) };
      changed();
    } catch (e) { fail(e); }
  }
  async function copyPublicKey(name, clipboard = globalThis.navigator && globalThis.navigator.clipboard) {
    const sv = state.servers.find((x) => x.name === name);
    if (!sv || !clipboard) return false;
    await clipboard.writeText(sv.publicKey);
    return true;
  }

  // ---- Bypass and connected servers: both need an explicit yes ---------------------------------
  // confirm(message) is the page's own question (a dialog, or window.confirm in the plain page);
  // it may return a promise. Without it, the change is refused, so no design can skip the question.
  function bypassQuestion(servers) {
    const base = 'Turn on bypass? The AIs will run commands without asking first. The sandbox, the category and the firewall stay as they are.';
    return servers.length ? `${base} Connected servers: ${servers.join(', ')}. On those servers the AIs will also act without asking.` : base;
  }

  /** The accounts a turn can use: the servers and every server they go through (jump). */
  function reach(names) {
    const out = new Set();
    const add = (n) => { if (out.has(n)) return; out.add(n); const j = (state.servers.find((s) => s.name === n) || {}).jump; if (j) add(j); };
    for (const n of names) add(n);
    return [...out].sort();
  }
  // The runner decides: the yes travels with the change as {confirm: {bypass, servers}}, naming
  // every account. When the runner knows more (a running turn still holds a server), it answers 428 with
  // its list; the owner is asked again with that list, and only a yes to it is sent.
  async function patchWithYes(patch, names, confirm, question) {
    if (!(await confirm(question(names)))) return false;
    try {
      const c = await api('PATCH', cat('/conversations/' + enc(state.current.conversation.id)), { ...patch, confirm: { bypass: true, servers: names } });
      applyConversation(c);
      return true;
    } catch (e) {
      const more = e.status === 428 && e.data ? (e.data.servers || (e.data.error && e.data.error.servers)) : null;
      if (Array.isArray(more) && JSON.stringify([...more].sort()) !== JSON.stringify(names)) return patchWithYes(patch, [...more].sort(), confirm, question);
      fail(e);
      return false;
    }
  }

  async function setBypass(on, confirm) {
    if (!state.current) return false;
    const conv = state.current.conversation;
    if (on && !conv.bypass) {
      if (typeof confirm !== 'function') throw new Error('Turning bypass on needs a confirm(message) callback.');
      return patchWithYes({ bypass: true }, reach(conv.servers || []), confirm, bypassQuestion);
    }
    return !!(await updateConversation({ bypass: !!on }));
  }

  async function setServers(names, confirm) {
    if (!state.current) return false;
    const conv = state.current.conversation;
    const list = [...new Set(names.map(String))];
    const added = list.filter((n) => !(conv.servers || []).includes(n));
    if (conv.bypass && added.length) {
      if (typeof confirm !== 'function') throw new Error('Connecting a server while bypass is on needs a confirm(message) callback.');
      // Every question names every account (jump servers too), and a 428 with a longer list asks again:
      // the owner's confirm is used for each round, never a silent yes.
      const q = (accounts) => `Bypass is on. Connect ${added.join(', ')}? The AIs will run commands on ${added.length > 1 ? 'those servers' : 'that server'} without asking first. `
        + `Accounts they will have: ${accounts.join(', ')}.`;
      return patchWithYes({ servers: list }, reach(list), confirm, q);
    }
    return !!(await updateConversation({ servers: list }));
  }

  // ---- Conversations -------------------------------------------------------------------------
  async function loadConversations() {
    const g = generation;
    setBusy('list', true);
    try {
      const q = new URLSearchParams({ q: state.search, archived: state.archived ? '1' : '0' });
      if (!state.search) q.delete('q');
      const r = await api('GET', cat('/conversations?' + q.toString()));
      if (g === generation) state.conversations = r.conversations || [];
    } catch (e) { if (e.code !== 'signed_out') fail(e); } finally { setBusy('list', false); }
  }

  function search(text) {
    state.search = String(text || '');
    changed();
    if (searchTimer) timers.clearTimeout(searchTimer);
    searchTimer = timers.setTimeout(() => { searchTimer = null; loadConversations(); }, 250);
  }

  function showArchived(on) { state.archived = !!on; return loadConversations(); }

  async function createConversation(input = {}) {
    if (Array.isArray(input.members)) input = { ...input, members: input.members.map(memberBody) };
    try {
      const c = await api('POST', cat('/conversations'), input);
      state.conversations = [c, ...state.conversations.filter((x) => x.id !== c.id)];
      changed();
      await openConversation(c.id);
      return c;
    } catch (e) { fail(e); return null; }
  }

  async function openConversation(id) {
    closeStream();
    const g = ++generation;
    setBusy('conversation', true);
    try {
      const snap = await api('GET', cat('/conversations/' + enc(id)));
      if (g !== generation) return;
      state.current = { conversation: snap.conversation, messages: snap.messages || [], approvals: snap.approvals || [], team: teamFrom(snap.team), waiting: snap.waiting || [], cursor: Number(snap.cursor) || 0 };
      state.attachments = []; state.uploads = []; state.error = null;
      changed();
      retries = 0;
      openStream();
    } catch (e) { if (e.code !== 'signed_out') fail(e); } finally { setBusy('conversation', false); }
  }

  function closeConversation() { closeStream(); generation++; state.current = null; changed(); }

  /** updateConversation(patch) for the open one, or updateConversation(id, patch). members: between turns only (409 busy). */
  async function updateConversation(idOrPatch, maybePatch) {
    const id = typeof idOrPatch === 'string' ? idOrPatch : state.current && state.current.conversation.id;
    let patch = typeof idOrPatch === 'string' ? maybePatch : idOrPatch;
    if (!id || !patch) return null;
    if (Array.isArray(patch.members)) patch = { ...patch, members: patch.members.map(memberBody) };
    try {
      const c = await api('PATCH', cat('/conversations/' + enc(id)), patch);
      applyConversation(c);
      return c;
    } catch (e) { fail(e); return null; }
  }

  async function deleteConversation() {
    if (!state.current) return;
    const id = state.current.conversation.id;
    try {
      await api('DELETE', cat('/conversations/' + enc(id)));
      state.conversations = state.conversations.filter((c) => c.id !== id);
      closeConversation();
    } catch (e) { fail(e); }
  }

  // ---- Messages, stop, approvals, files ------------------------------------------------------
  /** when, while an AI answers: 'break' (read at the next break, or sent after the answer) or 'now' (stops it). */
  async function send(text, { image = null, when = 'break' } = {}) {
    if (!state.current || state.busy.send || state.uploads.some(u => u.status === 'uploading')) return null;
    const current = state.current;
    const body = { text: String(text), files: state.attachments.map((f) => f.id), when };
    if (image) body.image = image;
    setBusy('send', true);
    try {
      const r = await api('POST', cat('/conversations/' + enc(state.current.conversation.id) + '/messages'), body);
      if (state.current !== current) return null;
      saveDraft('');
      lastTyping = 0;
      state.attachments = state.attachments.filter(f => !body.files.includes(f.id));
      state.uploads = state.uploads.filter((u) => u.status !== 'done');
      if (r && r.message) upsertMessage(r.message);
      changed();
      activitySoon();
      return r && (r.message || r.waiting);     // what waits comes with the stream
    } catch (e) { fail(e); return null; } finally { setBusy('send', false); }
  }

  async function stop() {
    if (!state.current) return;
    try { await api('POST', cat('/conversations/' + enc(state.current.conversation.id) + '/stop'), {}); activitySoon(); } catch (e) { fail(e); }
  }

  // ---- Messages that wait ----
  async function sendWaiting(id) {
    if (!state.current) return false;
    try { await api('POST', cat('/conversations/' + enc(state.current.conversation.id) + '/waiting/' + enc(id) + '/send'), {}); activitySoon(); return true; } catch (e) { fail(e); return false; }
  }
  /** Takes it off the list. toEdit: gives it back for the box; null when it is gone, an AI has it, or another
   *  conversation is open by now (its words are then kept as that conversation's draft). */
  async function removeWaiting(id, toEdit = false) {
    if (!state.current) return null;
    const conv = state.current.conversation.id, key = draftKey();
    try {
      const { waiting } = await api('DELETE', cat('/conversations/' + enc(conv) + '/waiting/' + enc(id)));
      if (key === draftKey()) {
        state.current.waiting = state.current.waiting.filter((w) => w.id !== id);
        changed();
        return waiting;
      }
      if (toEdit) try { storage?.setItem(key, [waiting.text, storage.getItem(key)].filter(Boolean).join('\n\n')); } catch { /* storage full or off */ }
      return null;
    } catch (e) { fail(e); return null; }
  }
  /** The files of a message that goes back into the box. */
  function attach(files) { state.attachments = [...state.attachments, ...files.filter((f) => !state.attachments.some((x) => x.id === f.id))]; changed(); }

  // ---- Resuming a team's unfinished tasks ----
  // One request per click, never repeated by itself. members: { taskId: memberId } for what the person
  // handed to somebody else. Gives { ok: true }, { ok: false, error } for a refusal, or null when a request
  // is under way already or the answer belongs to a conversation that is no longer open.
  const resumeKey = () => (state.current ? state.category + ':' + state.current.conversation.id : null);
  async function resume(group, members = {}) {
    const key = resumeKey();
    if (!key || resuming.has(key)) return null;
    const path = cat('/conversations/' + enc(state.current.conversation.id) + '/resume');
    resuming.add(key);
    changed();
    let result;
    try {
      const message = await api('POST', path, Object.keys(members).length ? { group, members } : { group });
      // The stream may have brought the new answer already, and further than this.
      if (resumeKey() === key && message?.id && !findMessage(message.id)) upsertMessage(message);
      activitySoon();
      result = { ok: true };
    } catch (error) { result = { ok: false, error }; }
    resuming.delete(key);
    changed();
    return resumeKey() === key ? result : null;
  }

  async function respond(approvalId, allow) {
    try {
      const a = await api('POST', cat('/approvals/' + enc(approvalId)), { allow: !!allow });
      if (a) upsertApproval(a);
      changed();
    } catch (e) { fail(e); }
  }

  // The runner orders files by arrival. Keep consecutive pastes in order even on a slow connection.
  const uploadsByChat = new WeakMap();
  /** Uploads files (File or Blob with a name) to the open conversation; they go with the next message. */
  async function upload(files) {
    const chat = state.current;
    if (!chat) return;
    const batch = uploadBatch(files, uploadsByChat.get(chat));
    uploadsByChat.set(chat, batch);
    try { await batch; }
    finally { if (uploadsByChat.get(chat) === batch) uploadsByChat.delete(chat); }
  }

  /** One large attachment, piece by piece, each going on where the last confirmed one ended. */
  async function uploadPieces(category, convId, file, entry) {
    entry.percent = 0; changed();
    const at = `/api/${category}/fs/upload/`;
    const { id } = await api('POST', at + 'start', { conversation: convId, name: entry.name, size: file.size, type: file.type || null });
    try {
      let offset = 0, tries = 0;
      while (offset < file.size) {
        if (entry.status !== 'uploading') throw new ApiError(0, 'cancelled', 'Cancelled.');
        const end = Math.min(offset + UPLOAD_PIECE, file.size);
        try {
          const r = await api('PUT', at + enc(id) + '?offset=' + offset, undefined, { raw: file.slice(offset, end), headers: { 'Content-Type': 'application/octet-stream' } });
          offset = r.offset; tries = 0;
        } catch (e) {
          if (e.status === 409 && typeof e.data?.offset === 'number' && ++tries < UPLOAD_TRIES) offset = e.data.offset;
          else if ((e.status === 0 || e.status >= 500 || e.status === 408 || e.status === 429) && ++tries < UPLOAD_TRIES) {
            await new Promise((r) => timers.setTimeout(r, Math.min(30_000, 1000 * 2 ** (tries - 1))));
          } else throw e;
        }
        entry.percent = Math.floor(offset / file.size * 100);
        state.uploads = [...state.uploads];
        changed();
      }
      if (entry.status !== 'uploading') throw new ApiError(0, 'cancelled', 'Cancelled.');
      return await api('POST', at + enc(id) + '/finish', {});
    } catch (e) {
      api('DELETE', at + enc(id)).catch(() => {});   // what is left behind goes after a day anyway
      throw e;
    }
  }
  /** Takes an upload off the list; one under way stops after the piece it is sending. */
  function dropUpload(entry) { if (entry.status === 'uploading') entry.status = 'cancelled'; state.uploads = state.uploads.filter((u) => u !== entry); changed(); }

  async function uploadBatch(files, previous) {
    if (!state.current) return;
    // Fixed when queued: every file of the batch goes to this category and conversation, whatever the
    // page shows by the time it is sent.
    const category = state.category;
    const convId = state.current.conversation.id;
    const here = () => state.category === category && state.current && state.current.conversation.id === convId;
    // Queue the entire selection before the first request. The browser can show pictures immediately.
    const queue = Array.from(files, file => {
      const entry = { name: file.name || 'file', size: file.size, status: 'uploading', error: null };
      if (file.size > MAX_UPLOAD) { entry.status = 'too_large'; entry.error = 'Files can be at most 2 GB.'; }
      else if (file instanceof Blob && isInlineImage({ mime: file.type })) entry.preview = URL.createObjectURL(file);
      return { file, entry };
    });
    state.uploads = [...state.uploads, ...queue.map(item => item.entry)];
    changed();
    if (previous) await previous;
    for (const { file, entry } of queue) {
      if (entry.status !== 'uploading') continue;
      try {
        const ref = file.size > WHOLE_UPLOAD ? await uploadPieces(category, convId, file, entry) : await api('POST', `/api/${category}/conversations/${enc(convId)}/files`, undefined, {
          raw: file, headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': enc(entry.name) },
        });
        entry.status = 'done';
        if (here() && state.uploads.includes(entry)) state.attachments = [...state.attachments, ref];
      } catch (e) { if (entry.status !== 'cancelled') { entry.status = 'failed'; entry.error = e.message; } }
      finally {
        if (entry.preview) { URL.revokeObjectURL(entry.preview); delete entry.preview; }
      }
      state.uploads = [...state.uploads];
      changed();
    }
  }

  function removeAttachment(id) { state.attachments = state.attachments.filter((f) => f.id !== id); changed(); }
  function fileUrl(id) { return cat('/files/' + enc(id)); }
  function dismissError() { state.error = null; changed(); }

  async function signOut() {
    try { await api('POST', '/logout', {}); } catch { /* signed out either way */ }
    closeStream();
    state.signedOut = true;
    changed();
    if (!env.fetch) globalThis.location.assign('/');
  }

  // ---- Activity in every category, for every open window -----------------------------------------
  // GET /api/activity every few seconds: every 4 s while the window is shown, every 15 s while hidden
  // (never stopped: a background tab's title and icon still follow), at once when a turn starts or ends
  // here. One request at a time; the next is planned only when the last has answered, so a slow server
  // never collects a pile. Tests that pass their own timers get no polling unless they pass pollTimers.
  const pollTimers = env.pollTimers || (env.timers ? null : { setTimeout: (f, ms) => globalThis.setTimeout(f, ms), clearTimeout: (t) => globalThis.clearTimeout(t) });
  const doc = env.document !== undefined ? env.document : globalThis.document;
  const hidden = env.hidden || (() => !!(doc && doc.hidden));
  const activityReaders = new Set();     // told of every read, also one that changed nothing: fn(activity, asked for at)
  let pollTimer = null, polling = false, pollAgain = false, soonTimer = null;
  async function pollActivity() {
    if (!pollTimers || state.signedOut) return;
    if (polling) { pollAgain = true; return; }
    if (pollTimer) { pollTimers.clearTimeout(pollTimer); pollTimer = null; }
    polling = true;
    try {
      const askedAt = now();
      const r = await api('GET', '/api/activity');
      const next = {};
      for (const c of state.categories) next[c.id] = Array.isArray(r && r.activity && r.activity[c.id]) ? r.activity[c.id] : [];
      if (JSON.stringify(next) !== JSON.stringify(state.activity)) { state.activity = next; changed(); }
      if (r && r.activity) for (const fn of activityReaders) fn(next, askedAt);
    } catch { /* the next round tries again; a 401 is handled by api() */ }
    polling = false;
    if (state.signedOut) return;
    if (pollAgain) { pollAgain = false; return pollActivity(); }
    pollTimer = pollTimers.setTimeout(() => { pollTimer = null; pollActivity(); }, hidden() ? 15000 : 4000);
  }
  /** A turn started, ended or asks something here: other windows hear it from the server, this one at once. */
  function activitySoon() {
    if (!pollTimers || soonTimer) return;
    soonTimer = pollTimers.setTimeout(() => { soonTimer = null; pollActivity(); }, 400);
  }
  if (pollTimers && doc && doc.addEventListener) {
    doc.addEventListener('visibilitychange', () => {
      if (hidden() || !state.categories.length) return;
      pollActivity();
      if (now() - stateAt > 60_000) refreshStateQuietly();
    });
  }

  // ---- The live stream -----------------------------------------------------------------------
  function streamUrl() {
    const c = state.current;
    return `/live/${state.category}/conversations/${enc(c.conversation.id)}/events?after=${c.cursor}`;
  }

  function openStream(quiet = false) {
    if (!state.current || !ES) return;
    const g = generation;
    const source = new ES(streamUrl());
    es = source;
    if (!quiet) { state.stream = 'connecting'; changed(); }
    for (const name of STREAM_EVENTS) {
      source.addEventListener(name, (ev) => {
        if (g !== generation || !state.current) return;
        const seq = Number(ev.lastEventId);
        if (seq && seq <= state.current.cursor) return;   // seen already (resumed stream)
        let data;
        try { data = JSON.parse(ev.data); } catch { return; }
        apply(name, data);
        if (seq) state.current.cursor = seq;
        changed();
      });
    }
    let openedAt = null;
    source.onopen = () => { if (g === generation) { retries = 0; openedAt = now(); if (state.stream !== 'open') { state.stream = 'open'; changed(); } } };
    // Any error: close, ask whether we are still signed in, then reconnect from the cursor.
    source.onerror = async () => {
      source.close();
      if (g !== generation || es !== source) return;
      es = null;
      // The runner ends every stream after 60 s: come straight back with the cursor, without a visible
      // break. nginx checks the session again on the way in; a refusal then takes the careful path below.
      if (openedAt !== null && now() - openedAt >= 50_000) { openStream(true); return; }
      state.stream = 'retrying';
      changed();
      try { await api('GET', '/api/session'); } catch (e) { if (e.code === 'signed_out') return; }
      if (g !== generation) return;
      const wait = Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
      retryTimer = timers.setTimeout(() => { retryTimer = null; if (g === generation) openStream(); }, wait);
    };
  }

  function closeStream() {
    if (retryTimer) { timers.clearTimeout(retryTimer); retryTimer = null; }
    if (es) { es.close(); es = null; }
    state.stream = 'idle';
  }

  // ---- Applying events -----------------------------------------------------------------------
  function findMessage(id) { return state.current && state.current.messages.find((m) => m.id === id); }

  function upsertMessage(m) {
    const list = state.current.messages;
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) list[i] = m; else { list.push(m); list.sort((a, b) => a.createdAt - b.createdAt); }
  }

  function upsertApproval(a) {
    if (!state.current || a.conversationId !== state.current.conversation.id) return;
    const list = state.current.approvals;
    const i = list.findIndex((x) => x.id === a.id);
    if (i >= 0) list[i] = a; else list.push(a);
  }

  function applyConversation(c) {
    if (state.current && state.current.conversation.id === c.id) state.current.conversation = c;
    state.conversations = state.conversations.map((x) => (x.id === c.id ? c : x));
    changed();
  }

  function apply(name, d) {
    switch (name) {
      case 'message': {
        const was = findMessage(d.id);
        if (!was || was.status !== d.status) activitySoon();
        if (was && was.status === 'running' && d.status !== 'running' && d.author !== 'user') stateAfterTurn();   // a turn ended: plan numbers moved
        upsertMessage(d);
        break;
      }
      case 'text': { const m = findMessage(d.messageId); if (m) m.text += d.delta; break; }
      case 'thinking': { const m = findMessage(d.messageId); if (m) m.thinking += d.delta; break; }
      case 'tool': {
        const m = findMessage(d.messageId);
        if (!m) break;
        const i = m.tools.findIndex((t) => t.id === d.tool.id);
        if (i >= 0) m.tools[i] = d.tool; else m.tools.push(d.tool);
        break;
      }
      case 'file': { const m = findMessage(d.messageId); if (m && !m.files.some((f) => f.id === d.file.id)) m.files.push(d.file); break; }
      case 'waiting': state.current.waiting = d.waiting || []; break;
      case 'approval': upsertApproval(d); activitySoon(); break;
      case 'conversation': applyConversation(d); activitySoon(); break;
      // One whole task at a time; a new one goes last, so the numbers stay.
      case 'task': {
        const { team } = state.current;
        if (d.conversationId !== state.current.conversation.id) break;
        const known = team.tasks.some((t) => t.id === d.id);
        state.current.team = { ...team, tasks: known ? team.tasks.map((t) => (t.id === d.id ? d : t)) : [...team.tasks, d] };
        break;
      }
      case 'resume': state.current.team = { ...state.current.team, resume: d.resume || null }; break;
      case 'limits': state.providers = state.providers.map((p) => (p.id === d.provider ? { ...p, limits: d.limits } : p)); break;
    }
  }

  return {
    state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start, selectCategory, refreshState: () => loadState(true), setMcp,
    loadRoles, loadTeams, addRole, updateRole, removeRole, addTeam, updateTeam, removeTeam,
    loadPrograms, refreshActivity: pollActivity, onActivity(fn) { activityReaders.add(fn); return () => activityReaders.delete(fn); }, refreshStateQuietly, loadProjects, createProject, renameProject, deleteProject, refreshProjectLinks, loadMemory, saveMemory, hostKeyChange, hostKeyQuestion, acceptHostKey, loadServers, addServer, updateServer, checkServer, deleteServer, copyPublicKey,
    setBypass, setServers, bypassQuestion,
    api, request, refreshSession, categoryPath: cat, fail,
    loadConversations, search, showArchived, createConversation, openConversation, closeConversation,
    updateConversation, deleteConversation, send, sendWaiting, removeWaiting, attach, stop, resume, resuming: () => resuming.has(resumeKey()), respond, upload, dropUpload, removeAttachment, fileUrl, dismissError, signOut,
    // tabs, the account, the AIs' own sign-in
    addTab, updateTab, orderTabs, removeTab, reloadTabs,
    account, changePassword, totpStart, totpConfirm, totpOff, reauth, signOutAll, serverStatus, serverBackup, serverTool,
    signIn, signInInput, signInCancel, signOutAi, watchSignIns,
    // staying signed in, drafts
    saveDraft, draft, noteTyping() { lastTyping = now(); }, addBusyCheck(f) { busyChecks.add(f); return () => busyChecks.delete(f); },
    checkRenewal, renewNow, signInAgain, whenSignedIn,
    // helpers for the view
    provider: (id) => state.providers.find((p) => p.id === id) || null,
    models: (id) => (state.providers.find((p) => p.id === id) || { models: [] }).models,
    /** "Auto (now Opus 5.5)", "Fable 5.2 (new)"; an id the vendor no longer lists is shown as it is. */
    modelLabel(providerId, modelId) {
      const m = ((state.providers.find((p) => p.id === providerId) || { models: [] }).models || []).find((x) => x.id === modelId);
      if (!m) return String(modelId);
      return m.label + (m.resolves && m.resolves !== m.label ? ` (now ${m.resolves})` : '') + (m.isNew ? ' (new)' : '');
    },
    pendingApprovals: () => (state.current ? state.current.approvals.filter((a) => a.state === 'pending') : []),
  };
}

// ---- Markdown: a safe subset, built as DOM nodes, never as HTML strings ------------------------

/** An absolute http, https or mailto URL, normalised; null for anything else. */
export function safeHref(raw) {
  const s = String(raw || '');
  if (!/^(https?:\/\/|mailto:)/i.test(s)) return null;
  try {
    const u = new URL(s);
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null;
  } catch { return null; }
}

const BLOCK_START = /^(\s{0,3}(#{1,6}\s|```|~~~|>|[-*+]\s|\d{1,9}[.)]\s)|\s*([-*_])(\s*\3){2,}\s*$)/;

/** Parses markdown into a small tree of plain objects (see the tests for the shapes). */
export function markdown(text) {
  return blocks(String(text || '').replace(/\r\n?/g, '\n').split('\n'));
}

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { i++; continue; }
    let m;
    if ((m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/))) {
      const fence = m[1];
      const lang = /^[A-Za-z0-9+#._-]{1,20}$/.test(m[2]) ? m[2] : '';
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[0].repeat(fence.length))) body.push(lines[i++]);
      if (i >= lines.length) while (body.length && body[body.length - 1] === '') body.pop(); // still streaming
      i++;
      out.push({ t: 'code', lang, text: body.join('\n') });
      continue;
    }
    if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) { out.push({ t: 'h', level: m[1].length, c: inline(m[2]) }); i++; continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push({ t: 'hr' }); i++; continue; }
    if (/^\s{0,3}>/.test(line)) {
      const inner = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) inner.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      out.push({ t: 'quote', c: blocks(inner) });
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+/))) {
      const ordered = /\d/.test(m[2]);
      const indent = m[1].length;
      const items = [];
      while (i < lines.length) {
        const im = lines[i].match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
        if (!im || im[1].length !== indent || /\d/.test(im[2]) !== ordered) break;
        const width = im[1].length + im[2].length + 1;
        const item = [im[3]];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (/^\s*$/.test(l)) {
            if (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && lines[i + 1].match(/^\s*/)[0].length > indent) { item.push(''); i++; continue; }
            break;
          }
          const lead = l.match(/^\s*/)[0].length;
          if (lead > indent) { item.push(l.slice(Math.min(lead, width))); i++; continue; }
          if (BLOCK_START.test(l)) break;
          item.push(l.trim()); i++;
        }
        items.push(blocks(item).map((b, k) => (k === 0 && b.t === 'p' ? { ...b, tight: true } : b)));
      }
      out.push({ t: ordered ? 'ol' : 'ul', start: ordered ? parseInt(m[2], 10) : 1, items });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push({ t: 'table', align, head: head.map(inline), rows: rows.map((r) => head.map((_, k) => inline(r[k] || ''))) });
      continue;
    }
    const para = [line];
    i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !BLOCK_START.test(lines[i])) para.push(lines[i++]);
    out.push({ t: 'p', c: inline(para.map((l) => l.trim()).join('\n')) });
  }
  return out;
}

/** Inline markdown: code, links, emphasis, strike, autolinks, hard breaks. Everything else is text. */
function inline(s) {
  const out = [];
  let text = '';
  const flush = () => { if (text) { out.push({ t: 'text', v: text }); text = ''; } };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const rest = s.slice(i);
    let m;
    if (ch === '\\' && i + 1 < s.length && /[\\`*_{}\[\]()#+\-.!~|<>]/.test(s[i + 1])) { text += s[i + 1]; i += 2; continue; }
    if (ch === '\n') { flush(); out.push({ t: 'br' }); i++; continue; }
    if (ch === '`' && (m = rest.match(/^(`+)([\s\S]*?[^`])\1(?!`)/))) { flush(); out.push({ t: 'code', v: m[2].replace(/^ (.*) $/, '$1') }); i += m[0].length; continue; }
    if ((ch === '!' || ch === '[') && (m = rest.match(/^!?\[((?:\\.|[^\]\\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/))) {
      const href = safeHref(m[2]);
      if (href) { flush(); out.push({ t: 'a', href, c: inline(m[1] || m[2]) }); i += m[0].length; continue; }
      text += m[0]; i += m[0].length; continue;
    }
    if (ch === '<' && (m = rest.match(/^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i))) {
      const href = safeHref(m[1]);
      if (href) { flush(); out.push({ t: 'a', href, c: [{ t: 'text', v: m[1] }] }); i += m[0].length; continue; }
    }
    if ((ch === 'h' || ch === 'H') && (i === 0 || /[\s(]/.test(s[i - 1])) && (m = rest.match(/^https?:\/\/[^\s<>"]+/i))) {
      const url = m[0].replace(/[.,;:!?)'"]+$/, '');
      const href = safeHref(url);
      if (href) { flush(); out.push({ t: 'a', href, c: [{ t: 'text', v: url }] }); i += url.length; continue; }
    }
    if (ch === '~' && (m = rest.match(/^~~(?=\S)([\s\S]*?\S)~~/))) { flush(); out.push({ t: 'del', c: inline(m[1]) }); i += m[0].length; continue; }
    if ((ch === '*' || ch === '_') && rest[1] === ch && (m = rest.match(ch === '*' ? /^\*\*(?=\S)([\s\S]*?\S)\*\*/ : /^__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9])/))) {
      if (ch === '*' || i === 0 || !/[A-Za-z0-9]/.test(s[i - 1])) { flush(); out.push({ t: 'strong', c: inline(m[1]) }); i += m[0].length; continue; }
    }
    if ((ch === '*' || ch === '_') && (m = rest.match(ch === '*' ? /^\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/ : /^_(?=\S)([\s\S]*?\S)_(?![A-Za-z0-9])/))) {
      if (ch === '*' || i === 0 || !/[A-Za-z0-9]/.test(s[i - 1])) { flush(); out.push({ t: 'em', c: inline(m[1]) }); i += m[0].length; continue; }
    }
    text += ch;
    i++;
  }
  flush();
  return out;
}

/** Builds DOM nodes for markdown text with createElement and text nodes only. */
export function renderMarkdown(text, doc = globalThis.document) {
  const frag = doc.createDocumentFragment();
  for (const b of markdown(text)) frag.appendChild(renderBlock(b, doc));
  return frag;
}

function el(doc, tag, children = []) {
  const e = doc.createElement(tag);
  for (const c of children) e.appendChild(c);
  return e;
}

function renderInline(nodes, doc) {
  return nodes.map((n) => {
    switch (n.t) {
      case 'text': return doc.createTextNode(n.v);
      case 'br': return doc.createElement('br');
      case 'code': { const e = doc.createElement('code'); e.textContent = n.v; return e; }
      case 'strong': return el(doc, 'strong', renderInline(n.c, doc));
      case 'em': return el(doc, 'em', renderInline(n.c, doc));
      case 'del': return el(doc, 'del', renderInline(n.c, doc));
      case 'a': {
        const a = el(doc, 'a', renderInline(n.c, doc));
        a.setAttribute('href', n.href);
        a.setAttribute('rel', 'noopener noreferrer nofollow');
        a.setAttribute('target', '_blank');
        return a;
      }
      default: return doc.createTextNode('');
    }
  });
}

function renderBlock(b, doc) {
  switch (b.t) {
    case 'p': return el(doc, 'p', renderInline(b.c, doc));
    case 'h': return el(doc, 'h' + Math.min(6, Math.max(1, b.level)), renderInline(b.c, doc));
    case 'hr': return doc.createElement('hr');
    case 'quote': return el(doc, 'blockquote', b.c.map((x) => renderBlock(x, doc)));
    case 'code': {
      const code = doc.createElement('code');
      code.textContent = b.text;
      if (b.lang) code.dataset.lang = b.lang;
      return el(doc, 'pre', [code]);
    }
    case 'ul': case 'ol': {
      const list = el(doc, b.t, b.items.map((item) => el(doc, 'li', item.map((x) => (x.tight ? el(doc, 'span', renderInline(x.c, doc)) : renderBlock(x, doc))))));
      if (b.t === 'ol' && b.start !== 1) list.setAttribute('start', String(b.start));
      return list;
    }
    case 'table': {
      const cell = (tag, content, k) => {
        const c = el(doc, tag, renderInline(content, doc));
        if (b.align[k]) c.dataset.align = b.align[k];
        return c;
      };
      const head = el(doc, 'thead', [el(doc, 'tr', b.head.map((h, k) => cell('th', h, k)))]);
      const body = el(doc, 'tbody', b.rows.map((r) => el(doc, 'tr', r.map((c, k) => cell('td', c, k)))));
      return el(doc, 'table', [head, body]);
    }
    default: return doc.createTextNode('');
  }
}
