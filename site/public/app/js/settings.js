// Shared native dialog for tab management, account settings and AI connections.
export default function settings(ctx, qr, switchRoom) {
  const { h, $, fill, icon, tabIcons } = ctx.dom;
  const { client } = ctx;
  const box = $('#settings');
  let auth, watch, busy = false, keepOpen = false;
  const btn = (label, onclick, cls = 'secondary', symbol) =>
    h('button', { type: 'button', class: cls, onclick }, symbol && icon(symbol), label);
  const close = () => box.close();
  const note = text => h('p', { text });
  const actions = (...buttons) => h('div', { class: 'settingsActions' }, buttons);
  const field = (label, input) => h('label', { class: 'settingField' }, label, input);
  const password = (fresh = false) => h('input', { type: 'password', required: true,
    autocomplete: fresh ? 'new-password' : 'current-password', minlength: fresh ? 12 : null });
  const form = (fields, label, submit, danger = false) => h('form', {
    onsubmit(e) { e.preventDefault(); if (!busy) submit(); }
  }, fields, actions(h('button', { type: 'submit', class: danger ? 'removeTab' : 'primary', text: label })));

  box.oncancel = e => { if (busy || keepOpen) e.preventDefault(); };
  box.addEventListener('close', () => {
    if (box.open) return;
    watch = null;
    keepOpen = false;
    box.replaceChildren(); // Do not retain passwords or recovery codes.
  });

  function page(title, contents, back, locked = false) {
    keepOpen = locked;
    watch = null;
    const heading = h('h2', { id: 'settingsTitle', tabIndex: -1, text: title });
    const dismiss = btn('', close, 'dismiss', 'close');
    dismiss.setAttribute('aria-label', 'Close');
    fill(box, !locked && dismiss, back && btn('Back', back, 'settingsBack', 'back'), heading,
      h('div', { class: 'settingsBody' }, contents), h('div', { class: 'settingsMessage', role: 'status' }));
    if (!box.open) box.showModal();
    box.scrollTop = 0;
    ($('input:not([type=radio])', box) || heading).focus({ preventScroll: true });
  }

  function message(text, error = false) {
    const el = $('.settingsMessage', box);
    el.classList.toggle('bad', error);
    el.textContent = text;
    if (text) el.scrollIntoView({ block: 'nearest' });
  }

  // Await a single mutation before leaving this step. In particular, never lose the
  // one-time confirmation response to Escape or a second form submission.
  async function run(task, success, progress = 'Please wait…', { onReauth, retryField } = {}) {
    if (busy) return;
    busy = true;
    const body = $('.settingsBody', box);
    const focus = retryField || document.activeElement;
    body.inert = true;
    const controls = [...box.querySelectorAll('button:enabled')];
    controls.forEach(b => b.disabled = true);
    message(progress);
    let value, failure, code;
    try {
      value = await task();
      if (value === false || value === null || value?.ok === false) {
        code = (value?.error || client.state.error)?.code;
        failure = value?.error?.message || client.state.error?.message || 'Could not complete the request.';
      }
    } catch (e) {
      code = e.code;
      failure = e.message || 'Could not complete the request. Try again.';
    } finally {
      busy = false;
      body.inert = false;
      controls.forEach(b => b.disabled = false);
    }
    if (code === 'reauth_required' && onReauth) {
      onReauth();
    } else if (failure) {
      if (retryField) retryField.value = '';
      message(failure, true);
      focus?.focus({ preventScroll: true });
    } else {
      message('');
      success(value);
    }
    ctx.draw();
  }

  function verifyPassword(pass, next) {
    run(() => client.reauth({ password: pass.value }), next, 'Checking password…', { retryField: pass });
  }

  // ---- Tabs -----------------------------------------------------------------------------------
  const tabsButton = $('#manageTabs');
  tabsButton.prepend(icon('sliders', 20));
  tabsButton.setAttribute('aria-label', 'Manage tabs');
  tabsButton.onclick = () => tabs();
  $('#emptyAdd').onclick = () => editTab();
  $('#emptyAccount').onclick = () => account();
  function tabs(focusId, direction) {
    const all = ctx.tabs();
    const rows = all.map((tab, i) => {
      const move = delta => {
        const ids = all.map(t => t.id);
        ids.splice(i + delta, 0, ...ids.splice(i, 1));
        run(() => client.orderTabs(ids), () => tabs(tab.id, delta));
      };
      const arrow = (delta, name) => {
        const b = btn('', () => move(delta), 'icon', name);
        b.disabled = !all[i + delta];
        b.title = 'Move ' + tab.title + ' ' + name;
        b.setAttribute('aria-label', b.title);
        return b;
      };
      const edit = btn([icon(tabIcons.includes(tab.icon) ? tab.icon : 'folder'), h('span', { text: tab.title }), icon('edit', 15)],
        () => editTab(tab), 'tabEdit');
      edit.setAttribute('aria-label', 'Edit ' + tab.title);
      return h('div', { class: 'tabRow', 'data-selected': String(tab.id === client.state.category) },
        edit, arrow(-1, 'up'), arrow(1, 'down'));
    });
    const add = btn('Add tab', () => editTab(), 'primary', 'add');
    add.disabled = all.length >= 12;
    page('Manage tabs', [h('div', { class: 'tabCount' }, all.length + ' of 12 tabs', add), rows]);
    const row = rows[all.findIndex(t => t.id === focusId)];
    if (row) {
      const arrow = row.children[direction === -1 ? 1 : 2];
      (direction && !arrow.disabled ? arrow : row.firstChild).focus();
      $('.settingsMessage', box).textContent = 'Moved to position ' + (rows.indexOf(row) + 1) + ' of ' + rows.length + '.';
    }
  }

  function editTab(tab) {
    const title = h('input', { value: tab?.title || '', required: true, autocomplete: 'off' });
    title.oninput = () => { if ([...title.value].length > 24) title.value = [...title.value].slice(0, 24).join(''); };
    const selected = tabIcons.includes(tab?.icon) ? tab.icon : 'folder';
    const choices = h('fieldset', { class: 'tabIcons' }, h('legend', { text: 'Icon' }),
      tabIcons.map(name => h('label', { title: name },
        h('input', { type: 'radio', name: 'icon', value: name, checked: selected === name, 'aria-label': name }), icon(name, 21))));
    function save() {
      const data = { title: title.value.trim(), icon: $('input:checked', choices).value };
      if (!data.title || [...data.title].length > 24) return message('Enter a title of 1 to 24 characters.', true);
      if (tab) return run(() => client.updateTab(tab.id, data), () => tabs());
      if (ctx.tabs().length >= 12) return message('You can have up to 12 tabs.', true);
      const before = new Set(ctx.tabs().map(t => t.id));
      run(() => client.addTab(data), result => {
        const added = ctx.tabs().find(t => t.id === result?.id) || ctx.tabs().find(t => !before.has(t.id));
        close();
        if (added) ctx.leave(() => switchRoom(added.id));
        ctx.ui.toast(data.title + ' is ready.');
      }, 'Creating the account and network… This can take up to a minute.');
    }
    page(tab ? 'Edit tab' : 'Add tab', [
      !tab && note('Your tab gets its own account and network. Setup takes up to a minute. You’ll sign in to each AI separately.'),
      form([field('Title (1–24 characters)', title), choices], tab ? 'Save changes' : 'Add tab', save),
      tab && btn('Remove tab', () => {
        const open = () => run(() => client.account(), a => remove(tab, a.auth));
        if (tab.id === client.state.category && (ctx.inFiles() || ctx.workspace.dirty())) {
          close();
          ctx.leave(() => { page('Remove tab', []); open(); });
        } else open();
      }, 'plain danger', 'trash')
    ], () => tabs());
  }

  function remove(tab, mode) {
    const confirm = h('input', { required: true, autocomplete: 'off', spellcheck: 'false' });
    const pass = password();
    const warning = h('p', { class: 'bad', role: 'status' });
    const fields = form([field('Type “' + tab.title + '” to confirm', confirm),
      mode === 'password' && field('Password', pass), warning], 'Remove tab', submit, true);
    function submit(retried = false) {
      if (blocked()) return;
      if (confirm.value !== tab.title) return message('Enter the tab title exactly as shown.', true);
      const current = tab.id === client.state.category;
      run(() => client.removeTab(tab.id, { confirm: confirm.value, password: mode === 'password' ? pass.value : undefined }), () => {
        close();
        const next = ctx.tabs().find(t => t.id !== tab.id);
        if (current && next) switchRoom(next.id);
        if (!next) { ctx.goChat(); history.replaceState(null, '', '/chat'); }
        ctx.ui.toast('Tab removed. Its files are still on the server.');
      }, 'Removing tab…', {
        // Reuse the password already supplied and recheck activity before the single retry.
        onReauth: mode === 'password' && !retried ? () => submit(true) : null
      });
    }
    function blocked() {
      const s = client.state;
      const active = s.activity?.[tab.id]?.length || (s.category === tab.id &&
        (s.conversations.some(c => c.busy) || ctx.current()?.busy || s.current?.messages?.some(m => m.status === 'running') || client.pendingApprovals().length));
      const reason = active ? 'An AI is working in this tab. Wait for it to finish before removing the tab.' : '';
      if (warning.textContent !== reason) warning.textContent = reason;
      $('button', fields).disabled = !!reason;
      return !!reason;
    }
    page('Remove “' + tab.title + '”?', [note('This removes the tab from AI DevHub. Its files stay on the server.'), fields], () => editTab(tab));
    watch = blocked;
    blocked();
  }

  // ---- Account --------------------------------------------------------------------------------
  $('#account').prepend(icon('user', 20));
  $('#account').onclick = () => account();
  async function identify() {
    try { auth = (await client.account()).auth; } catch { /* Retry when opening Account. */ }
  }
  function account(notice) {
    page('Account', btn('Retry', () => account()));
    run(() => client.account(), a => {
      auth = a.auth;
      const row = (title, text, action) => h('div', { class: 'accountRow' },
        h('div', {}, h('strong', { text: title }), note(text)), action);
      page('Account', [
        h('div', { class: 'accountRow' }, h('strong', { text: a.name }),
          btn('Sign out', () => run(() => client.signOut(), signedOut), 'secondary', 'exit')),
        auth === 'password' && [
          row('Password', 'At least 12 characters', btn('Change password', change)),
          row('Authenticator app', a.totp ? 'On' : 'Off', a.totp ? btn('Turn off', turnOff) :
            btn('Turn on', startEnrollment)),
          row('Sessions', a.sessions + (a.sessions === 1 ? ' open session' : ' open sessions'),
            btn('Sign out everywhere', () => page('Sign out everywhere?', [
              note('This ends all sessions, including this one.'),
              actions(btn('Sign out everywhere', () => run(() => client.signOutAll(), signedOut), 'primary'))
            ], back)))
        ],
        ctx.serverView.slot(back),
        notifications()
      ]);
      if (notice) message(notice);
    });
  }
  // Notifications belong to this browser, not to the account: nothing here goes to the server.
  function notifications() {
    const { notices } = ctx, said = h('p', { class: 'noticeProblem', role: 'status' });
    const switches = ctx.noticeKinds.map(({ id, label }) => {
      const state = h('span', { class: 'switchState' });
      const b = h('button', { type: 'button', class: 'switchRow', role: 'switch', onclick: async () => {
        if (b.getAttribute('aria-disabled') === 'true') return;
        paint(await notices.turn(id, !notices.isOn(id)));
      } }, h('span', { text: label }), state, h('i'));
      return { id, b, state };
    });
    function paint(sentence = notices.problem()) {
      const never = ['insecure', 'unsupported'].includes(notices.status());
      for (const { id, b, state } of switches) {
        const on = notices.isOn(id);
        b.setAttribute('aria-checked', String(on));
        b.setAttribute('aria-disabled', String(never));
        state.textContent = on ? 'On' : 'Off';
      }
      if (said.textContent !== sentence) said.textContent = sentence;
    }
    paint();
    return h('section', { class: 'noticeSettings', 'aria-labelledby': 'noticeTitle' }, h('strong', { id: 'noticeTitle', text: 'Notifications' }),
      note('Only on this device, and only while AI DevHub is open in a tab or window. They name the tab and the conversation, nothing else.'),
      switches.map((s) => s.b), said);
  }
  const back = () => account();
  const signedOut = () => location.assign('/#signed-out');
  function change() {
    const current = password(), next = password(true);
    page('Change password', form([field('Current password', current), field('New password (at least 12 characters)', next)],
      'Change password', () => run(() => client.changePassword({ current: current.value, new: next.value }),
        () => account('Password changed.'))), back);
  }
  function turnOff() {
    const pass = password();
    page('Turn off authenticator app?', form(field('Password', pass), 'Turn off',
      () => run(() => client.totpOff({ password: pass.value }), () => account('Authenticator app turned off.'))), back);
  }
  function startEnrollment() {
    run(() => client.totpStart(), enroll, 'Starting setup…', { onReauth: confirmSetup });
  }
  function confirmSetup(resume = startEnrollment) {
    const pass = password();
    pass.setAttribute('aria-describedby', 'setupHelp');
    page('Confirm your password', [
      h('p', { id: 'setupHelp', text: 'Enter your password again to set up your authenticator app.\nFive incorrect attempts will sign you out.' }),
      form(field('Password', pass), 'Continue', () => verifyPassword(pass, () => {
        pass.value = '';
        page('Set up authenticator app', btn('Retry', resume), back);
        resume();
      }))
    ], back);
  }
  function enroll({ secret, uri }) {
    const code = h('input', { inputmode: 'numeric', pattern: '[0-9]{6}', maxlength: 6, required: true, autocomplete: 'one-time-code' });
    page('Set up authenticator app', [
      note('Scan this QR code with your app or enter the secret manually.'),
      qr.draw(ctx.dom, uri), h('strong', { text: 'Secret' }), h('code', { class: 'secret', text: secret }),
      h('details', {}, h('summary', { text: 'Setup address' }), h('code', { class: 'secret', text: uri })),
      form(field('6-digit code from your app', code), 'Confirm code',
        () => run(() => client.totpConfirm(code.value), codes, 'Checking code…', {
          onReauth: () => confirmSetup(() => enroll({ secret, uri }))
        }))
    ], back);
    box.scrollTop = 0;
    $('#settingsTitle').focus();
  }
  function codes({ recovery }) {
    page('Save your recovery codes', [
      note('Your authenticator is on. Store these codes somewhere safe. Each works once, and you won’t see this list again.'),
      h('div', { class: 'recovery' }, recovery.map(text => h('code', { text }))),
      actions(btn('Copy codes', async e => {
        const b = e.currentTarget;
        try { await navigator.clipboard.writeText(recovery.join('\n')); b.textContent = 'Copied'; }
        catch { if (b.isConnected) message('Select the codes and copy them manually.', true); }
      }), btn('I’ve saved them', back, 'primary'))
    ], null, true);
  }
  function reauthenticate() {
    if (auth !== 'password') return client.signInAgain();
    const pass = password();
    page('Sign in again', form(field('Password', pass), 'Continue',
      () => run(() => client.reauth({ password: pass.value }), close)));
  }
  return { page, run, btn, form, note, field, actions, close, identify, reauthenticate,
    refresh() { if (box.open && !busy) watch?.(); }, busy: () => busy };
}
