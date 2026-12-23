// Notifications on this device: what to tell, when, and never twice. No DOM here.
// The only source is the activity the page reads anyway (GET /api/activity) and the open conversation.
// Several open pages of one browser share the settings and a small ledger in localStorage; a lock (Web
// Locks) makes one page tell, and tells the others which conversation somebody is looking at.

export const KINDS = [
  { id: 'finished', label: 'Tell me when an answer is finished', title: 'Answer finished' },
  { id: 'decision', label: 'Tell me when a decision is needed', title: 'Decision needed' },
];
const SETTINGS = 'aiws:notify', LEDGER = 'aiws:notified', KEEP = 24 * 3600_000;
const place = (category, id) => category + ':' + id;

/**
 * Turns successive reads of the activity into events { kind, category, id, title, since }.
 * - The first read of a tab is only the starting point: what was so when the page loaded is no news. A tab
 *   that first answered with nothing gets a second such read (a slow runner answers with an empty list).
 * - Finished means gone in two reads in a row, for the same reason.
 * - look() tells what the person sees in the open conversation. What they saw happen is marked `seen`.
 */
export function createWatcher({ loadedAt = Date.now() } = {}) {
  const tabs = new Map();      // category -> { settling, chats: Map(id -> { state, since, title, missing }) }
  const seen = new Map();      // place -> working | waiting | idle, as last seen on the screen
  const event = (kind, category, id, c, was) => ({ kind, category, id, title: c.title, since: c.since,
    seen: seen.get(place(category, id)) === was });

  function read(activity) {
    const events = [];
    let missing = false;
    for (const [category, list] of Object.entries(activity)) {
      const first = !tabs.has(category);
      if (first) tabs.set(category, { settling: false, chats: new Map() });
      const tab = tabs.get(category), { chats } = tab;
      const now = new Map(list.map((a) => [a.id, a]));
      for (const [id, a] of now) {
        const old = chats.get(id);
        const next = { state: a.state, since: a.since ?? null, title: a.title || '' };
        const another = !!old && old.since !== next.since;       // that answer ended and the next one began between two reads
        const known = first || (!old && tab.settling && next.since !== null && next.since < loadedAt);
        chats.set(id, next);
        if (another) events.push(event('finished', category, id, old, 'idle'));
        if (!known && next.state === 'waiting' && (another || old?.state !== 'waiting')) events.push(event('decision', category, id, next, 'waiting'));
        if (!old || another || old.state !== next.state) seen.delete(place(category, id));
      }
      for (const [id, c] of chats) {
        if (now.has(id)) continue;
        if (!c.missing) { c.missing = missing = true; continue; }
        chats.delete(id);
        events.push(event('finished', category, id, c, 'idle'));
        seen.delete(place(category, id));
      }
      tab.settling = first && !list.length;
    }
    for (const category of tabs.keys()) if (!(category in activity)) tabs.delete(category);
    return { events, missing };
  }

  /** state: working | waiting | idle. Gives the event the person has just seen for themselves, or null. */
  function look(category, id, state) {
    const at = place(category, id);
    if (seen.get(at) === state) return null;
    seen.set(at, state);
    const c = tabs.get(category)?.chats.get(id);
    return c && state !== 'working' ? { kind: state === 'idle' ? 'finished' : 'decision', category, id, title: c.title, since: c.since } : null;
  }
  return { read, look };
}

/** What the open conversation shows right now. */
export function shownState(current) {
  if (current.approvals.some((a) => a.state === 'pending')) return 'waiting';
  return current.conversation.busy || current.messages.some((m) => m.status === 'running' || m.status === 'queued') ? 'working' : 'idle';
}

/** The words of a notification: the tab and the conversation's title, never a message or a command. */
export function wording(event, tabTitle) {
  return { title: KINDS.find((k) => k.id === event.kind).title, body: [tabTitle, event.title || 'New conversation'].filter(Boolean).join(' · ') };
}

/**
 * env: storage, locks, Notification, secure, userAgent, now, setTimeout; from the page: viewing() -> { category, id, current } or null
 * (the conversation on a visible page), tabTitle(category), open(category, id), refresh() (reads the activity once more).
 */
export function createNotices(env) {
  const { storage = null, locks = null, now = () => Date.now() } = env;
  const watcher = createWatcher({ loadedAt: now() });
  let memory = {}, unable = false, asking = null;

  function stored(key) { try { return JSON.parse(storage.getItem(key)) || {}; } catch { return {}; } }
  function store(key, value) { try { storage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } }

  // ---- The settings, on this device ----
  const permission = () => env.Notification?.permission;
  /** ok | insecure | unsupported | denied | ask */
  function status() {
    if (env.secure === false) return 'insecure';
    // Chrome and its relatives on Android have the constructor but refuse to use it from a page.
    if (unable || !env.Notification || (/Android/.test(env.userAgent || '') && !/Firefox/.test(env.userAgent))) return 'unsupported';
    return permission() === 'granted' ? 'ok' : permission() === 'denied' ? 'denied' : 'ask';
  }
  const wants = (kind) => ({ ...stored(SETTINGS), ...memory })[kind] === true;
  const isOn = (kind) => status() === 'ok' && wants(kind);
  function save(kind, on) { if (store(SETTINGS, { ...stored(SETTINGS), [kind]: on })) memory = {}; else memory = { ...memory, [kind]: on }; }
  /** Called by the click itself: only this ever asks the browser. Resolves to a sentence, '' when all is well. */
  async function turn(kind, on) {
    if (!on) { save(kind, false); return ''; }
    if (status() === 'ask' || status() === 'denied') {
      if (!asking) asking = Promise.resolve(env.Notification.requestPermission()).catch(() => null).finally(() => { asking = null; });
      await asking;
      if (status() === 'ask') return 'The browser has not allowed notifications. Turn this on again and choose Allow.';
    }
    if (status() === 'ok') save(kind, true);
    return problem();
  }
  /** Why notifications cannot be shown here, in a short sentence; ''. */
  function problem() {
    return { insecure: 'Notifications need a secure address (HTTPS). This page is open over plain HTTP.',
      unsupported: 'This browser cannot show notifications from a page.',
      denied: 'Your browser blocks notifications from this site. Allow them in its site settings, then turn this on.' }[status()] || '';
  }

  // ---- The ledger: what one of the open pages has told, or somebody has seen ----
  // An answer has one key for good. Decisions of one answer share a key, which is given back as soon as a
  // read that began after it shows the conversation working again.
  const keyOf = (e) => e.kind === 'finished' && e.since !== null ? [e.kind, place(e.category, e.id), e.since].join('|') : [e.kind, place(e.category, e.id)].join('|');
  const ledger = () => Object.fromEntries(Object.entries(stored(LEDGER)).filter(([, t]) => t > now() - KEEP));
  /** True for the first page that claims an event. An answer without a start time is only claimed for two minutes. */
  function claim(e) {
    const all = ledger(), key = keyOf(e);
    if (all[key] && (e.kind === 'decision' || e.since !== null || all[key] > now() - 120_000)) return false;
    store(LEDGER, { ...all, [key]: now() });
    return true;
  }
  function release(activity, startedAt) {
    const all = ledger();
    let changed = false;
    for (const [category, list] of Object.entries(activity)) for (const a of list) {
      const key = keyOf({ kind: 'decision', category, id: a.id });
      if (a.state === 'working' && all[key] < startedAt) { delete all[key]; changed = true; }
    }
    if (changed) store(LEDGER, all);
  }

  // ---- Who is looking at what ----
  const viewLock = (category, id) => 'aiws-view:' + place(category, id);
  let held = null, letGo = null, turnOf = null;
  function look() {
    const v = env.viewing();
    const at = v && place(v.category, v.id);
    if (at !== held) {
      letGo?.();
      letGo = null;
      held = at;
      const mine = turnOf = {};                              // the page may have moved on before the lock is granted
      if (at && locks) locks.request(viewLock(v.category, v.id), { mode: 'shared' }, () => (turnOf === mine ? new Promise((r) => { letGo = r; }) : null)).catch(() => {});
    }
    if (!v) return;
    const e = watcher.look(v.category, v.id, shownState(v.current));
    if (e && isOn(e.kind)) claim(e);                         // so no other page tells it
  }
  const inView = (e) => { const v = env.viewing(); return !!v && v.category === e.category && v.id === e.id; };
  async function viewedElsewhere(e) {
    if (!locks) return false;
    return locks.request(viewLock(e.category, e.id), { ifAvailable: true }, (lock) => !lock).catch(() => false);
  }

  function show(e) {
    const { title, body } = wording(e, env.tabTitle(e.category));
    try {
      const n = new env.Notification(title, { body, tag: ['aiws', e.kind, e.category, e.id].join(':'), renotify: true });
      n.onclick = () => { n.close(); env.open(e.category, e.id); };
    } catch { unable = true; }
  }

  async function tell(e) {
    if (!isOn(e.kind)) return;
    if (e.seen || inView(e) || await viewedElsewhere(e)) { claim(e); return; }
    if (locks) await locks.request('aiws-notify', () => { if (claim(e)) show(e); }).catch(() => {});
    else if (claim(e)) show(e);
  }

  let confirming = false;
  /** One read of the activity, and when it was asked for. */
  function read(activity, startedAt = now()) {
    release(activity, startedAt);
    const { events, missing } = watcher.read(activity);
    if (missing && !confirming && KINDS.some((k) => isOn(k.id))) {     // one more look, instead of waiting for the next round
      confirming = true;
      env.setTimeout(() => { confirming = false; env.refresh(); }, 3000);
    }
    return Promise.all(events.map(tell));
  }
  return { status, problem, isOn, turn, look, read };
}
