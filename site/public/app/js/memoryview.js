// Project memory: one dialog with the list, and an editor that takes the list's place. It is read when the
// dialog opens and written only by the owner's own Save, switch or Delete. Entries are text nodes, never
// markdown. Rules and limits: /js/memory.js; requests: /js/client.js.

export default function memoryView(ctx) {
  const { h, fill, icon } = ctx.dom;
  const { client } = ctx;
  const { KINDS, LIMITS, kindOf, same, total, shared, put, without, find, problem, reconcile } = ctx.memory;
  const number = (n) => n.toLocaleString('en-US');

  // The open dialog; a new object each time, so a late answer never reaches a later one.
  let view = null, opener = null;

  const title = h('h2', { id: 'memoryTitle', tabIndex: -1, text: 'Project memory' });
  const meta = h('p', { class: 'memoryMeta' });
  const notice = h('div', { class: 'memoryNotice', role: 'alert' });
  const live = h('span', { class: 'visuallyHidden', role: 'status' });
  const main = h('div', { class: 'memoryMain' });
  const box = h('dialog', { id: 'projectMemory', 'aria-labelledby': 'memoryTitle' },
    h('div', { class: 'memoryHead' }, icon('memory', 20), title,
      h('button', { type: 'button', class: 'icon', title: 'Close', 'aria-label': 'Close project memory', onclick: exit }, icon('close'))),
    meta, notice, main,
    h('p', { class: 'memoryHelp', text: 'Keep passwords and API keys out of memory. Earlier chats may retain shared entries.' }), live);
  document.body.append(box);

  const btn = (text, onclick, cls = 'secondary', symbol) => h('button', { type: 'button', class: cls, onclick }, symbol && icon(symbol, 16), text);
  const say = (text) => { live.textContent = text || ''; };
  const notify = (text, ...actions) => { fill(notice, text && [icon('alert', 16), h('span', { text }), actions]); };
  const excerpt = (text) => (text.length > 60 ? text.slice(0, 60).trimEnd() + '…' : text);
  const holdFocus = () => { if (!box.contains(document.activeElement)) title.focus(); };
  // In a short window the whole dialog scrolls (app.css) and focusing a control can leave the notice above
  // the visible part. Elsewhere the dialog itself never scrolls and this does nothing.
  const showNotice = () => { box.scrollTop = 0; };

  function drawMeta() {
    const list = view.memory?.entries;
    fill(meta, h('span', { class: 'cut', title: view.project, text: view.project }),
      list && h('span', { text: `· ${shared(list)} shared / ${list.length} saved` }));
  }

  // ---- Opening and closing -------------------------------------------------------------------------
  function open(project, from) {
    if (!project || box.open) return;
    opener = from || document.activeElement;
    view = { project, category: client.state.category, memory: null, query: '', scroll: 0, boxScroll: 0, pending: false, dirty: () => false, escape: finish };
    drawMeta();
    box.showModal();
    title.focus();
    return load();
  }
  function finish() {
    view = null;
    if (box.open) box.close();
    fill(main);
    notify();
    say();
    const back = opener;
    opener = null;
    setTimeout(() => {
      if (view || (document.activeElement && document.activeElement !== document.body)) return;
      if (back && back.isConnected && !back.closest('[inert],[hidden]')) back.focus({ preventScroll: true });
      else ctx.focusFallback();
    });
  }
  function exit() {
    if (!view) return;
    if (view.pending) say('Still working. Wait a moment.');
    else if (view.dirty()) view.confirm(finish);
    else finish();
  }
  function escape() {
    if (view?.pending) say('Still working. Wait a moment.');
    else view?.escape();
  }
  // Escape is handled as a key: browsers close a dialog on a second Escape without asking the page. It
  // stops here, or the page behind would act on it once the dialog is gone.
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    escape();
  });
  box.addEventListener('cancel', (e) => { e.preventDefault(); escape(); });   // a phone's back gesture
  box.addEventListener('close', () => {
    if (!view || box.open) return;
    if (view.pending || view.dirty()) box.showModal();                         // closed without asking: keep the draft
    else finish();
  });
  const inHand = () => !!view && (view.pending || view.dirty());
  client.addBusyCheck(inHand);                                                 // no silent sign-in round trip now
  window.addEventListener('beforeunload', (e) => { if (inHand()) e.preventDefault(); });

  // ---- Requests ------------------------------------------------------------------------------------
  async function load() {
    const mine = view;
    notify();
    say('Loading memory…');
    fill(main, h('p', { class: 'memoryState loading', text: 'Loading memory…' }));
    let memory, error;
    try { memory = await client.loadMemory(mine.project); } catch (e) { error = e; }
    if (view !== mine) return;
    if (error) {
      fill(main, h('p', { class: 'memoryState', text: 'Memory could not be loaded.' }));
      trouble(error, load);
      return holdFocus();
    }
    if (!memory || memory.category !== mine.category) return finish();
    mine.memory = memory;
    list();
  }

  function hold(on) {
    view.pending = on;
    main.inert = on;
    main.setAttribute('aria-busy', String(on));
  }

  /** One write. The control that started it says so, and nothing else can be used until it ends. */
  async function write(entries, control, label, done, retry) {
    const mine = view;
    if (!mine || mine.pending) return;
    const words = control.querySelector('span') || control, before = words.textContent;
    let memory, error;
    hold(true);
    notify();
    say(label);
    words.textContent = label;
    try { memory = await client.saveMemory(mine.memory, entries); } catch (e) { error = e; }
    if (view !== mine) return;
    hold(false);
    words.textContent = before;
    if (error) {
      say();
      trouble(error, retry);
      if (control.isConnected) control.focus();
      holdFocus();
      return showNotice();
    }
    if (!memory) return finish();
    mine.memory = memory;
    drawMeta();
    done();
  }

  /** Reads the latest version after a conflict. The editor keeps its text and decides what follows. */
  async function refresh() {
    const mine = view;
    if (!mine || mine.pending) return;
    let memory, error;
    hold(true);
    notify();
    say('Loading the latest version…');
    try { memory = await client.loadMemory(mine.project); } catch (e) { error = e; }
    if (view !== mine) return;
    hold(false);
    say();
    if (error) trouble(error, refresh);
    else if (!memory || memory.category !== mine.category) notify('The open tab changed. Copy your text, then open memory again.');
    else {
      mine.memory = memory;
      drawMeta();
      mine.refreshed();
    }
    holdFocus();
    if (notice.textContent) showNotice();
  }

  function trouble(e, retry) {
    const kept = view.dirty() ? ' Your text is still here.' : '';
    const again = retry && btn('Try again', () => retry());
    if (e.code === 'stale_memory') notify('This memory was changed somewhere else, so nothing was saved.' + kept, btn('Load latest', refresh));
    else if (e.code === 'signed_out') notify('You’re signed out.' + kept, btn('Sign in again', () => ctx.settings.reauthenticate()), again);
    else if (e.status === 404) notify('This project was renamed or removed.' + kept + ' Open memory again from the project.');
    else notify(e.message + kept, (!e.status || e.status === 429 || e.status >= 500) && again);
  }

  // ---- The list ------------------------------------------------------------------------------------
  const keepScroll = () => { if (view.rows?.isConnected) { view.scroll = view.rows.scrollTop; view.boxScroll = box.scrollTop; } };

  /** id and part: the entry and its control ('edit' or 'toggle') that takes the focus. */
  function list(id, message, part = 'edit') {
    const mine = view, { entries } = mine.memory;
    keepScroll();
    Object.assign(mine, { dirty: () => false, escape: finish, refreshed: () => list(null, 'Latest memory loaded.') });
    notify();
    say(message);
    drawMeta();
    const intro = h('p', { class: 'memoryIntro', text: 'Shared entries go to all AIs when you send your next message.' });

    if (!entries.length) {
      const add = btn('Add entry', () => edit(), 'primary', 'add'), k = kindOf('decision');
      mine.rows = null;
      fill(main, intro, h('div', { class: 'memoryEmpty' }, h('strong', { text: 'Nothing saved yet' }),
        h('p', { text: 'Save what every AI here should know, so you only have to say it once.' }),
        h('div', { class: 'memoryExample' }, h('span', { class: 'memoryKind' }, icon(k.icon, 15), k.label), h('p', { text: k.example })), add));
      add.focus();
      return;
    }

    if (id && !find(entries, mine.query).some((e) => e.id === id)) mine.query = '';
    const full = entries.length >= LIMITS.entries;
    const controls = new Map();
    const rows = mine.rows = h('div', { class: 'memoryRows' });
    const search = h('input', { type: 'search', 'aria-label': 'Search memory', placeholder: 'Search memory', autocomplete: 'off', value: mine.query,
      oninput: () => { mine.query = search.value; draw(); const n = find(entries, mine.query).length; say(n === 1 ? '1 entry' : n + ' entries'); } });
    const clear = () => { mine.query = search.value = ''; draw(); search.focus(); };
    mine.escape = () => (mine.query ? clear() : finish());

    function row(e) {
      const k = kindOf(e.kind);
      const control = h('button', { type: 'button', class: 'toggle', role: 'switch', 'aria-checked': String(e.enabled), 'aria-label': 'Shared: ' + excerpt(e.text), onclick: flip },
        h('span', { text: e.enabled ? 'Shared' : 'Paused' }), h('i'));
      function flip() {
        return write(put(entries, { ...e, enabled: !e.enabled }), control, 'Saving…',
          () => list(e.id, e.enabled ? 'Entry paused.' : 'Entry shared.', 'toggle'), flip);
      }
      const change = h('button', { type: 'button', class: 'icon', title: 'Edit', 'aria-label': 'Edit: ' + excerpt(e.text), onclick: () => edit(e) }, icon('edit', 16));
      controls.set(e.id, { toggle: control, edit: change });
      return h('li', { class: e.enabled ? 'memoryRow' : 'memoryRow paused' },
        h('div', { class: 'memoryRowHead' }, h('span', { class: 'memoryKind' }, icon(k.icon, 15), k.label), control, change),
        h('p', { class: 'memoryText', text: e.text }));
    }
    function draw() {
      const found = find(entries, mine.query);
      controls.clear();
      fill(rows, found.length ? h('ul', { role: 'list' }, found.map(row))
        : h('div', { class: 'memoryState' }, h('p', { text: `No entries match “${mine.query.trim()}”.` }), btn('Clear search', clear)));
    }
    draw();
    const add = btn('Add entry', () => edit(), 'secondary', 'add');
    add.disabled = full;
    fill(main, intro, h('div', { class: 'memoryTools' }, h('label', { class: 'search' }, icon('search', 16), search), add),
      full && h('p', { class: 'memoryIntro', text: `${LIMITS.entries} of ${LIMITS.entries} entries used. Delete one to add another.` }), rows);
    rows.scrollTop = mine.scroll;
    box.scrollTop = mine.boxScroll;
    (controls.get(id)?.[part] || title).focus();
  }

  // ---- The editor ----------------------------------------------------------------------------------
  function edit(entry) {
    const mine = view;
    keepScroll();
    notify();
    say();
    const id = entry ? entry.id : crypto.randomUUID();   // fixed now: a repeated save is the same entry
    let base = entry || null;                             // the saved version this draft started from
    let kind = base ? base.kind : 'instruction', enabled = base ? base.enabled : true;
    let asking = false, deleting = false, saveLabel = 'Save entry';

    const example = h('p', { id: 'memoryExample', class: 'memoryHint' });
    const counter = h('p', { id: 'memoryCount', class: 'memoryHint' });
    const field = h('textarea', { id: 'memoryText', rows: 5, value: base ? base.text : '', 'aria-describedby': 'memoryExample memoryCount', oninput: measure });
    const draft = () => ({ id, kind, text: field.value.trim(), enabled });
    function measure() {
      const n = field.value.trim().length, used = total(without(mine.memory.entries, id)) + n;
      fill(counter, h('span', { text: `${number(n)} / ${number(LIMITS.text)} characters` }), h('span', { text: `${number(used)} / ${number(LIMITS.total)} in this project` }));
      counter.className = n > LIMITS.text || used > LIMITS.total ? 'memoryHint over' : 'memoryHint';
      field.removeAttribute('aria-invalid');
    }
    const radios = KINDS.map((k) => h('input', { type: 'radio', name: 'memoryKind', value: k.id, onchange: () => { kind = k.id; paint(); } }));
    const status = h('small', { id: 'memorySharing' });
    const sharing = h('button', { type: 'button', class: 'toggle memoryShare', role: 'switch', 'aria-label': 'Share with every AI in this project', 'aria-describedby': 'memorySharing',
      onclick: () => { enabled = !enabled; paint(); } }, h('span', {}, h('strong', { text: 'Share with every AI in this project' }), status), h('i'));
    function paint() {
      KINDS.forEach((k, i) => { radios[i].checked = k.id === kind; });
      example.textContent = 'Example: ' + kindOf(kind).example;
      sharing.setAttribute('aria-checked', String(enabled));
      status.textContent = enabled ? 'Shared from your next message.' : 'Paused. Only you can see this entry here.';
    }

    // The version saved elsewhere meanwhile, shown before the draft may replace it.
    const other = h('section', { class: 'memoryOther', 'aria-label': 'Latest saved version', hidden: true });
    function showOther(latest) {
      const k = kindOf(latest.kind);
      fill(other, h('div', { class: 'memoryRowHead' }, h('strong', { text: 'Latest saved version' }), h('small', { text: k.label + ' · ' + (latest.enabled ? 'Shared' : 'Paused') })),
        h('p', { class: 'memoryText', text: latest.text }), btn('Use this version', () => {
          ({ kind, enabled } = latest);
          field.value = latest.text;
          hideOther();
          notify();
          paint();
          measure();
          actions();
          field.focus();
        }));
      other.hidden = false;
      saveLabel = 'Replace with my version';
    }
    function hideOther() { other.hidden = true; saveLabel = 'Save entry'; }

    const foot = h('div', { class: 'memoryFoot' });
    let save;
    function actions() {
      asking = deleting = false;
      save = h('button', { type: 'submit', class: 'primary', text: saveLabel });
      const remove = base && btn('Delete', () => {
        const go = btn('Delete entry', run, 'memoryDelete');
        function run() {
          deleting = true;
          return write(without(mine.memory.entries, id), go, 'Deleting…', () => list(null, 'Entry deleted.'), run);
        }
        ask('Delete this entry? It won’t be shared from your next message.', 'Keep entry', go, () => remove);
      }, 'plain memoryDanger', 'trash');
      foot.className = other.hidden ? 'memoryFoot' : 'memoryFoot replacing';
      fill(foot, remove, h('span', { class: 'space' }), btn('Cancel', leave, 'plain'), save);
      return remove;
    }
    /** A question in place of the buttons. No is focused first; Escape means no. */
    function ask(text, no, go, back) {
      asking = true;
      const stay = btn(no, () => { const remove = actions(); (back ? remove : field)?.focus(); });
      stay.setAttribute('aria-describedby', 'memoryAsk');
      fill(foot, h('p', { id: 'memoryAsk', text }), stay, go);
      stay.focus();
    }
    const confirm = (next) => ask('Discard your unsaved changes?', 'Keep editing', btn('Discard', next, 'memoryDelete'));
    const toList = () => list(base && base.id);
    function leave() { if (mine.dirty()) confirm(toList); else toList(); }

    async function submit() {
      if (mine.pending || asking) return;
      const next = draft(), { entries } = mine.memory;
      if (same(base, next)) return toList();
      const wrong = problem(entries, next);
      if (wrong) {
        notify(wrong);
        field.setAttribute('aria-invalid', 'true');
        field.focus();
        return showNotice();
      }
      return write(put(entries, next), save, 'Saving…', () => list(id, 'Entry saved.'), submit);
    }

    Object.assign(mine, {
      confirm,
      dirty: () => (base ? !same(base, draft()) : !!field.value.trim()),
      escape: () => { if (asking) { actions(); field.focus(); } else leave(); },
      refreshed() {
        const latest = mine.memory.entries.find((e) => e.id === id);
        if (deleting && !latest) return list(null, 'Entry deleted.');
        const wasDeleting = deleting;
        const outcome = wasDeleting && same(base, latest) ? 'kept' : reconcile(base, draft(), latest);
        if (outcome === 'saved' && !wasDeleting) return list(id, 'Entry saved.');
        base = latest || null;
        if (outcome === 'changed') {
          showOther(latest);
          notify('This entry was edited somewhere else. Compare it with yours before you save or delete.');
        } else {
          hideOther();
          notify(outcome === 'removed' ? 'This entry was deleted somewhere else. Your text is still here; saving adds it again.'
            : wasDeleting ? 'Latest memory loaded. You can delete this entry now.' : 'Latest memory loaded. Your text is still here and not saved yet.');
        }
        measure();
        actions();
        (outcome === 'changed' ? field : save).focus();
      },
    });

    paint();
    measure();
    actions();
    fill(main, h('form', { class: 'memoryForm', onsubmit: (e) => { e.preventDefault(); return submit(); } },
      h('div', { class: 'memoryFields' },
        h('div', { class: 'memoryBack' }, btn('Back', leave, 'plain', 'back'), h('h3', { text: base ? 'Edit entry' : 'Add entry' })),
        other,
        h('fieldset', { class: 'memoryKinds' }, h('legend', { text: 'Category' }), KINDS.map((k, i) => h('label', {}, radios[i], k.label))),
        h('label', { for: 'memoryText', class: 'memoryLabel', text: 'What should be remembered?' }), field, counter, example, sharing),
      foot));
    box.scrollTop = 0;
    field.focus();
  }

  return { open };
}
