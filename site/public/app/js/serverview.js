// The Server page in the settings dialog: how the server is doing, in the server's own words, with "Back up
// now" and the installs. Also the row that opens it (Account) and the dot on the account button.
// The page is built once and then changed in place: a refresh never moves the focus or the scroll.

export default function serverView(ctx) {
  const { h, icon, $ } = ctx.dom;
  const { client, serverStatus: say } = ctx;
  const { btn, note } = ctx.settings;
  const EVERY = 10_000, FOLLOW = 60_000;   // while something runs, and for a while after something was started
  const state = () => client.state.server;
  const set = (el, text) => { if (el.textContent !== (text || '')) el.textContent = text || ''; };
  const summary = () => {
    const s = state();
    return !s ? 'Checking…' : s.status ? say.HEADLINES[s.status.level] : 'Its state is not available';
  };

  // ---- The dot, and the row in Account -------------------------------------------------------------------
  const account = $('#account');
  function mark() {
    const level = state()?.status?.level;
    const now = level === 'attention' || level === 'problem' ? level : '';
    if ((account.dataset.server || '') === now) return;
    if (now) account.dataset.server = now; else delete account.dataset.server;
    if (now) account.setAttribute('aria-label', 'Account. Server: ' + say.HEADLINES[now].toLowerCase());
    else account.removeAttribute('aria-label');
  }
  client.subscribe(mark);

  function slot(back) {
    const line = note(summary());
    const open = btn('Details', () => page(back));
    open.setAttribute('aria-label', 'Server details');
    client.serverStatus().then(() => { if (line.isConnected) set(line, summary()); });
    return h('div', { class: 'accountRow' }, h('div', {}, h('strong', { text: 'Server' }), line), open);
  }

  // ---- The page ------------------------------------------------------------------------------------------
  function page(back) {
    const headline = h('p', { class: 'serverHead', role: 'status' });
    const problem = h('p', { class: 'bad' });
    const retry = btn('Try again', () => look());
    const failure = h('div', { hidden: true }, problem, h('div', { class: 'settingsActions' }, retry));
    const notes = h('ul', { class: 'serverNotes', 'aria-label': 'What needs you' });
    const section = (title, ...children) => h('section', { 'aria-label': title }, h('h3', { text: title }), children);
    const lines = () => { const text = note(''), more = note(''); more.className = 'muted'; return { text, more, paint(l) { set(text, l.text); set(more, l.more); more.hidden = !l.more; } }; };

    const backup = lines(), offsite = lines();
    const backupSaid = h('p', { class: 'serverSaid', role: 'status' }), toolSaid = h('p', { class: 'serverSaid', role: 'status', text: started ? startedWords() : '' });
    const backupNow = btn('Back up now', startBackup);
    const tabs = h('ul', { class: 'serverRows' }), tools = h('ul', { class: 'serverRows' }), services = h('ul', { class: 'serverRows' });
    const facts = h('dl', { class: 'serverFacts' });
    const body = h('div', { hidden: true }, notes,
      section('Tabs', tabs),
      section('Backups', backup.text, backup.more, h('div', { class: 'settingsActions' }, backupNow), backupSaid),
      section('Copy on another machine', offsite.text, offsite.more),
      section('Tools', tools, toolSaid),
      section('Machine', facts, h('details', {}, h('summary', { text: 'Services' }), services)));
    const root = h('div', { class: 'serverPage' }, headline, failure, body);

    /** One row per item, kept by its key: { row, paint(item) } from make(). */
    function rows(list, make) {
      const kept = new Map();
      return (items, key, ...more) => {
        for (const [k, r] of kept) if (!items.some((i) => key(i) === k)) { r.row.remove(); kept.delete(k); }
        items.forEach((item, i) => {
          const k = key(item);
          if (!kept.has(k)) kept.set(k, make(k));
          const { row, paint } = kept.get(k);
          paint(item, ...more);
          if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
        });
      };
    }
    const named = () => {
      const name = h('strong'), value = h('span', { class: 'serverState' }), more = h('p');
      return { name, value, more, paint(title, stateName, word, text) {
        set(name, title); set(value, word); set(more, text); more.hidden = !text;
        if (value.dataset.state !== stateName) value.dataset.state = stateName;
      } };
    };
    const paintNotes = rows(notes, () => {
      const text = h('span'), row = h('li', {}, icon('alert', 16), text);
      return { row, paint(n) { set(text, n.text); if (row.dataset.level !== n.level) row.dataset.level = n.level; } };
    });
    const paintTabs = rows(tabs, () => {
      const n = named();
      return { row: h('li', {}, h('div', {}, n.name, n.value), n.more), paint(t, at) {
        n.paint(client.state.categories.find((c) => c.id === t.id)?.title || t.id, t.state === 'running' && !t.current ? 'old' : t.state, say.TAB_STATES[t.state], say.tabLine(t, at));
      } };
    });
    const paintServices = rows(services, () => {
      const n = named();
      return { row: h('li', {}, h('div', {}, n.name, n.value)), paint(s) { n.paint(s.title, s.state, say.SERVICE_STATES[s.state], ''); } };
    });
    const paintTools = rows(tools, (id) => {
      const n = named();
      const install = btn('', () => { if (install.getAttribute('aria-disabled') !== 'true') startTool(id, n.name.textContent); });
      return { row: h('li', {}, h('div', {}, n.name, n.value), n.more, install), paint(t) {
        n.paint(t.title, t.state, say.TOOL_STATES[t.state], say.toolLine(t));
        // A button that has the focus stays, greyed, until the person leaves it.
        const has = document.activeElement === install;
        install.hidden = !t.installable && !has;
        install.setAttribute('aria-disabled', String(!t.installable));
        if (t.installable) { set(install, say.toolAction(t)); install.setAttribute('aria-label', say.toolAction(t) + ' ' + t.title); }
      } };
    });
    const paintFacts = rows(facts, () => {
      const name = h('dt'), value = h('dd');
      return { row: h('div', {}, name, value), paint([a, b]) { set(name, a); set(value, b); } };
    });

    function paint() {
      const s = state(), d = s?.status;
      const level = d ? d.level : s ? 'none' : 'checking';
      if (headline.dataset.level !== level) headline.dataset.level = level;
      set(headline, summary());
      if (!s?.error && document.activeElement === retry) $('#settingsTitle').focus({ preventScroll: true });   // its button goes away
      failure.hidden = !s?.error;
      set(problem, s?.error && (d ? 'This may be out of date. ' : '') + s.error.message);
      body.hidden = !d;
      if (!d) return;
      notes.hidden = !d.notes.length;
      paintNotes(d.notes, (n) => n.code);
      paintTabs(d.tabs, (t) => t.id, d.at);
      paintTools(d.tools, (t) => t.id);
      paintServices(d.services, (x) => x.id);
      paintFacts(say.machineFacts(d), ([name]) => name);
      backup.paint(say.backupLines(d.backup));
      offsite.paint(say.offsiteLines(d.offsite));
      const running = !!d.backup?.running;
      backupNow.setAttribute('aria-disabled', String(running));
      if (running) { backupSeen = true; set(backupSaid, ''); }
      else if (backupSeen) { backupSeen = false; set(backupSaid, d.backup.last?.ok ? 'The backup is done.' : ''); }
      const tool = started && d.tools.find((t) => t.id === started.id);
      if (tool?.state === 'working') started.seen = true;
      else if (tool && (started.seen || tool.state === 'ok' || Date.now() > followUntil)) { started = null; set(toolSaid, tool.state === 'ok' ? tool.title + ': done.' : ''); }
    }

    let timer = null, looking = false, backupSeen = false;
    async function look() {
      if (looking) return;
      looking = true;
      clearTimeout(timer);
      if (retry.isConnected) retry.setAttribute('aria-disabled', 'true');
      await client.serverStatus();
      looking = false;
      retry.setAttribute('aria-disabled', 'false');
      if (!root.isConnected) return;
      paint();
      if (say.working(state().status) || Date.now() < followUntil) timer = setTimeout(() => { if (root.isConnected) look(); }, EVERY);
    }
    async function startBackup() {
      if (backupNow.getAttribute('aria-disabled') === 'true') return;
      backupNow.setAttribute('aria-disabled', 'true');
      backupSaid.classList.remove('bad');
      set(backupSaid, 'Starting the backup…');
      try {
        await client.serverBackup();
        followUntil = Date.now() + FOLLOW;
        await look();
      } catch (e) {
        backupNow.setAttribute('aria-disabled', 'false');
        backupSaid.classList.add('bad');
        set(backupSaid, e.message);
      }
    }
    async function startTool(id, title) {
      toolSaid.classList.remove('bad');
      set(toolSaid, 'Starting…');
      try {
        await client.serverTool(id);
        begun(id, title);
        set(toolSaid, startedWords());
        await look();
      } catch (e) {
        if (e.code === 'reauth_required' && root.isConnected) return confirm(back, id, title);
        toolSaid.classList.add('bad');
        set(toolSaid, e.message);
      }
    }

    ctx.settings.page('Server', root, back);
    paint();
    look();
  }
  let followUntil = 0, started = null;     // started: the install begun here, until it has ended
  function begun(id, title) { started = { id, title, seen: false }; followUntil = Date.now() + FOLLOW; }
  const startedWords = () => started.title + ': started. This can take some minutes; you can close this page.';

  /** An install changes the server: with password sign-in it asks for the password again. */
  function confirm(back, id, title) {
    const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
    const again = () => page(back);
    ctx.settings.page('Confirm your password', [
      note('Enter your password again to install on the server. Five incorrect attempts will sign you out.'),
      ctx.settings.form(ctx.settings.field('Password', pass), 'Continue', () => ctx.settings.run(async () => {
        await client.reauth({ password: pass.value });
        await client.serverTool(id);
        return true;
      }, () => { begun(id, title); page(back); }, 'Checking password…', { retryField: pass })),
    ], again);
  }

  return { slot, page };
}
