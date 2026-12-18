// MCP servers of a category, as in the design: list, details with tools, check, log in (OAuth, once
// for all three AIs), on/off, remove, and adding from the public registry, pasted JSON or by hand.
// Names, descriptions and tool names from a server or the registry are only ever text.

export default function mcpView(ctx) {
  const { h, icon, $, all, button } = ctx.dom;
  const { client, mcp } = ctx;
  const { dialog, promptBox } = ctx.ui;
  let page = null;              // what the dialog shows, so the list can be redrawn when it changes

  const servers = () => mcp.state.servers;
  const find = (name) => servers().find((s) => s.name === name);
  const active = () => servers().filter((s) => s.enabled && s.state === 'ready');
  const STATE = { unchecked: 'Not checked', ready: 'Ready', needs_login: 'Needs login', failed: 'Failed' };
  const TYPE = { builtin: 'Built in', url: 'Address', command: 'Command' };
  const statusText = (s) => h('span', { class: 'state ' + (s.state === 'ready' ? 'ready' : s.state === 'failed' ? 'bad' : s.state === 'needs_login' ? 'accent' : ''), text: STATE[s.state] || s.state });
  const mcpSwitch = (s, id) => h('button', { class: 'toggle', role: 'switch', 'aria-label': s.title || s.name, 'aria-checked': String(!!s.enabled), 'data-do': id }, h('i'));

  function mcpPage(title, body, act, back) {
    dialog(title, body, (action, el) => (action === 'back' ? back() : act(action, el)));
    promptBox.className = 'mcpPage';
    if (back) $('#promptTitle').before(button('back', 'MCP servers', 'back', 'serverBack'));
    const firstField = promptBox.querySelector('input,textarea');
    (firstField || promptBox.querySelector('button:not(.dismiss,.serverBack,.toggle)'))?.focus({ preventScroll: true });
  }
  promptBox.addEventListener('close', () => {
    if (!promptBox.open && promptBox.classList.contains('mcpPage')) { page = null; mcp.stopWaiting(); }
  });

  // ---- The list --------------------------------------------------------------------------------
  function list(focus) {
    page = { name: 'list' };
    const items = servers();
    const tools = active().reduce((n, s) => n + s.tools.length, 0);
    mcpPage('MCP servers', [
      h('div', { class: 'scope row' }, h('b', { text: ctx.categoryName() }), 'All conversations'),
      h('div', { class: 'row mcpHead' }, h('span', { class: 'muted', role: 'status', text: `${active().length} active · ${tools} tools` }), button('add', 'Add server', 'add', 'primary')),
      items.length ? items.map((s, i) => h('div', { class: 'connector' },
        h('button', { class: 'connection', 'data-do': 'view-' + i }, h('strong', { text: s.title || s.name }), s.kind === 'builtin' ? h('small', { text: 'Built in' }) : null,
          h('span', {}, statusText(s), s.state === 'ready' ? ' · ' + s.tools.length + ' tools' : s.enabled ? ' · On, not in use' : ''), icon('right', 16)),
        button('check-' + i, s.state === 'needs_login' ? 'Log in' : 'Check', '', 'secondary'),
        mcpSwitch(s, 'toggle-' + i),
        s.state === 'failed' && s.detail ? h('small', { class: 'bad', text: s.detail }) : null))
        : mcp.state.loading ? h('p', { class: 'loading', role: 'status', text: 'Loading servers…' }) : h('p', { text: 'No servers yet. Add one to share tools across this tab.' }),
      h('p', { class: 'caption', text: 'Claude, ChatGPT and Gemini can use any server that’s on and ready. Select a server to see its tools.' }),
    ], async (action, el) => {
      if (action === 'add') return addMcp();
      const [op, n] = action.split('-');
      const s = items[n];
      if (!s) return;
      if (op === 'view') return detail(s);
      if (op === 'check') return s.state === 'needs_login' ? login(s) : check(s, el);
      el.disabled = true;
      await mcp.setEnabled(s.name, !s.enabled);
      if (page && page.name === 'list') list(action);
    });
    if (focus) promptBox.querySelector(`[data-do="${focus}"]`)?.focus();
  }

  async function check(s, el) {
    el.disabled = true;
    el.textContent = 'Checking…';
    const wasDetail = page && page.name === 'detail';
    await mcp.check(s.name);
    if (!promptBox.open || !promptBox.classList.contains('mcpPage')) return;
    const now = find(s.name);
    if (!now) return list();
    if (wasDetail && page && page.name === 'detail') detail(now);
    else if (page && page.name === 'list') list(document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.do : undefined);
  }

  // ---- One server --------------------------------------------------------------------------------
  function detail(s) {
    s = find(s.name) || s;
    page = { name: 'detail', server: s.name };
    const ready = s.state === 'ready', needsLogin = s.state === 'needs_login';
    const saved = s.envNames.length + s.headerNames.length;
    const meta = [TYPE[s.kind] || s.kind, s.enabled ? (ready ? 'On' : 'On · Not used until ready') : 'Off'].join(' · ');
    mcpPage(s.title || s.name, [
      h('div', { class: 'scope row' }, h('b', { text: ctx.categoryName() }), meta, mcpSwitch(s, 'toggle')),
      h('div', { class: 'row mcpHead' }, h('strong', { role: 'status' }, statusText(s)), button('check', ready ? 'Check again' : 'Check', 'restore', 'secondary')),
      s.state === 'failed' && s.detail ? h('div', { class: 'bad', text: s.detail }) : null,
      needsLogin ? [h('p', { text: `Log in once for Claude, ChatGPT and Gemini. A ${s.name} page will open and return you here.` }), button('login', 'Log in', 'arrow', 'primary')] : null,
      ready ? [h('h3', { text: `Tools (${s.tools.length})` }), h('div', { class: 'toolNames' }, s.tools.map((t) => h('code', { text: t.name, title: t.description || null })))] : null,
      saved ? h('p', { class: 'caption', text: `${saved} saved value${saved === 1 ? '' : 's'} · Hidden after saving` }) : null,
      h('div', { class: 'fileActions' }, button('remove', 'Remove', 'trash', 'plain bad'), button('back', 'Done', '', 'secondary')),
    ], async (op, el) => {
      if (op === 'toggle') {
        await mcp.setEnabled(s.name, !s.enabled);
        if (page && page.name === 'detail') { detail(s); promptBox.querySelector('.toggle')?.focus(); }
        return;
      }
      if (op === 'check') return check(s, el);
      if (op === 'login') return login(s);
      mcpPage('Remove ' + s.name + '?', [h('p', { text: `This removes the server from every conversation in ${ctx.categoryName()}.` + (s.kind === 'builtin' ? ` You can add ${s.name} again from the registry.` : '') }),
        h('div', { class: 'fileActions' }, button('keep', 'Cancel', '', 'plain'), button('remove', 'Remove', '', 'secondary bad'))], async (action) => {
        if (action === 'keep') return detail(s);
        if (await mcp.remove(s.name)) list();
        else ctx.ui.problem(mcp.state.error ? mcp.state.error.message : 'The server was not removed.');
      });
      page = { name: 'remove' };
    }, () => list('view-' + servers().findIndex((x) => x.name === s.name)));
  }

  /** OAuth in a popup; the runner keeps the sign-in for all three AIs. */
  async function login(s) {
    page = { name: 'login', server: s.name };
    mcpPage('Waiting for ' + s.name, [h('p', { text: 'Complete the login in the new window.' }), button('stop', 'Cancel', '', 'secondary')], () => { mcp.stopWaiting(); detail(s); });
    const ok = await mcp.login(s.name);
    if (page && page.name === 'login') page.started = true;
    if (!ok) { detail(s); ctx.ui.problem(mcp.state.error ? mcp.state.error.message : 'The login could not start.'); }
  }

  // ---- Adding ------------------------------------------------------------------------------------
  function addMcp(tab = 0, term = '') {
    page = { name: 'add', tab };
    const methods = ['Registry', 'Paste JSON', 'Manual'];
    const manual = [h('label', {}, 'Server name', h('input', { id: 'mcpName', required: true, maxlength: '64', placeholder: 'Build tools' })),
      h('label', {}, 'Connect with', h('select', { id: 'transport' }, h('option', { text: 'Command' }), h('option', { text: 'Address' }))),
      h('label', {}, h('span', { id: 'targetLabel', text: 'Command and arguments' }), h('input', { id: 'target', required: true, spellcheck: 'false', placeholder: 'npx -y example-mcp' })),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', id: 'auth' }), ' Requires login'),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', id: 'needsKey' }), ' Requires an API key')];
    const json = [h('label', { for: 'jsonConfig', text: 'Server configuration' }),
      h('textarea', { id: 'jsonConfig', required: true, spellcheck: 'false', placeholder: '{"mcpServers": {"docs": {"url": "https://example.test/mcp"}}}' }),
      h('p', { class: 'caption', text: 'Import one or more servers. Leave environment or header values empty to enter them separately.' })];
    const searchBox = [h('label', { class: 'search' }, icon('search', 17), h('input', { type: 'search', value: term, placeholder: 'Search public registry', 'aria-label': 'Search the public MCP registry' })),
      h('div', { id: 'catalog' })];
    mcpPage('Add to ' + ctx.categoryName(), [
      h('div', { class: 'methods' }, methods.map((t, i) => h('button', { 'data-do': 'tab' + i, 'aria-pressed': String(tab === i), text: t }))),
      tab ? h('form', { autocomplete: 'off' }, tab === 1 ? json : manual,
        h('div', { class: 'fileActions' }, h('button', { type: 'submit', class: 'primary' }, 'Continue', icon('right', 15)))) : searchBox,
    ], (op) => {
      if (op.startsWith('tab')) return addMcp(+op.slice(-1));
      if (!tab) {
        const entry = mcp.state.registry.results[+op];
        const q = promptBox.querySelector('#catalog').previousElementSibling.querySelector('input').value;
        if (entry) setupMcp([fromRegistry(entry)], () => addMcp(0, q));
        return;
      }
      try {
        const batch = tab === 1 ? parseConfig($('#jsonConfig').value) : [manualEntry()];
        if (batch.some((s, i) => [...servers(), ...batch.slice(0, i)].some((o) => o.name.toLowerCase() === s.name.toLowerCase()))) throw Error('A server with this name already exists. Use a unique name for each server.');
        setupMcp(batch, () => addMcp(tab));
      } catch (error) { ctx.ui.problem(error.message); }
    }, () => list());
    if (tab === 2) $('#transport').onchange = () => {
      const url = $('#transport').value === 'Address';
      $('#targetLabel').textContent = url ? 'Server address' : 'Command and arguments';
      $('#target').placeholder = url ? 'https://example.test/mcp' : 'npx -y example-mcp';
    };
    if (tab) return;
    const q = promptBox.querySelector('#catalog').previousElementSibling.querySelector('input');
    // Before the owner types, the registry's own list; then their search.
    const browse = async () => {
      const initial = { q: '', results: [], loading: true };
      mcp.state.registry = initial;
      drawCatalog();
      await mcp.browseRegistry();
      if (mcp.state.registry === initial) { initial.loading = false; drawCatalog(); }
    };
    q.oninput = () => { if (q.value.trim()) mcp.searchRegistry(q.value.trim()); else browse(); };
    if (term) mcp.searchRegistry(term); else browse();
    drawCatalog();
  }

  function drawCatalog() {
    const box = promptBox.querySelector('#catalog');
    if (!box) return;
    const r = mcp.state.registry;
    const rows = r.results.map((e, i) => {
      const exists = servers().some((o) => o.name.toLowerCase() === String(e.server && e.server.name || e.name).toLowerCase());
      const kind = e.needs && e.needs.length ? 'API key' : e.server && e.server.url ? 'Address' : 'Command';
      return h('button', { 'data-do': String(i), disabled: exists }, h('span', {}, h('strong', { text: e.title || e.name }),
        h('small', { text: [e.title && e.name !== e.title ? e.name : '', kind].filter(Boolean).join(' · ') }), h('span', { text: e.description || '' })),
        exists ? 'Added' : icon('add', 18));
    });
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.do : null;
    const message = r.loading ? 'Searching the registry…' : !r.q ? 'Search by server name to find tools.' :
      mcp.state.error?.message || 'No results. Try a different name, paste JSON or enter the server manually.';
    box.replaceChildren(...(rows.length && !r.loading ? rows : [h('p', { role: 'status', class: r.loading ? 'loading' : 'caption', text: message })]));
    if (focused) box.querySelector(`[data-do="${focused}"]`)?.focus();
  }

  // A batch item: { name, description, kind, login, fields: [{name, label}], supplied: [names], add(values, despite) }
  function fromRegistry(e) {
    const needs = mcp.needs(e);
    return { name: e.server && e.server.name || e.name, description: e.description, kind: e.server && e.server.url ? 'Address' : 'Command', login: false,
      fields: needs.map((n) => ({ name: n.name, label: n.label })), supplied: [],
      add: (values, despite) => mcp.addFromRegistry(e, values, { despiteHint: despite }) };
  }

  function parseConfig(text) {
    let config;
    try { config = JSON.parse(text); } catch { throw Error('Invalid JSON. Check the quotes, braces and commas.'); }
    const entries = config && config.mcpServers;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length) throw Error('Include a non-empty “mcpServers” object.');
    return Object.entries(entries).map(([name, s]) => {
      name = name.trim();
      if (!name || !s || typeof s !== 'object') throw Error('Each server needs a name and a configuration object.');
      const url = s.url ?? s.serverUrl, raw = url ?? s.command;
      if (typeof raw !== 'string' || !raw.trim() || (url != null && s.command != null)) throw Error('Provide either a command or a URL for each server.');
      if (s.args != null && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string'))) throw Error('Command arguments must be a list of strings.');
      if (url != null && !/^https?:\/\/\S+$/i.test(raw.trim())) throw Error('Enter a complete HTTP or HTTPS address.');
      const fields = [], supplied = [];
      for (const [where, dict] of [['headers', s.headers], ['env', s.env]]) {
        if (dict == null) continue;
        if (typeof dict !== 'object' || Array.isArray(dict)) throw Error('Use an object for headers and environment variables.');
        for (const [key, value] of Object.entries(dict)) {
          if (!key.trim() || typeof value !== 'string') throw Error('Each environment variable or header needs a name and a text value.');
          if (value.trim() && !/\$\{|^<.*>$/.test(value)) supplied.push(key); else fields.push({ name: key, label: key, where });
        }
      }
      return { name, description: '', kind: url != null ? 'Address' : 'Command', login: !!(s.login || s.oauth || s.auth), fields, supplied,
        add: async (values, despite) => {
          const copy = JSON.parse(JSON.stringify(s));
          for (const f of fields) copy[f.where] = { ...(copy[f.where] || {}), [f.name]: values[f.name] };
          return mcp.importText(JSON.stringify({ mcpServers: { [name]: copy } }), { despiteHint: despite });
        } };
    });
  }

  function manualEntry() {
    const name = $('#mcpName').value.trim();
    const url = $('#transport').value === 'Address';
    const target = $('#target').value.trim();
    if (!name || !target) throw Error('Each server needs a name of 1–70 characters and a configuration object.');
    if (url) { try { new URL(target); } catch { throw Error('Check the server address.'); } }
    const words = target.match(/"[^"]*"|'[^']*'|\S+/g) || [];
    const parts = words.map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
    const key = $('#needsKey').checked;
    return { name, description: '', kind: url ? 'Address' : 'Command', login: $('#auth').checked, fields: key ? [{ name: 'API_KEY', label: 'API_KEY' }] : [], supplied: [],
      add: (values, despite) => mcp.add({ name, ...(url ? { url: target } : { command: parts[0], args: parts.slice(1) }), ...(key ? { env: { API_KEY: values.API_KEY } } : {}) }, { despiteHint: despite }) };
  }

  function setupMcp(batch, back) {
    page = { name: 'setup' };
    let despite = false;
    const any = batch.some((s) => s.fields.length);
    mcpPage('Add to ' + ctx.categoryName() + '?', h('form', { autocomplete: 'off' },
      batch.map((s, k) => h('div', { class: 'setupEntry' }, h('strong', { text: s.name }),
        h('p', { class: 'caption', text: (s.description || s.kind) + (s.login ? ' · Login required' : '') }),
        s.supplied.map((name) => h('p', { class: 'muted', text: name + ' · Supplied' })),
        s.fields.map((f) => h('label', {}, f.label, h('input', { type: 'password', autocomplete: 'new-password', required: true, 'data-entry': String(k), 'data-name': f.name }))))),
      any ? h('p', { class: 'caption', text: 'Values are hidden after saving.' }) : null,
      h('div', { class: 'fileActions' }, button('edit', 'Back', '', 'plain'), h('button', { type: 'submit', class: 'primary', text: 'Add ' + (batch.length > 1 ? batch.length + ' servers' : 'server') }))), async (op) => {
      if (op === 'edit') return back();
      const inputs = all('.setupEntry input', promptBox);
      if (inputs.some((el) => !el.value.trim())) { ctx.ui.problem('Enter each required value.'); return; }
      const submit = promptBox.querySelector('[type=submit]');
      submit.disabled = true;
      const added = [];
      try {
        for (const [k, s] of batch.entries()) {
          const values = Object.fromEntries(inputs.filter((el) => el.dataset.entry === String(k)).map((el) => [el.dataset.name, el.value]));
          let ok;
          try { ok = await s.add(values, despite); } catch (e) { ctx.ui.problem(e.message); return; }
          if (!ok) {
            if (mcp.state.hint) { despite = true; ctx.ui.problem(mcp.state.hint + ' Add again to keep it as it is.'); }
            else ctx.ui.problem(mcp.state.error ? mcp.state.error.message : 'The server was not added.');
            return;
          }
          added.push(s.name);
        }
      } finally { if (submit.isConnected) submit.disabled = false; }
      for (const el of inputs) el.value = '';
      const first = find(added[0]);
      if (added.length === 1 && first) { if (batch[0].login) await mcp.check(first.name); detail(find(added[0]) || first); }
      else list('view-' + (servers().length - added.length));
    }, () => list());
  }

  // Redraws while a page is open and the data under it changes (checks, the registry, a finished login).
  function onChange() {
    if (!promptBox.open || !page) return;
    if (page.name === 'list' && promptBox.querySelector('.loading') && !mcp.state.loading) list();
    if (page.name === 'add' && page.tab === 0) drawCatalog();
    if (page.name === 'login' && page.started && mcp.state.waitingFor !== page.server) { const s = find(page.server); if (s) detail(s); }
  }
  mcp.subscribe(onChange);

  return { list };
}
