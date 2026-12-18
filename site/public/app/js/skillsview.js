// The category's skill library, as in the design: list, details with SKILL.md as text, on/off, edit,
// write a new one, import from a public GitHub link or a ZIP, update from where it came from, delete,
// and the "/" menu in the composer. Skill text is shown as text only, never as markup.

export default function skillsView(ctx) {
  const { h, icon, mark, $, all, button, mini } = ctx.dom;
  const { skills } = ctx;
  const { dialog, promptBox } = ctx.ui;
  const input = $('#chat textarea'), menu = $('#skillMenu'), slash = $('#slash');
  slash.append(icon('skill', 18));

  const list = () => skills.state.skills;
  const find = (name) => list().find((s) => s.name === name);
  const canUse = (s) => !!s && s.enabled && !s.problem;
  const isLink = (src) => /^https?:\/\//i.test(src || '');
  const sourceLabel = (s) => (isLink(s.source) ? 'GitHub' : s.source === 'upload' ? 'ZIP' : 'Workspace');
  const reason = (s) => s.problem || (s.enabled ? '' : 'Off');
  const skillName = (s) => h('strong', {}, h('span', { text: '/' }), s.name);
  const skillMeta = (s) => h('small', {}, sourceLabel(s), isLink(s.source) ? ' · ' + s.source.replace(/^https:\/\/github\.com\//, '') : '', ' ',
    h('span', {}, s.hasScripts ? [icon('codefile', 15), ' Scripts'] : 'No scripts'));
  const skButton = (id, label, symbol = '') => button(id, label, symbol, 'secondary');
  const skPrimary = (id, label, symbol = '') => button(id, label, symbol, 'primary');
  const skFoot = (...body) => h('div', { class: 'fileActions' }, body);
  const shared = () => h('div', { class: 'scope row' }, h('b', { text: ctx.categoryName() }), mark(0), mark(1), mark(2), ' All three AIs');
  const toggle = (s, id) => h('button', { class: 'toggle', role: 'switch', 'aria-label': s.name, 'aria-checked': String(!!s.enabled), 'data-do': id }, h('i'));
  const sandboxNote = 'Scripts run in the workspace sandbox with the same command approvals.';
  /** An imported skill is switched on only after the owner has looked at this version. */
  const needsReview = (s) => !!s && s.reviewed === false && !s.enabled;

  /** The skills API as the contract has it, keeping the bodies of 409 and 428 answers. */
  async function call(method, path, body, raw) {
    // Through the client, which repairs a CSRF token that another tab's renewal replaced.
    const res = await ctx.client.request(method, ctx.client.categoryPath(path), { body, raw,
      headers: raw ? { 'Content-Type': 'application/zip' } : undefined }); // Windows calls it x-zip-compressed; the runner looks inside anyway
    if (res.status === 0) return { status: 0, error: 'The connection to the server failed.' };
    const data = res.data;
    const err = (data && data.error) || {};
    return { status: res.status, data, error: res.ok ? null : err.message || 'The server answered ' + res.status + '.',
      conflicts: res.status === 409 ? err.conflicts || (data && data.conflicts) || null : null };
  }

  function skillPage(title, body, act, back, label = 'Skills') {
    dialog(title, body, (action, el) => (action === 'back' && back ? back() : act(action, el)));
    promptBox.className = 'mcpPage skills';
    if (back) $('#promptTitle').before(button('back', label, 'back', 'serverBack'));
    $('#promptTitle').tabIndex = -1;
    $('#promptTitle').focus({ preventScroll: true });
    promptBox.scrollTop = 0;
  }
  const error = (msg) => ctx.ui.problem(msg);
  const failed = (fallback) => error(skills.state.error ? skills.state.error.message : fallback);

  // ---- The list --------------------------------------------------------------------------------
  function skillList(focus) {
    hide();
    const items = list();
    skillPage('Skills', [shared(),
      h('div', { class: 'row mcpHead' }, h('span', { class: 'muted', text: `${items.filter(canUse).length} of ${items.length} on` }), skPrimary('add', 'Add skill', 'add')),
      items.length ? items.map((s, i) => h('div', { class: 'skillRow' },
        h('button', { class: 'skillInfo', 'data-do': 'open-' + i }, skillName(s), h('span', { text: s.description }), skillMeta(s),
          s.problem ? h('small', { class: 'bad', text: s.problem }) : null),
        s.problem ? skButton('review-' + i, 'Fix') : needsReview(s) ? skButton('review-' + i, 'Review') : toggle(s, 'toggle-' + i)))
        : skills.state.loading ? h('p', { class: 'loading', role: 'status', id: 'loadingSkills', text: 'Loading skills…' }) : h('p', { text: 'No skills here yet. Write one or import a folder from GitHub or a ZIP file.' }),
      h('p', { class: 'caption' }, 'Start a message with ', h('code', { text: '/name' }), ' to call a skill. Claude, ChatGPT and Gemini can also choose any skill that’s on when its description fits.'),
    ], async (id, el) => {
      if (id === 'add') return addSkill();
      const [action, i] = id.split('-');
      const s = items[+i];
      if (!s) return;
      if (action !== 'toggle') return skillDetail(s);
      el.disabled = true;
      // Switching on sends the version the owner has seen; an unseen import never gets this switch.
      const put = await call('PUT', '/skills/' + encodeURIComponent(s.name), !s.enabled ? { enabled: true, ...(s.version ? { version: s.version } : {}) } : { enabled: false });
      if (put.status === 428) return skillDetail(s).then(() => error('Look at this version before turning it on.'));
      if (put.error) { el.disabled = false; return error(put.error); }
      await skills.load();
      skillList(id);
    });
    if (focus) promptBox.querySelector(`[data-do="${focus}"]`)?.focus();
  }

  skills.subscribe(() => {
    if (promptBox.open && $('#loadingSkills') && !skills.state.loading) skillList();
  });

  // ---- One skill ---------------------------------------------------------------------------------
  // The whole folder is shown: every file with its size and whether it is a script, each one can be opened,
  // and an imported skill can be switched on only from here, with the version that was looked at.
  async function skillDetail(s, open = 0, viewed = new Set([0])) {
    const r = await call('GET', '/skills/' + encodeURIComponent(s.name));
    if (r.error) return failed(r.error);
    const sk = r.data.skill || find(s.name) || s;
    const text = r.data.text || '';
    const manifest = Array.isArray(r.data.manifest) && r.data.manifest.length ? r.data.manifest
      : [{ path: 'SKILL.md', size: new TextEncoder().encode(text).length, script: false }];
    const md = Math.max(0, manifest.findIndex((f) => f.path === 'SKILL.md'));
    // SKILL.md first, then the scripts, clearly marked, then everything else: opening this page is the review.
    const rest = manifest.filter((_, i) => i !== md);
    const files = [manifest[md], ...rest.filter((f) => f.script), ...rest.filter((f) => !f.script)];
    let body = text;
    if (open > 0) {
      const f = await call('GET', '/skills/' + encodeURIComponent(sk.name) + '/file?' + new URLSearchParams({ path: files[open].path }));
      body = f.error ? f.error : typeof f.data.text === 'string' ? f.data.text : `Not text (${ctx.dom.bytes(f.data.size ?? files[open].size)}), so it is not shown. Download the skill to look at it.`;
    }
    viewed.add(open);
    const review = needsReview(sk);
    const imported = sk.source && sk.source !== 'written here';
    const warning = sk.problem ? sk.problem : imported && !sk.enabled ? 'Review the instructions and files before turning this skill on.' : '';
    const turnOn = skPrimary('enable', 'Turn on');
    skillPage('/' + sk.name, [
      h('div', { class: 'scope row' }, h('b', { text: ctx.categoryName() }), canUse(sk) ? 'On' : 'Off', sk.problem || review ? null : toggle(sk, 'toggle')),
      h('div', { class: 'skillInfo' }, skillMeta(sk)),
      warning ? h('p', { class: 'skillWarn', role: 'status', text: warning }) : null,
      h('div', { class: 'folderHead row' }, icon('folder', 17), `${files.length} file${files.length === 1 ? '' : 's'}`, h('div', { class: 'space' }), button('edit', 'Edit', 'edit', 'plain')),
      h('div', { class: 'skillFolder' }, h('div', { class: 'skillPaths' }, files.map((f, i) => h('button', {
          'data-do': 'file-' + i, 'aria-controls': 'skillPreview', 'aria-pressed': String(i === open), title: viewed.has(i) ? 'Opened' : 'Not opened yet' },
        icon(f.script ? 'codefile' : 'text', 15), h('span', { class: 'path', text: f.path }),
        f.script && h('strong', { text: 'Script' }), h('small', { text: ctx.dom.bytes(f.size) })))),
        h('pre', { id: 'skillPreview', tabindex: '0', 'aria-label': files[open].path, text: body })),
      sk.hasScripts || files.some((f) => f.script) ? h('p', { class: 'caption', text: sandboxNote }) : null,
      skFoot(button('delete', 'Delete', '', 'plain bad'), isLink(sk.source) ? skButton('update', 'Update', 'restore') : sk.source === 'upload' ? skButton('update', 'Update ZIP', 'restore') : null,
        sk.problem ? null : canUse(sk) ? skPrimary('use', 'Use in chat') : turnOn),
    ], async (id, el) => {
      if (id.startsWith('file-')) {
        await skillDetail(sk, +id.slice(5), viewed);
        promptBox.querySelector('.skillPaths [aria-pressed=true]')?.focus();
        return;
      }
      if (id === 'edit') return editSkill(sk, text);
      if (id === 'delete') return skillPage('Delete /' + sk.name + '?', [h('p', { text: `This removes the folder and all its files from ${ctx.categoryName()} for all three AIs.` }),
        skFoot(skButton('back', 'Cancel'), skPrimary('confirm', 'Delete skill'))], async () => {
        if (await skills.remove(sk.name)) skillList(); else failed('The skill was not deleted.');
      }, () => skillDetail(sk), 'Skill details');
      if (id === 'update') return isLink(sk.source) ? updateFromLink(sk) : zipPage(sk);
      if (id === 'use') { promptBox.close(); ctx.toggleDrawer(false); insertSkill(sk); return; }
      el.disabled = true;
      const on = !sk.enabled;
      const put = await call('PUT', '/skills/' + encodeURIComponent(sk.name), on ? { enabled: true, version: sk.version } : { enabled: false });
      if (put.status === 428 || put.status === 409 && on && review) {
        await skills.load();
        return skillDetail(sk, 0).then(() => error('This skill changed since you opened it. Look at it again before turning it on.'));
      }
      if (put.error) { el.disabled = false; return error(put.error); }
      await skills.load();
      skillDetail(sk, open, viewed);
    }, () => skillList('open-' + list().indexOf(find(sk.name))));
  }

  function updateFromLink(s) {
    skillPage('Update /' + s.name + '?', [h('p', { text: `Replace the folder with the version at ${s.source}?` }),
      h('p', { class: 'skillWarn', text: 'This switches the skill off for all three AIs. Review the new files before turning it back on.' }),
      skFoot(skButton('back', 'Cancel'), skPrimary('confirm', 'Update skill'))], async (id, el) => {
      el.disabled = true;
      const got = await importing({ url: s.source }, null, [s.name]);
      if (got) skillDetail(find(s.name) || s); else el.disabled = false;
    }, () => skillDetail(s), 'Skill details');
  }

  // ---- Writing and editing -----------------------------------------------------------------------
  /** SKILL.md as front matter (name, description and any other lines) and the instructions. */
  function parse(text) {
    const m = String(text || '').replace(/\r\n?/g, '\n').match(/^---\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
    if (!m) return { other: [], body: String(text || '').trim() };
    const other = m[1].split('\n').filter((l) => !/^(name|description):/.test(l));
    return { other, body: m[2].trim() };
  }
  const compose = (name, description, other, body) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${other.length ? other.join('\n') + '\n' : ''}---\n\n${body}\n`;

  function editSkill(s, text) {
    const parsed = s ? parse(text) : { other: [], body: '' };
    const back = () => (s ? skillDetail(s) : skillList());
    const fields = [h('label', {}, 'Name', h('input', { id: 'skName', maxlength: '64', placeholder: 'patch-notes', autocapitalize: 'off', spellcheck: 'false', value: s ? s.name : '', readOnly: !!s })),
      h('label', {}, 'Description', h('input', { id: 'skDesc', placeholder: 'When should an AI use this skill?', value: s ? s.description : '' })),
      h('label', {}, 'Instructions · Markdown', h('textarea', { id: 'skText', placeholder: 'Describe the steps to follow…', value: parsed.body })),
      skFoot(skButton('back', 'Cancel'), skPrimary('save', s ? 'Save changes' : 'Create skill'))];
    async function act(id, el) {
      if (id !== 'save') return;
      const name = $('#skName').value.trim(), description = $('#skDesc').value.trim(), body = $('#skText').value.trim();
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64 || name === 'import') return error('Use lowercase letters, numbers and single hyphens, like patch-notes.');
      if (!description || !body) return error('Add a description and instructions.');
      if (!s && find(name)) return error('That name is already in use in this tab.');
      el.disabled = true;
      let saved = null;
      try { saved = await skills.create(name, compose(name, description, parsed.other, body)); } catch (e) { el.disabled = false; return error(e.message); }
      el.disabled = false;
      if (!saved) return failed('The skill was not saved.');
      original = signature();
      skillDetail(saved);
    }
    if (s) skillPage('Edit SKILL.md', fields, act, back, 'Skill details');
    else addSkillPage(0, fields, act);
    // Keep the editor in place while confirming a navigation away from unsaved work.
    const signature = () => JSON.stringify(all('#prompt input,#prompt textarea').map((el) => el.value));
    let original = signature();
    const handle = promptBox.onclick;
    let leave;
    function check(next) {
      if (signature() === original) return next();
      leave = next;
      const p = $('#problem');
      p.replaceChildren('Discard your unsaved skill edits?', skFoot(skButton('stay', 'Keep editing'), skPrimary('discard', 'Discard')));
      p.querySelector('button').focus();
    }
    promptBox.oncancel = (e) => { e.preventDefault(); check(() => promptBox.close()); };
    promptBox.onclick = (e) => {
      const id = e.target.closest('button')?.dataset.do;
      if (id === 'stay') { $('#problem').replaceChildren(); $('#skText').focus(); return; }
      if (id === 'discard') { promptBox.oncancel = null; return leave(); }
      const b = promptBox.getBoundingClientRect();
      const outside = e.target === promptBox && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom);
      if (id === 'tab-0') return;
      if (outside || id === 'back' || id === 'cancel' || id?.startsWith('tab-')) check(() => { promptBox.oncancel = null; handle(e); });
      else handle(e);
    };
  }

  // ---- Adding ------------------------------------------------------------------------------------
  function addSkillPage(tab, body, act) {
    skillPage('Add skill', [shared(), h('div', { class: 'methods' }, ['Write', 'GitHub', 'ZIP file'].map((m, i) => h('button', { 'data-do': 'tab-' + i, 'aria-pressed': String(i === tab), text: m }))), body],
      (id, el) => (id.startsWith('tab-') ? addSkill(+id.slice(4)) : act(id, el)), () => skillList());
  }

  /**
   * An import, as the contract has it: nothing is replaced unless named. A name that already
   * exists comes back as a conflict; the owner chooses what to replace, and the old one goes to the trash.
   * Resolves to the skills that arrived, or null.
   */
  async function importing(json, zip, replace = []) {
    const before = new Map(list().map((s) => [s.name, s.updatedAt]));
    const r = zip ? await call('POST', '/skills/import' + (replace.length ? '?' + new URLSearchParams({ replace: replace.join(',') }) : ''), undefined, zip)
      : await call('POST', '/skills/import', { ...json, ...(replace.length ? { replace } : {}) });
    if (r.status === 409 && r.conflicts && r.conflicts.length) return chooseReplace(r.conflicts, json, zip, replace);
    if (r.error) { error(r.error); return null; }
    await skills.load();
    return list().filter((s) => !before.has(s.name) || before.get(s.name) !== s.updatedAt);
  }

  function chooseReplace(conflicts, json, zip, replace) {
    return new Promise((resolve) => {
      // The server returns only outstanding conflicts on a second pass. Keep every
      // previously chosen replacement visible and editable until the import succeeds.
      const names = [...new Set([...replace, ...conflicts])];
      const rows = names.map((name, i) => {
        const old = find(name) || { name, description: '', source: null, hasScripts: false };
        return h('label', { class: 'row skillRow' }, h('input', { type: 'checkbox', value: String(i), checked: replace.includes(name), 'aria-label': 'Replace /' + name }),
          h('span', { class: 'skillInfo' }, skillName(old), old.description, skillMeta(old)));
      });
      skillPage('Replace existing skills?', [h('p', { class: 'caption', text: `These skills already exist in ${ctx.categoryName()}. Replaced versions go to Trash. The import needs approval for every conflict.` }),
        replace.length ? h('p', { class: 'skillWarn', role: 'status', text: 'Nothing has changed yet. Review the remaining names or cancel the import.' }) : null,
        rows, skFoot(skButton('back', 'Cancel'), skPrimary('import', 'Replace selected'))], async (id, el) => {
        if (id !== 'import') return;
        const chosen = all('#prompt input:checked').map((b) => names[+b.value]);
        if (!chosen.length) return error('Choose at least one skill to replace, or cancel.');
        el.disabled = true;
        resolve(await importing(json, zip, chosen));
      }, () => { resolve(null); skillList(); }, 'Skills');
      const boxes = all('#prompt input[type=checkbox]'), submit = $('#prompt [data-do=import]');
      const count = () => {
        const n = boxes.filter((b) => b.checked).length;
        submit.disabled = !n;
        submit.textContent = 'Replace ' + n + ' of ' + boxes.length;
      };
      boxes.forEach((b) => { b.onchange = count; });
      count();
    });
  }

  function addSkill(tab = 0) {
    if (!tab) return editSkill(null, '');
    if (tab === 2) return zipPage();
    addSkillPage(1, h('form', {}, h('label', {}, 'Public GitHub link', h('input', { id: 'skLink', type: 'url', required: true, placeholder: 'https://github.com/owner/repo' })),
      skFoot(h('button', { type: 'submit', class: 'primary', text: 'Find skills' }))), async () => {
      let url;
      try { url = new URL($('#skLink').value.trim()); } catch { /* below */ }
      if (!url || url.origin !== 'https://github.com' || url.username || url.password || !/^\/[\w-]+\/[\w.-]+(\/.*)?$/.test(url.pathname)) return error('Enter a public https://github.com/owner/repository link.');
      const submit = promptBox.querySelector('[type=submit]');
      submit.disabled = true;
      const got = await importing({ url: url.origin + url.pathname.replace(/\/$/, '') }, null);
      if (submit.isConnected) submit.disabled = false;
      if (!got) return;
      got.length === 1 ? skillDetail(got[0]) : skillList();
    });
  }

  function zipPage(s) {
    const body = [h('label', {}, 'Skill folder (.zip)', h('input', { id: 'skZip', type: 'file', accept: '.zip,application/zip' })),
      h('p', { class: 'caption', text: 'Include SKILL.md with a name, description and Markdown instructions.' }),
      skFoot(skPrimary('read', 'Read ZIP', 'upload'))];
    async function act(id, el) {
      if (id !== 'read') return;
      const field = $('#skZip');
      if (!field.files.length) return error('Choose a ZIP file first.');
      el.disabled = true;
      if (field.files[0].size > 50 * 1024 * 1024) { el.disabled = false; return error('A skill zip can be at most 50 MB.'); }
      const got = await importing(null, field.files[0], s ? [s.name] : []);
      if (el.isConnected) el.disabled = false;
      if (!got || !promptBox.open) return;
      if (s && !got.some((x) => x.name === s.name) && got.length) return skillDetail(got[0]);
      got.length === 1 ? skillDetail(got[0]) : s ? skillDetail(find(s.name) || s) : skillList();
    }
    if (s) skillPage('Update from ZIP', body, act, () => skillDetail(s), 'Skill details');
    else addSkillPage(2, body, act);
  }

  // ---- The "/" menu in the composer -------------------------------------------------------------
  function hide() {
    menu.hidden = true;
    slash.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function insertSkill(s) {
    hide();
    input.value = '/' + s.name + ' ' + input.value.replace(/^\s*\/[^\s/]*(?:\s+|$)/, '');
    input.dispatchEvent(new Event('input'));
    hide();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  function showMatches(term) {
    if (term === undefined) term = input.value.match(/^\s*\/([^\s/]*)$/)?.[1];
    if (term === undefined) return hide();
    const matches = list().filter((s) => (term ? s.name.startsWith(term.toLowerCase()) : canUse(s)));
    const manage = h('button', { id: 'manageSkills' }, 'Manage skills ', icon('right', 14));
    manage.onclick = () => skillList();
    menu.replaceChildren(h('div', { class: 'row' }, h('b', { text: 'Skills · ' + ctx.categoryName() }), manage),
      h('div', { id: 'completions' }, matches.length ? matches.map((s) => {
        const b = h('button', { id: 'match' + list().indexOf(s), 'data-index': String(list().indexOf(s)) }, skillName(s), h('span', { class: 'cut', text: reason(s) || s.description }), icon(canUse(s) ? 'enter' : 'right', 16));
        b.onclick = () => { hide(); canUse(s) ? insertSkill(s) : skillDetail(s); };
        return b;
      }) : h('p', { text: term ? 'No matching skill.' : 'No skills are on in this tab.' })));
    menu.hidden = false;
    slash.setAttribute('aria-expanded', 'true');
  }
  function key(e) {
    if (menu.hidden) return false;
    const options = all('#completions button'), i = options.findIndex((o) => o.classList.contains('chosen'));
    if (e.key === 'Escape') { hide(); e.preventDefault(); return true; }
    if (!options.length) {
      if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); $('#manageSkills').focus(); return true; }
      return false;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = options[e.key === 'ArrowDown' ? (i + 1) % options.length : i <= 0 ? options.length - 1 : i - 1];
      options.forEach((o) => o.classList.toggle('chosen', o === next));
      input.setAttribute('aria-activedescendant', next.id);
      next.scrollIntoView({ block: 'nearest' });
      return true;
    }
    if (!e.shiftKey && (e.key === 'Tab' || (e.key === 'Enter' && (i !== -1 || !options.some((o) => '/' + list()[+o.dataset.index].name === input.value.trim().toLowerCase()))))) {
      e.preventDefault();
      options[Math.max(i, 0)].click();
      return true;
    }
    return false;
  }
  slash.onclick = () => { if (menu.hidden) { input.focus(); showMatches(input.value.match(/^\s*\/([^\s/]*)/)?.[1] || ''); } else hide(); };
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !slash.contains(e.target) && input !== e.target) hide(); });
  document.addEventListener('focusin', (e) => { if (!menu.contains(e.target) && !slash.contains(e.target) && input !== e.target) hide(); });
  menu.onkeydown = (e) => { if (e.key === 'Escape') { hide(); input.focus(); } };

  void mini;
  return { list: skillList, showMatches, hide, key };
}
