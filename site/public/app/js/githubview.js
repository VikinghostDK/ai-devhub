// The tab's GitHub connection (a page in the settings dialog, reached from AI connections) and cloning a
// repository into a new project. The token goes from its field into one request: the field is emptied at
// once, and it is never kept, logged or filled back. An older runner has no /github: nothing shows then.

export default function githubView(ctx) {
  const { h, fill, icon } = ctx.dom;
  const { client, jobs } = ctx;
  const { page, run, btn, form, note, field, actions } = ctx.settings;
  const { TOKEN_PAGE, parseRepo } = ctx.gitRules;

  // The connection of the open tab. known: GitHubState; missing: this runner has no such route.
  let tab = null, known = null, missing = false, turn = 0;
  const base = () => client.categoryPath('');
  function here() {
    if (tab === client.state.category) return;
    tab = client.state.category;
    known = null;
    missing = false;
    turn++;
  }
  function accept(s) {
    known = { connected: !!s.connected, login: s.login || null, name: s.name || '', email: s.email || '', expiresAt: s.expiresAt || null };
    ctx.draw();
  }
  /** Never an error on the page; what is known stays when it can't be read. */
  async function load() {
    here();
    if (!tab) return null;
    const mine = ++turn;
    let s, error;
    try { s = await client.api('GET', base() + '/github', undefined, { timeoutMs: 30_000 }); } catch (e) { error = e; }
    here();
    if (mine !== turn) return known;
    if (typeof s?.connected === 'boolean') { missing = false; accept(s); }
    else if (error?.status === 404) { missing = true; known = null; ctx.draw(); }
    return known;
  }
  const state = () => { here(); return missing ? null : known; };

  // ---- The connection --------------------------------------------------------------------------------
  /** The row under the AI accounts. It appears when this runner turns out to have GitHub. */
  function slot(back) {
    const box = h('div', { class: 'githubSlot' });
    const paint = () => {
      const s = state();
      fill(box, s && h('div', { class: 'accountRow' }, h('div', {}, h('strong', { class: 'row' }, icon('branch', 16), 'GitHub'),
        note(s.connected ? 'Connected as ' + (s.login || 'your account') : 'Not connected')),
      btn(s.connected ? 'Manage' : 'Connect', () => open(back), s.connected ? 'secondary' : 'primary')));
      const b = box.querySelector('button');
      if (b) b.setAttribute('aria-label', (s.connected ? 'Manage' : 'Connect') + ' · GitHub');
    };
    paint();
    void load().then(() => { if (box.isConnected && !box.contains(document.activeElement)) paint(); });
    return box;
  }

  const day = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? null : d; };
  function expiry(s) {
    const d = s.expiresAt && day(s.expiresAt);
    if (!d) return null;
    const left = d.getTime() - Date.now(), on = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    return left < 0 ? h('p', { class: 'bad', text: 'The token expired on ' + on + '. Replace it to push again.' })
      : h('p', { class: left < 14 * 86400_000 ? 'bad' : null, text: 'The token expires on ' + on + '.' });
  }

  async function open(back) {
    here();
    if (known) return show(back);
    page('GitHub', note('Loading…'), back);
    const at = tab;
    const s = await load();
    const title = document.getElementById('settingsTitle');
    if (at !== client.state.category || title?.textContent !== 'GitHub' || !title.isConnected) return;
    if (s) show(back);
    else page('GitHub', [note('The connection could not be read.'), actions(btn('Try again', () => open(back)))], back);
  }

  function show(back, said) {
    const s = known, at = base(), again = (text) => show(back, text);
    /** One change to this tab's connection. Its answer counts only while the same tab is open. */
    const change = (task, progress, done, options) => run(async () => { const r = await task(); return r || true; }, (r) => {
      if (at !== base()) return ctx.settings.close();
      turn++;                                          // a read still under way is older than this
      if (r === true) void load().then(() => again(done()));
      else { accept(r); again(done()); }
    }, progress, options);

    const token = h('input', { type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: true });
    const connect = () => {
      const secret = token.value.trim();
      token.value = '';
      if (!secret) return token.focus();
      return change(() => client.api('PUT', at + '/github', { token: secret }, { timeoutMs: 60_000 }), 'Checking the token with GitHub…',
        () => 'GitHub accepted the token.', { retryField: token });
    };
    const tokenPart = [
      h('a', { class: 'vendorLink', href: TOKEN_PAGE, target: '_blank', rel: 'noopener noreferrer' }, 'Make a token on GitHub', icon('arrow'), h('small', { text: 'github.com' })),
      note('Make a fine-grained token with:'),
      h('ul', { class: 'githubNeeds' },
        h('li', {}, h('strong', { text: 'Repository access' }), 'Only the repositories you work on here'),
        h('li', {}, h('strong', { text: 'Contents' }), 'Read and write, to push'),
        h('li', {}, h('strong', { text: 'Pull requests' }), 'Read and write, to open them')),
      form(field(s.connected ? 'New token' : 'Token', token), s.connected ? 'Replace token' : 'Connect', connect),
    ];

    const name = h('input', { autocomplete: 'name', maxlength: 200, value: s.name });
    const email = h('input', { type: 'email', autocomplete: 'email', maxlength: 200, value: s.email });
    const identity = [h('h3', { text: 'Name on your commits' }), note('Everyone who can see the repository can see these.' + (s.connected ? ' Leave them empty to use the ones from GitHub.' : '')),
      form([field('Name', name), field('E-mail', email)], 'Save name', () =>
        change(() => client.api('PUT', at + '/github', { name: name.value.trim(), email: email.value.trim() }, { timeoutMs: 30_000 }), 'Saving…', () => 'Name saved.'))];

    page('GitHub', h('div', { class: 'githubPage' },
      h('p', { class: 'githubSaid', role: 'status', text: said || '' }),
      s.connected ? [
        h('div', { class: 'accountRow' }, h('div', {}, h('strong', { class: 'row' }, icon('check', 16), 'Connected' + (s.login ? ' as ' + s.login : '')), expiry(s)),
          btn('Disconnect', disconnect)),
        note('Used only when you clone, update, push or open a pull request in “' + ctx.categoryName() + '”. The AIs never see the token.'),
        identity,
        h('details', {}, h('summary', { text: 'Replace the token' }), tokenPart),
      ] : [
        note('Connect “' + ctx.categoryName() + '” to push, open pull requests and clone private repositories. The AIs never see the token.'),
        tokenPart, identity,
      ]), back);
    if (said || s.connected) document.getElementById('settingsTitle').focus({ preventScroll: true });

    function disconnect() {
      page('Disconnect GitHub?', [
        note('“' + ctx.categoryName() + '” forgets the token. Your projects and commits stay. To make the token useless everywhere, delete it on GitHub too.'),
        actions(btn('Disconnect', () => change(() => client.api('DELETE', at + '/github', undefined, { timeoutMs: 30_000 }), 'Disconnecting…', () => 'Disconnected.'), 'primary')),
      ], () => show(back));
    }
  }

  // ---- Clone -----------------------------------------------------------------------------------------
  function clone() {
    here();
    const at = base(), mineTab = tab, tabName = ctx.categoryName(), box = ctx.ui.promptBox;
    const repo = h('input', { id: 'cloneRepo', required: true, maxlength: 300, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'owner/name or a GitHub link', 'aria-describedby': 'cloneHint' });
    const project = h('input', { id: 'cloneProject', required: true, maxlength: 200, autocomplete: 'off' });
    const branch = h('input', { id: 'cloneBranch', maxlength: 200, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'Default branch' });
    const hint = h('p', { id: 'cloneHint', class: 'cloneHint' });
    const progress = h('p', { class: 'cloneProgress', role: 'status' });
    const fields = h('div', {}, h('label', { for: 'cloneRepo', text: 'Repository' }), repo, hint,
      h('label', { for: 'cloneProject', text: 'Project name' }), project, h('label', { for: 'cloneBranch', text: 'Branch (optional)' }), branch);
    let own = false;                                   // the person named the project: leave it
    project.addEventListener('input', () => { own = !!project.value.trim(); });
    repo.addEventListener('input', () => { if (!own) project.value = parseRepo(repo.value)?.split('/')[1] || ''; });
    if (state()?.connected === false) {
      fill(hint, 'Public repositories work right away. For private ones, ', h('button', { type: 'button', class: 'inlineLink', text: 'connect GitHub', onclick: () => { box.close(); open(); } }), '.');
    }
    const open_ = () => box.open && progress.isConnected;

    ctx.ui.form('Clone from GitHub', [fields, progress], 'Clone', async () => {
      const from = parseRepo(repo.value), to = project.value.trim(), ref = branch.value.trim();
      const stay = (text, control) => { control.focus(); return text; };
      if (!from) return stay('Enter the repository as owner/name, or paste its https://github.com/ link.', repo);
      if (!to || to === '.' || to === '..' || /[\\/\x00-\x1f]/.test(to)) return stay('Enter a project name without slashes.', project);
      ctx.ui.problem('');
      fields.inert = true;
      const cancel = box.querySelector('form [data-do=cancel]');
      cancel.textContent = 'Close';
      progress.textContent = `Cloning ${from}… You can close this window; it goes on.`;
      let job, error;
      try {
        job = await client.api('POST', at + '/github/clone', { repo: from, project: to, ...(ref ? { branch: ref } : {}) }, { timeoutMs: 60_000 });
        if (!job?.id) throw new Error('The server gave no clear answer. Look for the project before you try again.');
        job = await jobs.follow(at, job, () => open_() && client.state.category === mineTab,
          (text) => { progress.textContent = `Cloning ${from} · ${text}… You can close this window; it goes on.`; });
      } catch (e) { error = e; }
      const sameTab = client.state.category === mineTab, seen = open_() && sameTab;
      if (sameTab) {
        void client.refreshProjectLinks();
        if (ctx.inFiles()) void ctx.files.loadRoots();
      }
      const text = error ? (error.status === 0 ? `The connection was lost, so it’s unknown whether ${from} is being cloned. Look for the project before you try again.` : error.message)
        : job.state === 'failed' ? job.message || `${from} could not be cloned.`
          : job.state === 'unknown' ? `It’s unknown whether ${from} was cloned. Look for the project before you try again.` : '';
      if (!seen) {
        ctx.ui.toast((sameTab ? '' : tabName + ' · ') + (text ? `${from}: ${text}` : `Cloned ${from} to ${to}.`));
        return;
      }
      if (!text) {
        ctx.files.navigate('projects/' + (job.project || to));
        ctx.ui.toast(`Cloned ${from}.`);
        return;
      }
      fields.inert = false;
      cancel.textContent = 'Cancel';
      progress.textContent = '';
      repo.focus();
      if (error?.code === 'not_connected') { fill(hint, 'This repository needs a connection: ', h('button', { type: 'button', class: 'inlineLink', text: 'connect GitHub', onclick: () => { box.close(); open(); } }), '.'); }
      return text;
    });
    repo.focus();
  }

  return { load, state, slot, open, clone };
}
