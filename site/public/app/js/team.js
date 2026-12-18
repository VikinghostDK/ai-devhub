// A member, not the vendor, owns the model settings. Roster edits stay local until Use team.
// Roles and saved teams belong to the tab and are saved independently of the conversation.
export default function team(ctx, models) {
  const { h, $, fill, mark, icon, all } = ctx.dom;
  const { client } = ctx;
  const { PROVIDERS, NAMES, startModel, list, currentMode } = models;
  const roles = () => client.state.roles || [];
  const teams = () => client.state.teams || [];
  const roleOf = id => roles().find(r => r.id === id);
  const vendor = id => NAMES[PROVIDERS.indexOf(id)];
  const access = r => !r ? 'Missing role' : r.writes ? 'Can write' : 'Read only';
  const copy = members => members.map(m => ({ ...m }));
  // Saved templates and conversations have independent session IDs.
  const same = (a, b) => a.length === b.length && a.every((m, i) =>
    ['role', 'provider', 'name', 'model', 'effort'].every(k => m[k] === b[i][k]));
  let local = [], source;
  const members = () => ctx.current()?.members || local;
  const enabled = () => currentMode() === 'team';
  const creation = () => {
    const saved = !ctx.current() && teams().find(t => t.id === source && same(t.members, local));
    return saved ? { mode: 'team', team: saved.id } : { mode: 'team', members: copy(members()) };
  };

  function memberName(id, conv = ctx.current()) {
    return conv?.members?.find(m => m.id === id)?.name || (id === 'user' ? 'You' : id);
  }
  function speaker(m, conv = ctx.current()) {
    if (m.author === 'user') return '';
    if (m.member) return memberName(m.member, conv);
    if (m.part === 'work') return roleOf(m.role)?.title || m.role;
    if (conv?.mode === 'team' && m.part === 'answer' && conv.members?.[0]?.provider === m.author) return conv.members[0].name;
    return '';
  }

  const btn = (label, onclick, symbol, cls = 'plain') =>
    h('button', { type: 'button', class: cls, onclick }, symbol && icon(symbol, 16), label);
  const field = (title, control) => h('label', { class: 'teamField' }, title, control);
  const option = (value, text) => h('option', { value, text });
  const note = text => h('p', { class: 'teamNote', text });
  const line = (...content) => h('div', { class: 'teamLine' }, content);
  const nameInput = value => h('input', { value, required: true, autocomplete: 'off' });
  const lower = s => s.trim().toLowerCase();
  const leadLabel = (m, i) => !i && lower(m.name) !== 'lead' && h('b', { text: 'Leads' });
  const box = h('dialog', { id: 'teamEditor', 'aria-labelledby': 'teamTitle' });
  document.body.append(box);

  function open(onChoose, initial) {
    const conv = ctx.current();
    const tab = client.state.category;
    const locked = () => !onChoose && (ctx.current()?.busy || client.state.busy.send);
    if (locked()) return ctx.ui.toast('Wait for this reply to finish before changing the team.');
    const signed = PROVIDERS.filter(id => client.provider(id)?.signedIn);
    const make = (role, p) => ({ id: crypto.randomUUID(), role, name: roleOf(role)?.title || role, ...p });
    function starter() {
      const current = models.parts();
      const available = [...current, ...signed.filter(id => !current.some(p => p.provider === id)).map(startModel)];
      return ['lead', 'designer', 'coder', 'reviewer', 'writer'].map((role, i) => {
        const { provider, model, effort } = available[i % available.length];
        return make(role, { provider, model, effort });
      });
    }
    const saved = teams().find(t => initial?.team === t.id);
    let roster = copy(initial?.members || saved?.members || (enabled() ? members() : starter()));
    let selected = saved || teams().find(t => same(t.members, roster));
    const valid = () => roster.length && roster.length <= 8 && roster.every(m => roleOf(m.role));
    const scope = () => client.state.category === tab && ctx.current()?.id === conv?.id;
    let pending = false;
    function page(title, contents, back, ok, submit, extra, focus) {
      const error = h('div', { role: 'alert', class: 'teamError' });
      const heading = h('h2', { id: 'teamTitle', tabIndex: -1, text: title });
      const body = h('div', { class: 'teamBody' }, contents);
      const action = ok && h('button', { type: 'submit', class: 'primary', text: ok });
      const exit = back || (() => box.close());
      const form = h('form', {}, line(back && btn('Back', back, 'back'), heading,
        h('button', { type: 'button', class: 'icon', 'aria-label': 'Close team editor', onclick: () => box.close() }, icon('close'))),
      body, error, (ok || extra) && h('div', { class: 'teamFoot' }, extra, action));
      box.oncancel = e => { e.preventDefault(); if (!pending) exit(); };
      form.onsubmit = async e => {
        e.preventDefault();
        if (pending || !submit) return;
        pending = true;
        form.inert = true;
        try {
          if (!scope()) throw Error('The active conversation changed. Reopen Team to continue.');
          const problem = await submit();
          if (problem) error.textContent = problem;
        } catch (e) { error.textContent = e.message || 'Could not save your changes.'; }
        finally {
          pending = false;
          form.inert = false;
          if (form.isConnected && box.open) action.focus();
        }
      };
      fill(box, form);
      if (!box.open) box.showModal();
      (focus || heading).focus();
    }
    async function write(request) {
      const result = await request;
      if (result === false || result === null || (result === undefined && client.state.error))
        throw Error(client.state.error?.message || 'Could not save this change. Try again.');
      return result;
    }
    function confirm(title, detail, remove, back) {
      const cancel = btn('Cancel', back);
      page(title, note(detail), back, 'Remove', remove, cancel, cancel);
    }
    function overview(focusIndex) {
      const rows = roster.map((m, i) => {
        const role = roleOf(m.role);
        const info = [vendor(m.provider), ctx.modelName(m.provider, m.model), m.effort].filter(Boolean).join(' · ');
        return btn([mark(PROVIDERS.indexOf(m.provider)),
          h('span', {}, h('strong', { text: m.name }), leadLabel(m, i),
            role && role.title !== m.name && h('small', { text: role.title }),
            h('span', { class: 'teamModel', text: info })),
          h('small', { class: 'teamAccess' }, !client.provider(m.provider)?.signedIn ? 'Signed out' : access(role)),
          icon('right', 16)], () => editMember(i), null, 'teamPerson');
      });
      const add = btn('Add member', () => editMember(roster.length), 'add');
      add.disabled = roster.length >= 8;
      const save = btn('Save team…', () => saveTeam(selected), 'archive');
      page('Team', [
        line(btn('Saved teams', library, 'people'), btn('Roles', roleLibrary, 'sliders')),
        line(h('strong', { text: selected ? selected.name + (same(selected.members, roster) ? '' : ' · Edited') : 'Members' }), h('small', { text: roster.length + ' of 8' })),
        h('div', { class: 'teamTree' }, rows), add,
        !valid() && note('Choose a role for each member before continuing.'),
        note('The first member plans, assigns work and checks the results. Select a member to edit or make them lead.'),
        h('details', {}, h('summary', { text: 'How assignments work' }),
          note('Readers can work together alongside one writer. Other writers wait their turn. Each message allows 16 assignments, each lasting up to 30 minutes. Stop ends work for everyone.'))
      ], null, 'Use team', async () => {
        if (!valid()) return 'Choose a role for each member.';
        if (locked()) return 'Wait for this reply to finish.';
        const id = selected && teams().find(t => t.id === selected.id && same(t.members, roster))?.id;
        if (onChoose) onChoose(id ? { mode: 'team', team: id } : { mode: 'team', members: copy(roster) });
        else if (!conv) {
          local = copy(roster);
          source = id;
          models.setLocal(local);
        } else if (conv.mode !== 'team' || !same(conv.members, roster)) {
          await write(client.updateConversation(conv.id, conv.mode === 'team' ? { members: roster } : { mode: 'team', members: roster }));
        }
        box.close();
        ctx.draw();
        if (!onChoose) ctx.focusComposer();
      }, save, rows[focusIndex]);
    }

    function editMember(i) {
      const adding = i === roster.length;
      const m = roster[i] || make('coder', startModel(signed[0] || roster[0].provider));
      const back = () => overview(i);
      const taken = name => roster.some((other, j) => i !== j && lower(name) === lower(other.name));
      function suggest() {
        const base = roleOf(role.value)?.title || 'Member';
        let value = base;
        for (let n = 2; taken(value); n++) value = base + ' ' + n;
        return value;
      }
      const role = h('select', { required: true }, !roleOf(m.role) && option('', 'Choose a role'), roles().map(r => option(r.id, r.title)));
      role.value = roleOf(m.role) ? m.role : '';
      const name = nameInput(adding ? suggest() : m.name);
      name.maxLength = 60;
      const brief = note('');
      let automatic = adding || name.value === suggest();
      name.oninput = () => { automatic = !name.value.trim(); };
      function describe() {
        const r = roleOf(role.value);
        fill(brief, r && h('strong', { text: access(r) + ' · ' }), r?.brief);
      }
      describe();
      role.onchange = () => { if (automatic) name.value = suggest(); describe(); };
      const provider = h('select', {}, PROVIDERS.map((id, j) => option(id, NAMES[j])));
      provider.value = m.provider;
      const model = h('select'), effort = h('select');
      const effortField = field('Effort', effort);
      const signIn = btn('Sign in', () => {
        $('#settings').addEventListener('close', () => {
          if (signIn.isConnected && client.provider(provider.value)?.signedIn) {
            modelOptions(startModel(provider.value));
            provider.focus();
          }
        }, { once: true });
        ctx.connections.open(provider.value);
      }, 'plug');
      function levels(value) {
        const info = list(provider.value).find(x => x.id === model.value);
        const choices = info?.efforts || [];
        effortField.hidden = !choices.length;
        fill(effort, choices.map(x => option(x, x)));
        effort.value = choices.includes(value) ? value : info?.defaultEffort || choices[0] || '';
      }
      function modelOptions(p) {
        signIn.hidden = !!client.provider(provider.value)?.signedIn;
        const ms = list(provider.value);
        fill(model, !ms.some(x => x.id === p.model) && option(p.model, p.model),
          ms.map(x => option(x.id, models.follows(x) ? models.ruleName(x) + ' · ' + x.resolves : x.label)));
        model.value = p.model;
        levels(p.effort);
      }
      provider.onchange = () => modelOptions(startModel(provider.value));
      model.onchange = () => levels(effort.value);
      modelOptions(m);
      const lead = h('input', { type: 'checkbox', checked: i === 0, disabled: i === 0 });
      const remove = !adding && roster.length > 1 && btn('Remove', () => {
        roster.splice(i, 1);
        overview(Math.min(i, roster.length - 1));
      }, 'trash', 'plain teamDanger');
      page(adding ? 'Add member' : 'Edit member', [
        h('div', { class: 'teamPair' }, field('Role', role), field('Member name', name)), brief,
        field('AI', provider), signIn, h('div', { class: 'teamPair' }, field('Model', model), effortField),
        h('label', { class: 'teamLead' }, lead, i ? 'Make this member the lead' : 'This member leads the team'),
        !i && note('To change the lead, choose another member and make them lead.')
      ], back, adding ? 'Add member' : 'Done', () => {
        if (!name.value.trim() || taken(name.value)) return 'Choose a unique member name for @mentions.';
        roster[i] = { ...m, name: name.value.trim(), role: role.value, provider: provider.value,
          model: model.value, effort: effort.value || (m.provider === provider.value && m.model === model.value ? m.effort : null) };
        if (lead.checked && i) roster.unshift(...roster.splice(i, 1));
        overview(lead.checked ? 0 : i);
      }, remove, role);
    }

    function library() {
      page('Saved teams', [note('Choose a team from ' + ctx.categoryName() + ' to replace the draft members.'),
        !teams().length && note('Use Save team to keep your current roster here.'),
        teams().map(t => line(btn(h('span', {}, h('strong', { text: t.name }),
          h('small', { class: 'teamModel', text: t.members.map(m => m.name).join(', ') })), () => {
          roster = copy(t.members);
          selected = t;
          overview();
        }, 'people', 'teamEntry'),
        btn('Remove', () => confirm('Remove “' + t.name + '”?', 'Existing conversations keep their members.', async () => {
          await write(client.removeTeam(t.id));
          if (selected?.id === t.id) selected = null;
          library();
        }, library), null, 'plain teamDanger')))
      ], () => overview());
    }
    function saveTeam(t) {
      const back = () => overview();
      const name = nameInput(t?.name || '');
      page(t ? 'Update saved team' : 'Save team', [field('Team name', name),
        note('Available in ' + ctx.categoryName() + '. Existing conversations keep their members.')],
      back, t ? 'Update team' : 'Save team', async () => {
        if (!valid()) return 'Choose a role for each member first.';
        const title = name.value.trim();
        if (!title || teams().some(x => x.id !== t?.id && lower(x.name) === lower(title))) return 'Choose a unique team name.';
        const data = { name: title, members: copy(roster) };
        const result = await write(t ? client.updateTeam(t.id, data) : client.addTeam(data));
        selected = teams().find(x => x.name === title) || (result?.id ? result : null);
        overview();
      }, t && btn('Save as new', () => saveTeam(null)), name);
    }
    function roleLibrary() {
      page('Roles', [note('Roles belong to ' + ctx.categoryName() + '. Each member gets their brief. The lead gets every brief.'),
        btn('Add role', () => editRole(), 'add', 'secondary'),
        roles().map(r => btn([h('span', {}, h('strong', { text: r.title }),
          h('small', { text: ' · ' + access(r) + (r.builtin ? ' · Built-in' : '') }),
          h('span', { class: 'teamModel', text: r.brief })), icon('right', 16)], () => editRole(r), null, 'teamEntry'))
      ], () => overview());
    }
    function editRole(r) {
      const name = nameInput(r?.title || '');
      name.readOnly = !!r?.builtin;
      const brief = h('textarea', { required: true, rows: 5, value: r?.brief || '' });
      const rights = h('select', { disabled: !!r?.builtin }, option('read', 'Read only'), option('write', 'Can write'));
      rights.value = r?.writes ? 'write' : 'read';
      const used = r && [roster, ...(enabled() ? [members()] : []), ...teams().map(t => t.members)].some(ms => ms.some(m => m.role === r.id));
      const remove = r && !r.builtin && btn('Remove role', () => confirm('Remove “' + r.title + '”?',
        used ? 'This role is in use. Members without a role will need a replacement.' : 'This deletes the role and its brief from this tab.', async () => {
          await write(client.removeRole(r.id));
          roleLibrary();
        }, () => editRole(r)), 'trash', 'plain teamDanger');
      page(r ? 'Edit role' : 'Add role', [
        h('div', { class: 'teamPair' }, field('Role title', name), field('Access', rights)),
        field('Brief', brief), note('In two or three sentences, describe when to assign this role work and what it should return.')
      ], roleLibrary, r ? 'Save role' : 'Add role', async () => {
        const data = { title: name.value.trim(), writes: rights.value === 'write', brief: brief.value.trim() };
        if (!data.title || !data.brief) return 'Enter a title and a brief.';
        if (roles().some(x => x.id !== r?.id && lower(x.title) === lower(data.title))) return 'Choose a unique role title.';
        await write(r ? client.updateRole(r.id, r.builtin ? { brief: data.brief } : data) : client.addRole(data));
        roleLibrary();
      }, remove, r?.builtin ? brief : name);
    }
    overview();
  }

  // New conversation can start a team without changing the open chat.
  function chooser(setup) {
    let choice = setup, custom;
    const select = h('select', { id: 'teamChoice' });
    function refresh() {
      fill(select, option('', setup.mode === 'team' ? 'Current team' : 'Current mode'),
        teams().map(t => option(t.id, t.name)),
        custom && option('draft', 'Custom team'));
      select.value = choice === setup ? '' : choice.team || 'draft';
    }
    refresh();
    select.onchange = () => {
      choice = select.value === 'draft' ? custom : select.value ? { mode: 'team', team: select.value } : setup;
    };
    return { nodes: [h('label', { for: 'teamChoice', text: 'Start with' }), select,
      btn('Build or edit team', () => open(next => {
        choice = next;
        if (next.members) custom = next;
        refresh();
      }, choice), 'people')],
    value: () => choice };
  }

  const input = $('#chat textarea');
  const menu = h('div', { id: 'teamMatches', role: 'listbox', 'aria-label': 'Message a member', hidden: true });
  input.before(menu);
  function hide() {
    if (menu.hidden) return;
    menu.hidden = true;
    input.removeAttribute('aria-activedescendant');
    input.removeAttribute('aria-controls');
  }
  function mention(m, completing = false) {
    hide();
    const text = input.value;
    const prefix = members().flatMap(x => [x.name, roleOf(x.role)?.title]).filter(Boolean)
      .sort((a, b) => b.length - a.length).find(name => text.toLowerCase().startsWith('@' + lower(name) + ' '));
    input.value = '@' + m.name + ' ' + (completing ? '' : prefix ? text.slice(prefix.length + 2) : text);
    input.dispatchEvent(new Event('input'));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  function matches() {
    hide();
    if (!enabled() || !input.value.startsWith('@') || /\n/.test(input.value)) return;
    const term = input.value.slice(1).toLowerCase();
    const found = members().filter(m => [m.name, roleOf(m.role)?.title].some(s => s?.toLowerCase().startsWith(term)));
    if (!found.length) return;
    fill(menu, found.map((m, i) => h('button', { role: 'option', id: 'toMember' + i, tabIndex: -1,
      onmousedown: e => e.preventDefault(), onclick: () => mention(m, true) },
    mark(PROVIDERS.indexOf(m.provider)), h('strong', { text: '@' + m.name }),
    h('small', { text: [roleOf(m.role)?.title !== m.name && roleOf(m.role)?.title, vendor(m.provider)].filter(Boolean).join(' · ') }), icon('enter', 15))));
    menu.hidden = false;
    input.setAttribute('aria-controls', menu.id);
  }
  input.addEventListener('blur', hide);
  function key(e) {
    if (menu.hidden || e.shiftKey) return false;
    const options = all('button', menu);
    const i = options.findIndex(b => b.getAttribute('aria-selected') === 'true');
    if (e.key === 'Escape') hide();
    else if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      const n = options.length;
      const next = options[e.key === 'ArrowDown' ? (i + 1) % n : i <= 0 ? n - 1 : i - 1];
      options.forEach(b => b.setAttribute('aria-selected', String(b === next)));
      input.setAttribute('aria-activedescendant', next.id);
      next.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Tab' || e.key === 'Enter') options[Math.max(0, i)].click();
    else return false;
    e.preventDefault();
    return true;
  }

  function welcome() {
    return h('section', { class: 'teamWelcome' },
      h('h2', { text: 'What should the team tackle?' }),
      note('Send your goal to ' + members()[0].name + ' or type @ followed by a name or role to message someone directly.'),
      h('div', { class: 'teamTree' }, members().map((m, i) => btn([mark(PROVIDERS.indexOf(m.provider)),
        h('span', {}, h('strong', { text: '@' + m.name }), leadLabel(m, i),
          h('span', { class: 'teamModel', text: [roleOf(m.role)?.title !== m.name && roleOf(m.role)?.title,
            vendor(m.provider), ctx.modelName(m.provider, m.model)].filter(Boolean).join(' · ') })),
        icon('arrow', 16)], () => mention(m), null, 'teamPerson'))),
      btn('Edit team', () => open(), 'sliders'));
  }
  return { members, enabled, memberName, roleOf, speaker, creation, open, chooser, matches, hide, key, welcome,
    reset() { local = []; source = null; hide(); if (box.open) box.close(); } };
}
