// Category servers, per-conversation access, manual SSH setup and remote work.

export default function servers(ctx) {
  const { h, icon, fill, $, button } = ctx.dom;
  const { client } = ctx;
  const { dialog, promptBox, toast } = ctx.ui;
  const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };

  const list = () => client.state.servers;
  const conv = () => ctx.current();
  const connected = () => { const c = conv(); return c ? (c.servers || []).map((n) => list().find((s) => s.name === n)).filter(Boolean) : []; };
  const isLive = (s) => connected().includes(s);
  const address = (s) => ctx.address(s);
  const via = (s) => ctx.via(s);
  /** The jump servers a server is reached through, nearest first: each is an account the AI gets too. */
  const chain = (s) => { const out = []; let j = s; while (j && j.jump && out.length < 8) { j = list().find((x) => x.name === j.jump); if (!j || out.includes(j)) break; out.push(j); } return out; };
  /** Every account a set of servers gives the AI: the servers and all their jump servers. */
  const accounts = (names) => { const out = []; for (const n of names) { const sv = list().find((x) => x.name === n); for (const x of sv ? [sv, ...chain(sv)] : [{ name: n }]) if (!out.some((o) => o.name === x.name)) out.push(x); } return out; };
  const viaAccounts = (s) => chain(s).map((j) => ' via ' + j.name + ' (' + address(j) + ')').join('');
  const endpoint = (s) => h('div', { class: 'endpoint' }, icon('server', 19), h('strong', { text: s.name }), s.host ? h('code', { text: address(s) + via(s) }) : null);
  const serverBack = () => button('list', 'Servers', 'back', 'serverBack');
  const actions = (...content) => h('div', { class: 'fileActions' }, content);
  const agentName = () => { const first = ctx.models.parts()[0]; return first.name || NAMES[first.provider]; };

  function serverDialog(title, body, act) {
    dialog(title, body, act);
    promptBox.className = 'servers';
    const back = promptBox.querySelector('.serverBack');
    if (back) $('#promptTitle').before(back);
    if (!promptBox.querySelector('input,select,.accounts')) promptBox.querySelector('button:not(.dismiss)')?.focus({ preventScroll: true });
  }

  // ---- In the conversation: the header button and the routes above the composer ------------------
  // Every account the AI can sign in to is counted and shown, the jump servers included:
  // "lobby · via edge". The runner names them in Conversation.via; without it they come from the servers.
  function drawRoutes() {
    const items = connected();
    const c = conv();
    const jumps = c && Array.isArray(c.via) ? c.via.filter((n) => !items.some((s) => s.name === n))
      : [...new Set(items.flatMap((s) => chain(s).map((j) => j.name)))].filter((n) => !items.some((s) => s.name === n));
    const total = items.length + jumps.length;
    const viaOf = (s) => chain(s).map((j) => j.name).filter((n) => jumps.includes(n) || !c || !Array.isArray(c.via) || c.via.includes(n));
    const label = (s) => s.name + (viaOf(s).length ? ' · via ' + viaOf(s).join(', ') : '');
    const open = $('#servers'), routes = $('#routes'), scroll = $('#scroll');
    const bottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 12;
    open.classList.toggle('connected', !!items.length);
    fill(open, icon('server', 17), h('span', { text: 'Servers' + (total ? ' · ' + total : '') }));
    open.title = total ? 'Allowed here: ' + items.map(label).join(', ') : 'Allow servers for this conversation';
    open.setAttribute('aria-label', 'Servers. ' + open.title);
    fill(routes, items.length ? [
      h('div', { class: 'targets' }, items.map((s, i) => h('button', { 'data-index': String(i), title: s.name + ' · ' + address(s) + viaAccounts(s) },
        icon('server', 16), h('span', {}, s.name, viaOf(s).length ? h('span', { class: 'via', text: ' · via ' + viaOf(s).join(', ') }) : null)))),
      button('run', h('span', {}, 'Run', h('span', { class: 'wide', text: ' command' })), 'tool', 'plain', 'Run command on a server'),
      button('copy', 'Copy file', 'copy', 'plain', 'Copy file between project and server'),
    ] : []);
    if (!ctx.team.enabled()) $('#chat textarea').placeholder = items.length ? 'Message or @' + (items[0].name.length > 14 ? 'server' : items[0].name) + ' run uptime' : 'Message the group…';
    if (bottom) scroll.scrollTop = scroll.scrollHeight;
  }
  $('#servers').onclick = async () => { if (await ctx.ensureConversation()) serverList(); };
  $('#routes').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.index !== undefined) serverDetails(connected()[+b.dataset.index]);
    else remoteWork(b.dataset.do);
  };

  // ---- The list ----------------------------------------------------------------------------------
  function allowSwitch(s, id, description) {
    const allowed = isLive(s);
    return h('button', { type: 'button', class: 'toggle serverAllow', role: 'switch', 'data-do': id,
      'aria-label': 'Allow ' + s.name + ' in this conversation', 'aria-checked': String(allowed),
      'aria-describedby': description }, 'Allow', h('i', { 'aria-hidden': 'true' }));
  }

  // A working destination still needs a working route to reach it.
  function blockedAccount(s) {
    return [s, ...chain(s)].find((x) => x.state !== 'ready' || x.offered);
  }

  function issue(s) {
    if (s.offered) return 'Fingerprint changed';
    if (s.state === 'failed') return s.detail || 'Connection check failed';
    if (s.state === 'unconfirmed') return 'Verify the fingerprint';
    return 'Install the public key';
  }

  function serverList(focus, scrollTop = 0) {
    const c = conv();
    const items = list().slice();
    const routes = connected().map((target) => ({ target, jumps: chain(target) }));
    const rows = items.map((s, i) => {
      const blocked = blockedAccount(s);
      const through = routes.filter((r) => r.jumps.includes(s)).map((r) => r.target.name);
      const description = 'serverInfo' + i;
      const fix = blocked && (blocked.state === 'new' ? 'Set up' : 'Review');
      return h('li', { class: 'machine' },
        h('button', { type: 'button', class: 'machineInfo', 'data-do': 'info' + i, 'aria-label': 'Details for ' + s.name },
          icon('server', 19), h('strong', { text: s.name }), icon('right', 14)),
        h('div', { class: 'machineData', id: description },
          h('code', { text: address(s) }),
          chain(s).map((jump) => h('div', { class: 'jump' }, 'via ', h('b', { text: jump.name }), ' ', h('code', { text: address(jump) }))),
          s.note ? h('div', { text: s.note }) : null,
          through.length ? h('div', { class: 'accent', text: 'AIs can also sign in here to reach ' + through.join(', ') + '.' }) : null,
          blocked ? h('div', { class: 'bad', text: (blocked === s ? '' : blocked.name + ' · ') + issue(blocked) }) : null),
        blocked && !isLive(s)
          ? button('use' + i, fix, '', 'secondary', fix + ' ' + blocked.name)
          : allowSwitch(s, 'use' + i, description));
    });
    serverDialog('Servers · ' + ctx.categoryName(), [
      h('p', { class: 'caption' }, 'For this conversation only · ', h('strong', { text: c?.title || 'New conversation' }), h('br'),
        c?.bypass ? h('span', { class: 'accent', text: 'Bypass is on. AIs can run commands and copy files without asking.' })
          : 'AIs will ask before running commands or copying files.'),
      rows.length ? h('ul', { class: 'machines' }, rows) : h('p', { text: 'No servers in this tab yet.' }),
      actions(button('add', 'Add manually', 'add', 'plain start'), button('cancel', 'Done', '', 'primary'))], (id, el) => {
      if (id === 'add') return addServer();
      const item = items[Number(id.slice(id.startsWith('info') ? 4 : 3))];
      const s = list().find((x) => x.name === item?.name);
      if (!s || conv()?.id !== c?.id) return serverList();
      if (id.startsWith('info')) return serverDetails(s);
      if (!el.matches('[role=switch]')) return serverDetails(blockedAccount(s) || s);
      return toggleServer(s, el);
    });
    const index = focus ? items.findIndex((s) => s.name === focus.name) : 0;
    const control = promptBox.querySelector('[data-do="use' + index + '"]');
    promptBox.scrollTop = scrollTop;
    control?.focus({ preventScroll: true });
    if (focus) control?.scrollIntoView({ block: 'nearest' });
  }

  // Each PATCH replaces the entire selection. Wait for it before accepting a second change.
  async function toggleServer(s, el) {
    const c = conv();
    if (!c || promptBox.querySelector('.serverAllow[aria-busy]')) return;
    if (isLive(s) !== (el.getAttribute('aria-checked') === 'true')) return serverList(s);
    if (!isLive(s) && blockedAccount(s)) return serverList(s);
    if (c.busy) return stopFirst(s);
    const names = (c.servers || []).slice();
    const adding = !names.includes(s.name);
    const next = adding ? [...names, s.name] : names.filter((n) => n !== s.name);
    if (adding && c.bypass) return confirmRemote(s, next, { servers: next });
    el.setAttribute('aria-busy', 'true');
    const top = el.closest('.machine') ? promptBox.scrollTop : 0;
    const r = await patch({ servers: next });
    el.removeAttribute('aria-busy');
    if (!promptBox.open || !el.isConnected || conv()?.id !== c.id) return;
    if (r.busy) return stopFirst(s);
    if (r.confirm && adding) return confirmRemote(s, r.confirm, { servers: next }, true);
    if (r.confirm) return ctx.ui.problem('Access changed. Reopen Servers and try again.');
    if (r.error) return ctx.ui.problem(r.error);
    serverList(s, top);
  }

  // Servers change only between turns: while one runs, the owner is offered Stop first.
  function stopFirst(s) {
    serverDialog('Stop the answer first?', [serverBack(), h('p', {}, 'Wait for the answer to finish or stop it now. Then ',
      s ? ['change access to ', h('strong', { text: s.name })] : 'change servers', ' in the server list.'),
      actions(button('list', 'Keep going', '', 'plain'), button('stop', 'Stop answer', 'stop', 'primary'))], async (id, b) => {
      if (id === 'list') return serverList(s);
      b.disabled = true;
      b.textContent = 'Stopping…';
      await client.stop();
      for (let i = 0; i < 40 && conv() && conv().busy; i++) await new Promise((r) => setTimeout(r, 250));
      if (promptBox.open && b.isConnected) serverList(s);
    });
  }

  /** A change of bypass or servers, sent as the contract has it; a 428 names the accounts that need a yes. */
  async function patch(body) {
    const c = conv();
    // Through the client, which repairs a CSRF token that another tab's renewal replaced.
    const res = await client.request('PATCH', client.categoryPath('/conversations/' + encodeURIComponent(c.id)), { body });
    if (res.status === 0) return { error: 'The connection to the server failed.' };
    const data = res.data;
    if (res.ok && data && data.id) {
      if (client.state.current && client.state.current.conversation.id === data.id) client.state.current.conversation = data;
      client.state.conversations = client.state.conversations.map((x) => (x.id === data.id ? data : x));
      ctx.draw();
      return { ok: true };
    }
    if (res.status === 401) return { error: 'Signed out.' };
    const err = (data && data.error) || {};
    if (res.status === 428) return { confirm: [...new Set((err.servers || (data && data.servers) || []).map(String))] };
    if (res.status === 409) return { busy: true, error: err.message || 'An answer is still running.' };
    return { error: err.message || 'The server answered ' + res.status + '.' };
  }
  ctx.patchConversation = patch;

  const fresh = (s) => list().find((x) => x.name === s.name) || s;

  // ---- Adding --------------------------------------------------------------------------------------
  function addServer() {
    const field = (id, label, attrs, cls = 'full') => h('label', { class: cls }, label, h('input', { required: true, autocomplete: 'off', name: id, ...attrs }));
    serverDialog('Add server manually', [serverBack(), h('form', {}, h('div', { class: 'serverFields' },
      field('name', 'Short name', { placeholder: 'survival', maxlength: '32' }),
      field('address', 'Address', { placeholder: 'host.example.com', maxlength: '253' }, ''),
      field('port', 'Port', { type: 'number', min: '1', max: '65535', value: '22' }, ''),
      field('user', 'User', { placeholder: 'deploy', maxlength: '64' }),
      h('label', { class: 'full' }, 'Go through', h('select', { name: 'via' }, h('option', { value: '', text: 'Direct connection' }),
        list().filter((s) => s.state === 'ready').map((s) => h('option', { value: s.name, text: s.name })))),
      h('label', { class: 'full' }, 'Note', h('textarea', { name: 'note', rows: '2', placeholder: 'What do you use it for?', maxlength: '300' }))),
      actions(button('list', 'Cancel', '', 'plain'), h('button', { type: 'submit', class: 'primary', text: 'Create key' })))], async (id) => {
      if (id === 'list') return serverList();
      const data = new FormData(promptBox.querySelector('form')), value = (k) => String(data.get(k) || '').trim();
      const name = value('name'), host = value('address'), user = value('user'), error = $('#problem');
      if (!/^[a-z0-9-]{1,32}$/.test(name)) return (error.textContent = 'Use lowercase letters, digits and dashes, up to 32.');
      if (list().some((s) => s.name === name)) return (error.textContent = 'This tab already has a server with that name.');
      if (!/^[\w.-]+$/.test(host) && !/^([a-f\d]*:){2,7}[a-f\d]*$/i.test(host)) return (error.textContent = 'Enter a hostname or IP address without a port.');
      if (!/^[\w.-]+$/.test(user)) return (error.textContent = 'Enter the login name on the server.');
      const input = { name, host, port: Number(value('port')) || 22, user, note: value('note') };
      if (value('via')) input.jump = value('via');
      const s = await client.addServer(input);
      if (!s) return (error.textContent = client.state.error ? client.state.error.message : 'The server could not be added.');
      serverDetails(s);
    });
  }

  function keyLine(s) {
    return [h('code', { class: 'keyLine', id: 'publicLine', text: s.publicKey }), button('key', 'Copy line', 'copy', 'secondary')];
  }
  async function copyLine(s, b) {
    const line = $('#publicLine');
    try { await navigator.clipboard.writeText(s.publicKey); b.textContent = 'Copied'; }
    catch { if (line && line.isConnected) { getSelection().selectAllChildren(line); b.textContent = 'Copy selected text'; } }
  }

  // ---- One server ----------------------------------------------------------------------------------
  // States: new (key made: install it), unconfirmed (fingerprint read: confirm it), ready, failed
  // (offered set: the host key changed; review the new one).
  function serverDetails(s, review = false) {
    s = fresh(s);
    const live = isLive(s), changed = !!s.offered;
    const next = (id, label) => actions(button(id, label, '', 'primary'));
    const key = s.state === 'new', verify = review || s.state === 'unconfirmed';
    const remove = button('remove', 'Remove server', '', 'plain bad');
    let body;
    if (key) body = [h('p', {}, 'Add this public key as one line in ', h('code', { text: '~/.ssh/authorized_keys' }), ' for ', h('strong', { text: s.user }), '.'),
      keyLine(s), next('installed', 'I’ve added the key')];
    else if (verify) body = [h('p', { text: 'Compare this host fingerprint with the one in your server console. Confirm only if they match.' }),
      changed ? [h('p', { text: 'Previously trusted' }), h('code', { class: 'keyLine', text: s.fingerprint || '' }), h('p', { text: 'New fingerprint' })] : null,
      h('code', { class: 'keyLine', text: changed ? s.offered : s.fingerprint || '' }),
      actions(button('reject', 'Doesn’t match', '', 'plain'), button('trust', 'Confirm fingerprint', '', 'primary'))];
    else {
      const blocked = blockedAccount(s);
      const ready = s.state === 'ready', failed = s.state === 'failed' || changed;
      body = [s.note ? h('p', { text: s.note }) : null,
        h('div', { class: 'details' }, h('div', { role: 'status', class: blocked ? 'bad' : 'accent' },
          h('strong', { text: blocked ? (failed ? 'Failed' : blocked.name) + ' · ' + issue(blocked) : live ? 'Allowed in this conversation' : 'Ready' })),
          changed ? h('p', { text: 'Access blocked. Verify the new fingerprint with the server owner before trusting it.' }) : null,
          s.fingerprint ? [h('p', { class: 'caption', text: 'Trusted fingerprint' }), h('code', { class: 'keyLine', text: s.fingerprint })] : null,
          changed ? [h('p', { text: 'Received fingerprint' }), h('code', { class: 'keyLine', text: s.offered })] : null,
          h('div', { class: 'actions' }, changed ? button('review', 'Review fingerprint', '', 'secondary') : button('check', ready ? 'Check again' : 'Check connection', '', ready ? 'secondary' : 'primary'),
            live || !blocked ? allowSwitch(s, 'toggle') : null)),
        h('details', {}, h('summary', { text: 'Public key' }), keyLine(s))];
    }
    serverDialog(key ? 'Install key' : verify ? 'Verify fingerprint' : 'Server details', [serverBack(), endpoint(s), body, h('div', { class: 'setupFoot' }, remove)], async (id, b) => {
      if (id === 'list') return serverList(s);
      if (id === 'toggle') return toggleServer(fresh(s), b);
      if (id === 'key') return copyLine(s, b);
      if (id === 'remove') return removeServer(s);
      if (id === 'review') return serverDetails(s, true);
      if (id === 'reject') return serverList(s);
      if (id === 'installed' || id === 'check' || id === 'trust') {
        b.disabled = true;
        const fp = id === 'trust' ? (changed ? s.offered : s.fingerprint) : undefined;
        const r = await client.checkServer(s.name, fp);
        if (!promptBox.open || !b.isConnected) return;
        serverDetails(r || s);
        if (r && r.state === 'ready' && id !== 'installed') promptBox.querySelector('[role=status]')?.append(' · Check passed');
        if (!r) ctx.ui.problem(client.state.error ? client.state.error.message : 'The check did not finish.');
      }
    });
  }

  function removeServer(s) {
    const through = list().find((o) => o.jump === s.name);
    if (through) { $('#problem').textContent = through.name + ' goes through this server. Remove it first.'; return; }
    serverDialog('Remove ' + s.name + '?', [h('p', { text: `Revoke access in all ${ctx.categoryName()} conversations and forget its key. Remove the public key on the server separately.` }),
      actions(button('back', 'Cancel', '', 'plain'), button('remove', 'Remove server', '', 'primary'))], async (id) => {
      if (id === 'back') return serverDetails(s);
      await client.deleteServer(s.name);
      serverList();
    });
  }

  // Enabling bypass also approves work already waiting for a decision.
  function pendingCommands() {
    const pending = client.state.current?.approvals.filter((a) => a.state === 'pending') || [];
    if (!pending.length) return null;
    return h('section', { class: 'pendingCommands' },
      h('p', {}, h('strong', { text: pending.length === 1 ? 'This request will be allowed immediately.' : 'These requests will be allowed immediately.' })),
      pending.map((a) => h('pre', { class: 'remoteOutput', tabIndex: 0,
        'aria-label': 'Pending request from ' + (NAMES[a.provider] || a.provider), text: a.detail || a.title })));
  }

  /**
   * The clear yes before bypass meets a server. names: every account the AI will have, as they really are
   * (the servers, their jump servers and those of a running turn); body: the change that needs the yes.
   * When the runner names a different list (428), the question is asked again with that list.
   */
  function confirmRemote(adding, names, body, exact = false) {
    const c = conv();
    // A list the runner named is shown and confirmed exactly as it is; our own list is expanded with jump servers.
    const items = exact ? names.map((n) => list().find((x) => x.name === n) || { name: n }) : accounts(names);
    serverDialog(adding ? 'Allow with bypass on?' : 'Turn on bypass?', [
      h('p', {}, 'In ', h('strong', { text: c.title || 'New conversation' }), ', all AIs will run commands and copy files without asking first.'),
      h('div', { class: 'warning' }, h('p', {}, h('strong', { text: `There’s no sandbox on ${items.length === 1 ? 'this server' : 'these servers'}.` }),
        ' AIs can change or delete files using each account’s permissions.'),
        h('ul', { class: 'accounts', 'aria-label': 'Accounts with bypass' }, items.map((s) => h('li', {}, endpoint(s))))),
      adding ? h('p', {}, 'Give AIs this access on ', h('strong', { text: adding.name }), '?') : pendingCommands(),
      actions(button('back', 'Cancel', '', 'plain'), button('accept', adding ? 'Allow with bypass' : 'Turn on bypass', '', 'primary'))], async (id, el) => {
      if (id !== 'accept') return adding ? serverList(adding) : promptBox.close();
      if (conv()?.id !== c.id) return promptBox.close();
      if (adding && conv()?.busy) return stopFirst(adding);
      if (adding && blockedAccount(fresh(adding))) return serverList(adding);
      el.disabled = true;
      const r = await patch({ ...body, confirm: { bypass: true, servers: items.map((x) => x.name) } });
      if (!el.isConnected || !promptBox.open || conv()?.id !== c.id) return;
      if (r.confirm) return confirmRemote(adding, r.confirm, body, true);
      if (r.busy) return stopFirst(adding);
      if (r.error) { el.disabled = false; return ctx.ui.problem(r.error); }
      if (adding) serverList(fresh(adding)); else promptBox.close();
    });
  }

  /** The bypass switch: the yes names every account the AIs get, or is the plain question without servers. */
  function turnOnBypass() {
    const c = conv();
    const names = accounts(c.servers || []).map((x) => x.name);
    if (names.length) return confirmRemote(null, names, { bypass: true });
    ctx.ui.form('Turn on bypass?', [h('p', {}, 'In ', h('strong', { text: c.title || 'New conversation' }), ', all AIs will run commands without asking first. They stay inside the workspace sandbox.'), pendingCommands()],
      'Turn on bypass', async () => {
        const r = await patch({ bypass: true, confirm: { bypass: true, servers: [] } });
        if (r.confirm && r.confirm.length) { setTimeout(() => confirmRemote(null, r.confirm, { bypass: true }, true)); return; }
        return r.error || undefined;
      });
  }

  // ---- Run command, copy file: an ordinary message to the AI that answers ---------------------------
  async function projectFiles(root, limit = 400) {
    const out = [];
    const walk = async (path, depth) => {
      if (out.length >= limit || depth > 6) return;
      let r;
      try { r = await client.api('GET', client.categoryPath('/fs?' + new URLSearchParams({ path }))); } catch { return; }
      for (const e of r.entries || []) {
        if (out.length >= limit) return;
        if (e.kind === 'folder') await walk(e.path, depth + 1); else out.push(e.path.slice(root.length + 1));
      }
    };
    await walk(root, 0);
    return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  async function remoteWork(action, index = 0, incoming = false) {
    const c = conv();
    if (client.pendingApprovals().length) { ctx.thread.reviewPending(); toast('Decide the pending command first.'); return; }
    if (c.busy) return toast('Wait for the current task to finish or press Stop.');
    const servers = connected();
    let server = servers[index];
    if (!server) return;
    const copy = action === 'copy';
    const project = ctx.folderName(c), root = ctx.folderPath(c);
    const files = copy && !incoming && root ? await projectFiles(root) : [];
    const agent = agentName();
    const target = [h('label', { for: 'remoteHost', text: 'Server' }), h('select', { id: 'remoteHost' },
      servers.map((s, i) => h('option', { value: String(i), selected: index === i, text: s.name + ' · ' + address(s) })))];
    const direction = [h('label', { for: 'direction', text: 'Direction' }), h('select', { id: 'direction' }, h('option', { text: 'Project to server' }), h('option', { selected: incoming, text: 'Server to project' }))];
    const fields = copy ? [direction,
      h('label', { for: 'sourceFile', text: 'File on ' + (incoming ? server.name : project) }),
      incoming ? h('input', { id: 'sourceFile', required: true, placeholder: '~/backup.tar.gz', autocomplete: 'off', spellcheck: 'false' })
        : h('select', { id: 'sourceFile' }, files.map((f, i) => h('option', { value: String(i), text: f }))),
      !incoming && !files.length ? h('p', { text: 'No files here yet.' }) : null,
      incoming ? h('p', {}, 'Save a copy in ', h('strong', { text: project }), '.')
        : [h('label', { for: 'remoteFolder', text: 'Folder on server' }), h('input', { id: 'remoteFolder', required: true, value: '~/', spellcheck: 'false' })]]
      : [h('label', { for: 'remoteCommand', text: 'Command' }), h('input', { id: 'remoteCommand', required: true, placeholder: 'uptime', autocomplete: 'off', spellcheck: 'false' }),
        h('p', { class: 'caption' }, 'You can also type ', h('code', { text: '@' + server.name + ' run uptime' }), ' in chat.')];
    serverDialog(copy ? 'Copy file' : 'Run command', h('form', {}, target, fields,
      h('p', {}, agent + ' will ', c.bypass ? h('strong', { class: 'accent', text: 'use bypass without a sandbox.' }) : 'ask for approval first.'),
      actions(button('cancel', 'Cancel', '', 'plain'), h('button', { class: 'primary', type: 'submit', disabled: copy && !incoming && !files.length,
        text: c.bypass ? (copy ? 'Copy now' : 'Run now') : 'Ask ' + agent }))), async () => {
      let text;
      if (copy) {
        if (incoming) {
          const f = $('#sourceFile').value.trim();
          if (!f) return ($('#problem').textContent = 'Enter a file on the server.');
          text = 'Copy ' + server.name + ':' + f + ' → ' + project + '/' + f.split('/').pop();
        } else {
          const f = files[+$('#sourceFile').value];
          const dir = $('#remoteFolder').value.trim();
          if (!/^(?:~\/|\/)/.test(dir) || dir.split('/').includes('..')) return ($('#problem').textContent = 'Start the folder with / or ~/ and leave out ..');
          text = 'Copy ' + project + '/' + f + ' → ' + server.name + ':' + dir.replace(/\/+$/, '') + '/' + f.split('/').pop();
        }
      } else {
        const cmd = $('#remoteCommand').value.trim();
        if (!cmd) return ($('#problem').textContent = 'Enter a command.');
        text = '@' + server.name + ' run ' + cmd;
      }
      const submit = promptBox.querySelector('[type=submit]');
      submit.disabled = true;
      const ok = await ctx.sendText(text);
      submit.disabled = false;
      if (!ok) return ($('#problem').textContent = client.state.error ? client.state.error.message : 'The message was not sent.');
      promptBox.close();
      ctx.focusComposer();
    });
    $('#remoteHost').onchange = (e) => {
      if (copy) return remoteWork(action, +e.target.value, incoming);
      server = servers[+e.target.value];
      $('#remoteCommand + .caption code').textContent = '@' + server.name + ' run uptime';
    };
    if (copy) $('#direction').onchange = (e) => remoteWork(action, index, !!e.target.selectedIndex);
    else $('#remoteCommand').focus();
  }

  return { drawRoutes, serverList, confirmRemote, turnOnBypass };
}
