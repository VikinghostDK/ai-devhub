// Participants & models (#participants), the model lists, the conversation mode, and "Models & updates".
// Model lists come from the runner (ProviderStatus.models); entries that follow the newest have
// `resolves` set (the model they mean right now), everything else is a pinned, exact model.

const { default: team } = await import('./team.js' + new URL(import.meta.url).search);
const VENDORS = ['Anthropic', 'OpenAI', 'Google'];

export default function models(ctx) {
  const { h, icon, mark, fill, $, all, button } = ctx.dom;
  const { client } = ctx;
  const PROVIDERS = ['claude', 'chatgpt', 'gemini'];
  const NAMES = ['Claude', 'ChatGPT', 'Gemini'];
  const pick = $('#participants');
  let local = null;            // participants chosen before the conversation exists
  let localMode = 'solo';

  const provider = (id) => client.provider(id);
  const list = (id) => (provider(id) || { models: [] }).models || [];
  const follows = (m) => m && m.resolves !== null && m.resolves !== undefined;
  const ruleName = (m) => (!m ? '' : m.id === 'auto' ? 'Auto' : /^newest /i.test(m.label) ? m.label : 'Newest ' + m.label);
  const shownName = (m, id) => (m ? (follows(m) ? m.resolves : m.label) : String(id || '–'));
  const isFresh = (id, m) => !!m && (m.isNew || (follows(m) && list(id).some((x) => !follows(x) && x.label === m.resolves && x.isNew)));
  const fresh = (on) => (on ? h('span', { class: 'fresh', text: 'New' }) : null);

  /** The model a newly added AI starts on: Auto when the vendor offers it, else its default. */
  function startModel(id) {
    const p = provider(id);
    const ms = list(id);
    const model = ms.some((m) => m.id === 'auto') ? 'auto' : (p && p.defaultModel) || (ms[0] && ms[0].id) || 'auto';
    const info = ms.find((m) => m.id === model);
    return { provider: id, model, effort: info ? info.defaultEffort ?? null : null };
  }

  function defaults() {
    if (local && local.length) return local;
    const signed = client.state.providers.filter((p) => p.signedIn);
    const first = (signed[0] || client.state.providers[0] || { id: 'claude' }).id;
    return [startModel(first)];
  }

  const conv = () => ctx.current();
  const parts = () => currentMode() === 'team' ? ctx.team.members() : conv() ? conv().participants : defaults();
  const currentMode = () => (conv() ? conv().mode : localMode);
  const mode = $('.mode select');
  if (!mode.querySelector('[value=team]')) mode.append(h('option', { value: 'team', text: 'Team' }));
  mode.querySelector('[value=team]').disabled = false;
  mode.querySelector('[value=team]').textContent = 'Team';
  for (const option of mode.options) {
    if (['compare', 'lead'].includes(option.value)) {
      option.disabled = false;
      option.textContent = option.value === 'lead' ? 'Lead' : 'Compare';
    }
  }
  let saving = false;
  ctx.team = team(ctx, { PROVIDERS, NAMES, startModel, list, parts, currentMode, ruleName, follows,
    setLocal(members) { localMode = 'team'; local = uniqueProviders(members); } });

  function uniqueProviders(members) {
    return members.filter((p, i) => members.findIndex(x => x.provider === p.provider) === i)
      .map(({ provider, model, effort }) => ({ provider, model, effort }));
  }

  function creation() {
    return currentMode() === 'team' ? ctx.team.creation() : { mode: currentMode(), participants: parts() };
  }

  async function save(next, patch = {}) {
    if (saving) { paint(); return; }
    if (!conv()) { local = next; if (patch.mode) localMode = patch.mode; ctx.draw(); paint(); return; }
    saving = true;
    ctx.draw();
    try {
      const c = await client.updateConversation({ participants: next, ...patch });
      if (!c) ctx.ui.toast(client.state.error ? client.state.error.message : 'The change was not saved.');
    } finally {
      saving = false;
      mode.value = currentMode();
      paint();
      ctx.draw();
    }
  }

  // ---- The participants view ---------------------------------------------------------------------
  const first = h('select', { id: 'firstProvider' });
  const role = h('label', { class: 'firstRole' }, h('strong'), first);
  $('#hint').after(role);
  first.onchange = () => {
    const cur = parts();
    const chosen = cur.find((p) => p.provider === first.value);
    if (chosen) save([chosen, ...cur.filter((p) => p !== chosen)]);
  };
  fill($('#agentList'), VENDORS.map((v, i) => h('div', { class: 'agent' },
    h('label', {}, mark(i), NAMES[i], h('input', { type: 'checkbox', value: NAMES[i] })),
    h('div', { class: 'agentFields' }, h('button', { class: 'modelChoice', 'data-agent': String(i) }),
      h('label', { class: 'effort' }, h('span', { text: 'Effort' }), h('select', { 'aria-label': NAMES[i] + ' effort' }))))));

  all('.agent input').forEach((el, i) => el.addEventListener('change', () => {
    const id = PROVIDERS[i];
    const cur = parts();
    let next;
    if (currentMode() === 'solo') next = el.checked ? [cur.find((p) => p.provider === id) || startModel(id)] : cur;
    else next = el.checked ? [...cur.filter((p) => p.provider !== id), startModel(id)] : cur.filter((p) => p.provider !== id);
    if (!next.length || (currentMode() === 'compare' && next.length < 2)) { paint(); return; }
    save(next);
  }));
  all('.modelChoice').forEach((el, i) => el.addEventListener('click', () => modelView(i)));
  all('.effort select').forEach((el, i) => el.addEventListener('change', () => {
    save(parts().map((p) => (p.provider === PROVIDERS[i] ? { ...p, effort: el.value } : p)));
  }));

  const rows = all('#agentList .agent');
  function paint() {
    const cur = parts();
    const count = cur.length;
    const m = currentMode();
    const names = cur.map((p) => NAMES[PROVIDERS.indexOf(p.provider)]);
    $('#hint').textContent = count === 1 && m === 'round' ? 'Add another AI to use Round table.'
      : { solo: 'Choose one AI.', round: 'Each AI reads the previous replies.',
        compare: 'At least two AIs answer independently at the same time. ' + names[0] + ' then merges their answers.',
        lead: names[0] + ' does the work and can ask the others for advice. Advisers can read files but can’t change them or run commands.' }[m] || 'Choose one AI.';
    role.hidden = !['lead', 'compare'].includes(m);
    if (!role.hidden) {
      role.firstChild.textContent = m === 'lead' ? 'Leads the work' : 'Merges answers';
      const orderKey = JSON.stringify(names);
      if (first.dataset.order !== orderKey) {
        fill(first, cur.map((p, i) => h('option', { value: p.provider, text: names[i] })));
        first.dataset.order = orderKey;
      }
      first.value = cur[0]?.provider || '';
      first.disabled = count < 2;
    }
    // Keep vendor indices stable for the model picker, but show the actual turn order.
    const order = cur.map((p) => PROVIDERS.indexOf(p.provider));
    const agents = $('#agentList');
    const focus = document.activeElement;
    const ordered = role.hidden ? rows : [...new Set([...order.map((i) => rows[i]), ...rows])];
    ordered.forEach((row, i) => {
      if (agents.children[i] !== row) agents.insertBefore(row, agents.children[i]);
    });
    if (agents.contains(focus) && focus !== document.activeElement) focus.focus({ preventScroll: true });
    rows.forEach((row, i) => {
      const id = PROVIDERS[i];
      const box = row.querySelector('input'), choice = row.querySelector('button'), effort = row.querySelector('select');
      const part = cur.find((p) => p.provider === id);
      const p = provider(id);
      const signedOut = !!p && !p.signedIn;
      const modelId = part ? part.model : startModel(id).model;
      const info = list(id).find((x) => x.id === modelId);
      box.checked = !!part;
      box.disabled = (!!part && count <= (m === 'compare' ? 2 : 1)) || (!part && signedOut);
      choice.disabled = !part && !signedOut;
      effort.disabled = !part || signedOut;
      if (signedOut) {
        fill(choice, h('span', { text: 'Signed out' }), h('strong', { text: 'Sign in' }), icon('right', 15));
        choice.setAttribute('aria-label', 'Sign in to ' + NAMES[i]);
        effort.parentElement.hidden = true;
        return;
      }
      const rule = signedOut ? 'Signed out' : follows(info) ? ruleName(info) : 'Pinned';
      fill(choice, h('span', { text: rule }), h('strong', { text: shownName(info, modelId) }), fresh(isFresh(id, info)), icon('right', 15));
      choice.setAttribute('aria-label', NAMES[i] + ' model, ' + rule + ', ' + shownName(info, modelId));
      const levels = info ? info.efforts || [] : [];
      effort.parentElement.hidden = !levels.length;
      fill(effort, levels.map((l) => h('option', { text: l })));
      effort.value = part && levels.includes(part.effort) ? part.effort : info && info.defaultEffort && levels.includes(info.defaultEffort) ? info.defaultEffort : levels[0] || '';
    });
  }

  function agentsView(i) {
    $('.pickbody').hidden = false;
    $('#modelList').hidden = true;
    pick.setAttribute('aria-labelledby', 'pickTitle');
    paint();
    pick.scrollTop = 0;
    if (i !== undefined) $('.modelChoice', rows[i]).focus();
  }

  function modelView(i) {
    const id = PROVIDERS[i];
    if (provider(id) && !provider(id).signedIn) return ctx.connections.open(id);
    const box = $('#modelList');
    const part = parts().find((p) => p.provider === id);
    const chosen = part ? part.model : startModel(id).model;
    const option = (m) => h('button', { 'data-rule': m.id, 'aria-pressed': String(chosen === m.id) },
      h('span', { text: follows(m) ? ruleName(m) : m.label }), follows(m) ? h('small', { text: m.resolves }) : null, fresh(isFresh(id, m)),
      chosen === m.id ? icon('check', 16) : null);
    const ms = list(id);
    const followList = ms.filter(follows), pinned = ms.filter((m) => !follows(m));
    $('.pickbody').hidden = true;
    box.hidden = false;
    fill(box, button('back', 'Participants', 'back', 'serverBack'),
      h('h2', { id: 'modelTitle', class: 'row' }, mark(i), NAMES[i] + ' models'),
      h('p', { class: 'muted', text: `Auto follows ${VENDORS[i]}’s recommendation. If a pinned model retires, this conversation switches to Auto.` }),
      followList.length ? [h('h3', { text: 'Follow the newest' }), followList.map(option)] : null,
      pinned.length ? [h('h3', { text: 'Pin an exact model' }), pinned.map(option)] : null,
      !ms.length ? h('p', { class: 'muted', text: provider(id) && !provider(id).signedIn ? (provider(id).detail || 'Not signed in.') : 'No models listed yet.' }) : null);
    pick.setAttribute('aria-labelledby', 'modelTitle');
    box.onclick = (e) => {
      const el = e.target.closest('button');
      if (!el) return;
      if (el.dataset.rule) {
        const m = ms.find((x) => x.id === el.dataset.rule);
        const keep = part && m && (m.efforts || []).includes(part.effort) ? part.effort : m ? m.defaultEffort ?? null : null;
        const next = parts().some((p) => p.provider === id)
          ? parts().map((p) => (p.provider === id ? { ...p, model: el.dataset.rule, effort: keep } : p))
          : parts();
        save(next);
      }
      agentsView(i);
    };
    pick.scrollTop = 0;
    box.querySelector('button').focus();
  }

  function open() {
    if (currentMode() === 'team') return ctx.team.open();
    agentsView();
    pick.showModal();
  }

  /** The conversation mode, as in the design: Solo keeps one AI, Round table with one brings in all. */
  function setMode(m) {
    if (saving || !['solo', 'round', 'compare', 'lead', 'team'].includes(m)) { mode.value = currentMode(); return; }
    if (m === 'team') {
      mode.value = currentMode();
      return ctx.team.open();
    }
    const cur = currentMode() === 'team' ? uniqueProviders(parts()) : parts();
    let next = cur;
    if (m === 'solo') next = cur.slice(0, 1);
    else if (cur.length === 1) {
      const signed = PROVIDERS.filter((id) => { const p = provider(id); return p && p.signedIn; });
      next = [...cur, ...signed.filter((id) => id !== cur[0].provider).map(startModel)];
    }
    if (m === 'compare' && next.length < 2) {
      mode.value = currentMode();
      ctx.ui.toast('Sign in to at least two AIs to use Compare.');
      return;
    }
    save(next, { mode: m });
  }

  // ---- Models & updates ----------------------------------------------------------------------------
  const PROGRAM = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity CLI' };
  function updateRows() {
    const recommended = PROVIDERS.map((id, i) => {
      const auto = list(id).find((m) => m.id === 'auto');
      const p = provider(id);
      const rec = auto ? auto.resolves || auto.label : p && p.defaultModel ? ctx.modelName(id, p.defaultModel) : '–';
      return h('div', { class: 'version row' }, mark(i), VENDORS[i], h('strong', { text: rec }), fresh(isFresh(id, auto)));
    });
    // The nightly program updates, as server/update-cli.sh last recorded them (client.loadPrograms()).
    const programs = client.state.programs || [];
    const BAD = ['failed', 'kept'];
    const STATE = { current: 'Up to date', switched: 'Up to date', failed: 'Update failed', kept: 'Update failed', waiting: 'Waiting to switch', rolled_back: 'Rolled back' };
    const rows = programs.map((g) => h('div', { class: 'version program' },
      h('div', {}, PROGRAM[g.program], g.current && h('code', { text: g.current })),
      h('span', { class: BAD.includes(g.result) ? 'bad' : 'muted', title: g.checkedAt ? 'Checked ' + ctx.dom.timestamp(g.checkedAt) : null,
        text: STATE[g.result] || 'Not checked yet' }),
      g.message && g.result && !['current', 'switched'].includes(g.result) ?
        h('p', { class: 'updateReason' }, g.candidate ? ['Version ', g.candidate, ' · '] : null, g.message) : null));
    return [h('h3', { text: 'Recommended now' }), recommended,
      rows.length ? [h('h3', { text: 'Nightly program updates' }), rows] : null];
  }

  // Reopening the dialog joins the current check. Each new check asks the runner,
  // while /api/programs reports the separate nightly software update.
  const checks = new Map();
  function showUpdates() {
    const tab = client.state.category;
    const status = h('p', { role: 'status', 'aria-live': 'polite' });
    const check = button('refresh', 'Check again', 'restore', 'secondary');
    const results = h('div', {}, updateRows());
    const here = () => ctx.ui.promptBox.open && status.isConnected && tab === client.state.category;
    async function refresh() {
      if (check.disabled || !here()) return;
      check.disabled = true;
      status.className = 'muted';
      status.textContent = 'Checking for new models…';
      try {
        if (!tab) throw new Error('Choose a workspace first.');
        if (!checks.has(tab)) {
          const job = Promise.all([client.refreshState(), client.loadPrograms()])
            .finally(() => checks.delete(tab));
          checks.set(tab, job);
        }
        const [models, programs] = await checks.get(tab);
        if (tab !== client.state.category) return;
        if (pick.open && !saving) paint();
        if (!here()) return;
        fill(results, updateRows());
        if (!models?.ok) throw new Error(models?.message || 'The model check did not finish.');
        status.textContent = 'Models checked at ' + new Date().toLocaleTimeString() + '.';
        if (!programs) status.textContent += ' Nightly update status unavailable.';
      } catch (e) {
        if (!here()) return;
        status.className = 'bad';
        status.textContent = 'Could not refresh models. ' + e.message;
      } finally { check.disabled = false; }
    }
    ctx.ui.dialog('Models & updates', [
      status, check, results,
      h('p', { class: 'muted', text: 'New models are marked for two weeks. Programs update overnight.' }),
    ], id => { if (id === 'refresh') refresh(); });
    ctx.ui.promptBox.className = 'updates';
    refresh();
  }
  $('#versions').prepend(icon('restore', 16));
  $('#versions').onclick = showUpdates;

  return { open, paint, setMode, defaults, parts, creation, localMode: () => localMode, saving: () => saving, showUpdates, isOpen: () => pick.open,
    reset() { local = null; localMode = 'solo'; ctx.team.reset(); } };
}
