// The server owns the sign-in process and its 15-minute timeout. A dialog can
// close and reopen while a program waits for the user in another browser tab.
export default function connections(ctx, providers, names) {
  const { h, $, icon, mark } = ctx.dom;
  const { client } = ctx;
  const { page, run, btn, form, note, field, actions, close } = ctx.settings;
  const name = id => names[providers.indexOf(id)];
  const current = id => client.state.signins?.[id];
  const active = s => s && !['done', 'failed'].includes(s.state);
  const pending = id => !!active(current(id));
  const status = id => client.provider(id);
  const entry = $('#connections');
  entry.prepend(icon('plug', 15));
  entry.onclick = list;
  // Running sign-ins are read about once a second only while this dialog is open.
  $('#settings').addEventListener('close', () => client.watchSignIns(false));
  let view, key;

  function snapshot(id) {
    const tracked = id ? [id] : providers;
    return JSON.stringify([ctx.categoryName(), tracked.map(id => [status(id)?.signedIn, status(id)?.detail, current(id)])]);
  }
  function show(id, title, body, back) {
    const panel = h('div', { class: 'connectionPanel' }, body);
    page(title, panel, back);
    key = snapshot(id);
    view = { id, panel, tab: client.state.category };
    client.watchSignIns(true);
  }
  function list() {
    show(null, 'AI connections', [
      note('These accounts are used only in “' + ctx.categoryName() + '”.'),
      providers.map((id, i) => {
        const p = status(id);
        const label = pending(id) ? 'Continue' : p?.signedIn ? 'Sign out' : 'Sign in';
        const action = btn(label, () => {
          if (p?.signedIn && !pending(id)) disconnect(id);
          else open(id);
        }, p?.signedIn ? 'secondary' : 'primary');
        action.setAttribute('aria-label', label + ' · ' + name(id));
        return h('div', { class: 'accountRow' }, h('div', {},
          h('strong', { class: 'row' }, mark(i), name(id)),
          note(pending(id) ? 'Sign-in in progress' : p?.signedIn ? 'Signed in' : 'Signed out'),
          p?.detail && note(p.detail)), action);
      }),
      ctx.github.slot(list)
    ]);
  }
  function disconnect(id) {
    page('Sign out of ' + name(id) + '?', [
      note('This affects only “' + ctx.categoryName() + '”. Other tabs keep their connections.'),
      actions(btn('Sign out', () => run(() => client.signOutAi(id), list), 'primary'))
    ], list);
  }
  function open(id) {
    const s = current(id);
    if (active(s)) return relay(id, s);
    if (status(id)?.signedIn) return list();
    page('Sign in to ' + name(id), [note('Connecting for “' + ctx.categoryName() + '”.'),
      actions(btn('Try again', () => open(id)))], list);
    run(() => client.signIn(id), result => {
      const latest = current(id);
      relay(id, latest?.id === result.id ? latest : result);
    }, 'Starting sign-in…');
  }

  function vendorLink(url, id) {
    if (!url) return null;
    try {
      const link = new URL(url);
      if (link.protocol === 'https:' && !link.username && !link.password)
        return h('a', { class: 'vendorLink', href: link.href, target: '_blank', rel: 'noopener noreferrer' },
          'Open ' + name(id) + ' sign-in', icon('arrow'), h('small', { text: link.hostname }));
    } catch { /* No navigation for malformed program output. */ }
    return note('The sign-in link is invalid. Cancel and try again.');
  }

  function relay(id, s) {
    const done = s.state === 'done';
    const failed = s.state === 'failed';
    const step = {
      starting: 'Starting sign-in…',
      open_link: 'Open the sign-in page in a new tab, then return here.',
      needs_code: 'Paste the code from the sign-in page here.',
      working: 'Checking your sign-in…',
      done: 'Signed in to ' + name(id) + '.',
      failed: 'Sign-in failed or expired.'
    }[s.state];
    const code = h('input', { required: true, pattern: '.*\\S.*', spellcheck: 'false', autocapitalize: 'none', autocomplete: 'off' });
    const previous = view?.panel.isConnected && $('input', view.panel);
    if (previous && view.attempt === s.id) code.value = previous.value;
    const submit = () => {
      const text = code.value.trim();
      const latest = current(id);
      if (!text || (latest && (latest.id !== s.id || latest.state !== 'needs_code'))) return;
      run(() => client.signInInput(s.id, text), () => {
        code.value = '';
        code.disabled = true;
        $('button', code.form).disabled = true;
        $('.relayStep', view.panel).textContent = 'Code sent. Waiting for ' + name(id) + '…';
      });
    };
    show(id, name(id) + ' · ' + ctx.categoryName(), [
      h('p', { class: 'relayStep', role: 'status', text: step }),
      s.detail && note(s.detail),
      active(s) && [
        vendorLink(s.url, id),
        s.userCode && [note('Enter this code on the ' + name(id) + ' page.'), h('code', { class: 'userCode', text: s.userCode })],
        s.prompt && h('p', { class: 'vendorPrompt', text: s.prompt }),
        s.state === 'needs_code' && form(field('Code from ' + name(id), code), 'Send code', submit),
        note('Sign-in expires after 15 minutes. You can close this window and return to AI connections.'),
        actions(btn('Cancel sign-in', () => run(() => client.signInCancel(s.id), list)))
      ],
      done && actions(btn('Done', close, 'primary')),
      failed && actions(btn('Try again', () => open(id), 'primary'))
    ], list);
    view.attempt = s.id;
  }

  let providerKey = '';
  function refresh() {
    const next = JSON.stringify(providers.map(id => status(id)?.signedIn));
    if (providerKey !== next) {
      providerKey = next;
      if (ctx.models.isOpen()) ctx.models.paint();
    }
    if (!view) return;
    if (!view.panel.isConnected || !$('#settings').open) { view = null; return; }
    if (ctx.settings.busy()) return;
    if (view.tab !== client.state.category) return close();
    if (key === snapshot(view.id)) return;
    const id = view.id;
    if (!id) return list();
    const s = current(id);
    if (s) relay(id, s);
    else if (status(id)?.signedIn) relay(id, { state: 'done' });
    else list();
  }
  return { open, pending, refresh };
}
