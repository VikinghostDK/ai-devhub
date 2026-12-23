// The file manager, as in the design: projects and conversation folders, a folder view with sorting and
// search, upload of files and folders, download (folders as ZIP), rename, move, copy, trash and restore, and
// the "read only while an AI writes" lock. Looking at a file and editing it: fileviewer.js. Logic: /js/files.js.

const { default: fileViewer, kind, download: downloadOf } = await import('./fileviewer.js' + new URL(import.meta.url).search);

export default function filesView(ctx) {
  const { h, icon, folderMark, fill, $, all, button, mini, timestamp, bytes } = ctx.dom;
  const { client, fm } = ctx;
  const { dialog, form, toast, promptBox } = ctx.ui;
  const storage = $('#storage'), chat = $('#chat'), projects = $('#projects'), query = $('#findFile');

  let cwd = null;             // folder path on screen; null: Trash
  let order = 'name', descending = false;
  let roots = [];             // FsEntry of every project and conversation folder
  let keepBottom = false;
  const viewer = fileViewer(ctx, { fm, editorId: 'editor' });
  const { writer, editable } = viewer;

  const inFiles = () => !storage.hidden;
  const trashMode = () => !cwd;
  const rootOf = (p) => (p ? p.split('/').slice(0, 2).join('/') : null);
  const rootEntry = (p) => roots.find((r) => r.path === rootOf(p)) || null;
  const labelOf = (e) => (e ? (e.path.startsWith('conversations/') && e.path.split('/').length === 2 ? e.label || e.name : e.name) : '');
  const isOwn = (r) => !!r && r.path.startsWith('conversations/');
  const linked = (rootPath) => client.state.conversations.filter((c) => ctx.folderPath(c) === rootPath);
  const folder = (e) => e.kind === 'folder';
  const describe = (e) => (folder(e) ? '' : bytes(e.size));
  const when = (e) => timestamp(e.deletedAt || e.modifiedAt || Date.now());
  function ancestors(p) {
    if (!p) return [];
    const parts = p.split('/');
    const out = [];
    for (let i = 2; i <= parts.length; i++) {
      const path = parts.slice(0, i).join('/');
      out.push({ path, name: i === 2 ? labelOf(rootEntry(path)) || parts[1] : parts[i - 1] });
    }
    return out;
  }
  const pathText = (p) => ancestors(p).map((a) => a.name).join(' / ');

  async function loadRoots() {
    try {
      const r = await client.api('GET', client.categoryPath('/fs?path='));
      roots = r.entries || [];
    } catch { /* the error shows as a toast */ }
    renderProjects();
  }

  // ---- Views -------------------------------------------------------------------------------------
  function switchView(files) {
    if (files && !inFiles()) { const s = $('#scroll'); keepBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 10; }
    storage.hidden = !files;
    chat.hidden = files;
    projects.hidden = !files;
    for (const el of all('#new,#library .search,#list,.usage,.mcp')) el.hidden = files;
    $('#filesTab').setAttribute('aria-current', String(files));
    $('#chatsTab').setAttribute('aria-current', String(!files));
    ctx.toggleDrawer(false);
  }
  function leave() {
    clearPreview();
    if (!inFiles()) return;
    switchView(false);
    if (keepBottom) requestAnimationFrame(() => { const s = $('#scroll'); s.scrollTop = s.scrollHeight; });
  }

  const guard = (next) => viewer.guard(next, preview);

  function navigate(path) {
    guard(async () => {
      clearPreview();
      const before = inFiles() ? rootOf(cwd) : null;
      cwd = path || null;
      query.value = '';
      fm.clearSearch();
      switchView(true);
      renderFiles();
      $('#fileSpace').scrollTop = 0;
      loadRoots();
      void ctx.github.load();
      if (gitProject() && (rootOf(cwd) !== before || !ctx.git.known(gitProject()))) void ctx.git.read(gitProject());
      if (cwd) { if (!fm.state.trash) fm.loadTrash(); await fm.open(cwd); } else await fm.loadTrash();
      renderFiles();
    });
  }

  // ---- Projects, conversation folders and Trash ---------------------------------------------------
  let projectsKey = '';
  function renderProjects(force = false) {
    const own = roots.filter(isOwn), shared = roots.filter((r) => !isOwn(r));
    const key = JSON.stringify([roots.map((r) => [r.path, r.label]), rootOf(cwd), (fm.state.trash || []).length, client.state.conversations.map((c) => [c.id, c.busy, c.project, !!c.projectDetached]), !!ctx.github.state()]);
    if (key === projectsKey && !force) return;
    projectsKey = key;
    const item = (r) => h('button', { 'data-project': r.path, 'aria-current': String(rootOf(cwd) === r.path), title: labelOf(r) },
      isOwn(r) ? icon('folder') : folderMark(19), h('span', { class: 'cut', text: labelOf(r) }),
      h('small', { title: 'Conversations' }, writer(r.path) ? icon('lock', 14) : String(linked(r.path).length)));
    fill(projects, button('project', 'New project', 'add', 'createProject'),
      ctx.github.state() && button('clone', 'Clone from GitHub', 'download', 'cloneProject'), h('h2', { text: 'Projects' }), shared.map(item),
      own.length ? [h('h2', { text: 'Conversation folders' }), own.map(item)] : null,
      h('button', { class: 'trash', 'aria-current': String(trashMode()) }, icon('trash'), 'Trash', h('small', { text: fm.state.trash ? String(fm.state.trash.length) : '' })));
  }
  projects.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.do === 'project') guard(() => nameDialog('project'));
    else if (b.dataset.do === 'clone') guard(() => ctx.github.clone());
    else navigate(b.dataset.project || null);
  };
  $('#linked').onclick = () => guard(() => {
    const r = rootEntry(cwd);
    if (!r) return;
    const items = linked(r.path);
    dialog(labelOf(r), [items.map((c, i) => button(String(i), c.title || 'New conversation', 'chat')), isOwn(r) ? null : [h('hr'), button('new', 'New conversation', 'add')]], async (id) => {
      promptBox.close();
      if (id === 'new') {
        const setup = ctx.models.creation();
        if (setup.mode === 'compare' && setup.participants.length < 2) { toast('Add another AI to use Compare.'); return; }
        if (await client.createConversation({ ...setup, project: r.name })) ctx.goChat();
      } else ctx.leave(async () => { ctx.goChat(); await client.openConversation(items[+id].id); }, items[+id]);
    });
  });

  // Shared memory and Git belong to a project: not to Trash, nor to a conversation's own folder.
  const memoryProject = () => (cwd && cwd.startsWith('projects/') ? cwd.split('/')[1] : null);
  const memoryButton = h('button', { type: 'button', id: 'filesMemory', class: 'plain', hidden: true, 'aria-haspopup': 'dialog',
    onclick: () => ctx.memoryView.open(memoryProject(), memoryButton) }, icon('memory', 16), h('span', { class: 'wide', text: 'Memory' }));
  const gitProject = memoryProject;
  $('#linked').before(memoryButton, ctx.git.button('filesGit', 'plain', () => (inFiles() ? gitProject() : null)));

  // ---- The folder ----------------------------------------------------------------------------------
  function renderFiles() {
    if (!inFiles()) return;
    const r = rootEntry(cwd);
    ctx.filesTitle = cwd ? labelOf(r) || cwd.split('/')[1] : 'Trash';
    const title = $('.paneTitle');
    if (cwd) fill(title, folderMark(), h('h1', { class: 'cut', title: labelOf(r), text: labelOf(r) || cwd.split('/')[1] }), mini('options', 'Project actions', 'more'));
    else fill(title, icon('trash'), h('h1', { text: 'Trash' }));
    const count = cwd ? linked(rootOf(cwd)).length : 0;
    $('#linked').hidden = !cwd;
    memoryButton.hidden = !memoryProject();
    memoryButton.title = memoryProject() ? 'Memory for ' + memoryProject() : '';
    memoryButton.setAttribute('aria-label', memoryButton.title);
    ctx.git.draw();
    fill($('#linked'), icon('chat', 16), String(count), h('span', { class: 'wide', text: 'conversation' + (count === 1 ? '' : 's') }));
    $('#browserPane').hidden = !!viewer.entry();
    $('#inspect').hidden = !viewer.entry();
    $('#create').hidden = $('#upload').hidden = !cwd;
    const trail = $('.trail');
    trail.hidden = !cwd || cwd === rootOf(cwd);
    fill(trail, ancestors(cwd).map((a, i) => [i ? icon('right', 14) : null, button(String(i), a.name, '', 'cut')]));
    query.placeholder = 'Search';
    query.setAttribute('aria-label', cwd ? 'Search files by name in ' + (ancestors(cwd).at(-1) || {}).name : 'Search trash by name');
    if (!viewer.entry()) renderResults();
    updateLock();
  }
  $('.paneTitle').onclick = (e) => { const b = e.target.closest('button'); if (b && cwd) actionMenu(rootEntryOrFake(), b); };
  const rootEntryOrFake = () => rootEntry(cwd) || { name: cwd.split('/')[1], path: rootOf(cwd), kind: 'folder', label: null };
  $('.trail').onclick = (e) => { const b = e.target.closest('button'); if (b) navigate(ancestors(cwd)[+b.dataset.do].path); };

  function updateLock() {
    if (!inFiles()) return;
    const item = cwd && writer(cwd);
    const w = $('#writing');
    const said = viewer.notice(item);
    const key = said ? said.key : '';
    if (w.dataset.key !== key) {
      w.dataset.key = key;
      fill(w, said && h('div', { class: 'lock' }, icon('lock', 16), h('span', { text: said.text }), said.action && button(said.action, said.label, '', 'visit')));
    }
    for (const el of all('#upload,#create,#inspect [data-do="edit"],#inspect [data-do="save"]')) el.disabled = !!item;
    viewer.lock();
    renderProjects();
  }
  $('#writing').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.do === 'reload') { fm.reloadText().then(() => preview(viewer.entry(), true)); return; }
    const item = writer(cwd);
    if (item) ctx.leave(async () => { ctx.goChat(); await client.openConversation(item.id); }, item);
  };

  function fileGlyph(e) {
    const k = kind(e);
    if (folder(e)) return h('span', { class: 'glyph folder' }, folderMark(26));
    if (k === 'image') {
      const img = h('img', { alt: '', loading: 'lazy', src: fm.fileUrl(e.path) });
      img.onerror = () => img.replaceWith(icon('image', 23));
      return h('span', { class: 'glyph image' }, img);
    }
    return h('span', { class: 'glyph ' + k }, icon(k, 23));
  }

  let results = [];
  function renderResults() {
    const box = $('#results');
    const term = query.value.trim().toLowerCase();
    const s = fm.state;
    if (!cwd) results = (s.trash || []).filter((e) => e.name.toLowerCase().includes(term));
    else results = term ? (s.search.entries || []) : s.entries;
    results = [...results].sort((a, b) => Number(folder(b)) - Number(folder(a)) || (descending ? -1 : 1) * (order === 'name' ? a.name.localeCompare(b.name, undefined, { numeric: true })
      : order === 'size' ? a.size - b.size : (a.deletedAt || a.modifiedAt) - (b.deletedAt || b.modifiedAt)));
    const loading = cwd ? (term ? s.search.entries === null : s.loading && !s.entries.length) : s.trash === null;
    if (loading) {
      if (!box.querySelector('.loading')) box.replaceChildren(h('p', { class: 'blank loading', role: 'status',
        text: term ? 'Searching…' : cwd ? 'Loading files…' : 'Loading Trash…' }));
      return;
    }
    if (!results.length) {
      box.replaceChildren(h('div', { class: 'blank' }, term ? icon('search', 36) : cwd ? folderMark(48) : icon('trash', 32),
        h('b', { text: term ? 'No matching names' : cwd ? 'This folder is empty' : 'Trash is empty' }),
        term ? 'Try another file or folder name.' : cwd ? 'Create something here or upload from your device.' : 'Deleted files and folders will appear here.'));
      return;
    }
    const label = (key, name) => button(key, name, order === key ? (descending ? 'down' : 'up') : '', key);
    const focused = box.contains(document.activeElement) ? document.activeElement.closest('[data-pos]')?.dataset.pos : null;
    box.replaceChildren(h('div', { class: 'gridRow labels' }, label('name', 'Name'), label('modified', cwd ? 'Modified' : 'Deleted'), label('size', 'Size')),
      ...results.map((e, i) => {
        const extra = !cwd ? e.from : term ? pathText(e.path.split('/').slice(0, -1).join('/')) : '';
        const inner = [fileGlyph(e), h('span', { class: 'cut' }, h('span', { class: 'cut', text: e.name }), extra ? h('small', { class: 'cut', text: extra }) : null)];
        return h('div', { class: 'gridRow', 'data-pos': String(i) }, cwd ? button('open', inner, '', 'fileName', e.name) : h('div', { class: 'fileName' }, inner),
          h('span', { class: 'modified', text: when(e) }), h('span', { class: 'size', text: describe(e) }),
          cwd ? mini('options', 'Actions for ' + e.name, 'more') : mini('restore', 'Restore ' + e.name, 'restore'));
      }),
      h('div', { class: 'summaryLine', text: `${results.length} ${results.length === 1 ? 'item' : 'items'}${term && cwd ? ' in ' + (ancestors(cwd).at(-1) || {}).name : ''}${term && s.search.truncated ? ' · more not shown' : ''}` }));
    if (focused !== null && focused !== undefined) box.querySelector(`[data-pos="${focused}"] button`)?.focus({ preventScroll: true });
  }
  query.addEventListener('input', () => { if (cwd) fm.search(query.value.trim()); renderResults(); });
  $('#results').onclick = (e) => {
    const b = e.target.closest('button') || e.target.closest('[data-pos]')?.querySelector('button.fileName');
    if (!b) return;
    const key = b.dataset.do;
    if (b.closest('.labels')) { descending = key === order ? !descending : key === 'modified'; order = key; renderResults(); $('.labels .' + order).focus(); return; }
    const n = results[+b.closest('[data-pos]').dataset.pos];
    if (!n) return;
    if (key === 'open') folder(n) ? navigate(n.path) : preview(n);
    if (key === 'options') actionMenu(n, b);
    if (key === 'restore') restore(n);
  };
  $('#results').oncontextmenu = (e) => {
    const row = e.target.closest('[data-pos]');
    if (!row || !cwd) return;
    e.preventDefault();
    actionMenu(results[+row.dataset.pos], { getBoundingClientRect: () => ({ right: e.clientX + 180, top: e.clientY, bottom: e.clientY }) });
  };

  // ---- Actions -------------------------------------------------------------------------------------
  function locked(p) {
    if (!p || !writer(p)) return false;
    toast('AI is writing in ' + labelOf(rootEntry(p)) + '. Try again when it finishes.');
    return true;
  }
  const isRoot = (e) => e.path === rootOf(e.path);

  function actionMenu(n, anchor) {
    const frozen = !!writer(n.path);
    const root = isRoot(n);
    const used = root && linked(n.path).length;
    const action = (id, label, symbol, disabled = false) => h('button', { type: 'button', class: id === 'trash' ? 'choice danger' : 'choice', 'data-do': id, disabled }, icon(symbol), label);
    dialog(labelOf(n) || n.name, [
      editable(n) ? action('edit', 'Edit text', 'edit', frozen || viewer.editing()) : null,
      action('download', folder(n) ? 'Download ZIP' : 'Download', 'download'), h('hr'),
      action('rename', 'Rename', 'edit', frozen || viewer.editing() || (root && isOwn(n))), root ? null : action('move', 'Move to…', 'move', frozen || viewer.editing()),
      action('copy', 'Copy to…', 'copy'), h('hr'), action('trash', 'Move to trash', 'trash', frozen || !!used || viewer.editing() || (root && isOwn(n))),
      used ? h('p', { class: 'muted', text: 'Linked conversations need this folder.' }) : null,
    ], (id) => {
      promptBox.close();
      if (id === 'download') download(n);
      if (id === 'rename') nameDialog('rename', n);
      if (id === 'move' || id === 'copy') destination(n, id);
      if (id === 'trash') trash(n);
      if (id === 'edit') preview(n, true);
    }, anchor);
  }

  const valid = (name) => name && name !== '.' && name !== '..' && !/[\\/\x00-\x1f]/.test(name);
  const lastError = (fallback) => (fm.state.error ? fm.state.error.message : client.state.error ? client.state.error.message : fallback);

  function nameDialog(action, n) {
    const title = { rename: 'Rename', file: 'New file', folder: 'New folder', project: 'New project' }[action];
    form(title, [h('label', { for: 'entryName', text: 'Name' }), h('input', { id: 'entryName', required: true, maxlength: '200', autocomplete: 'off', value: n ? n.name : action === 'file' ? 'Untitled.txt' : '' })],
      n ? 'Rename' : 'Create', async () => {
        const name = $('#entryName').value.trim();
        if (!valid(name)) return 'Enter a name without slashes.';
        if (writer(n ? n.path : cwd)) return 'AI is writing here. Try again when it finishes.';
        if (action === 'project') {
          const p = await client.createProject(name);
          if (!p) return lastError('The project could not be made.');
          navigate('projects/' + p.name);
          return;
        }
        if (n) {
          if (isRoot(n)) {
            const p = await fm.renameProject(n.name, name);
            if (!p) return lastError('The project was not renamed.');
            cwd = 'projects/' + p.name + cwd.slice(rootOf(cwd).length);
            await loadRoots();
            await fm.open(cwd);
            renderFiles();
            return;
          }
          if (!(await fm.rename(n.path, name))) return lastError('This name is already in use.');
          if (viewer.entry()?.path === n.path) clearPreview();
          renderFiles();
          return;
        }
        query.value = '';
        fm.clearSearch();
        if (action === 'folder') { if (!(await fm.makeFolder(name))) return lastError('This name is already in use.'); renderFiles(); return; }
        // A new text file: an empty upload (never overwrites), then the editor.
        let made;
        try {
          made = await client.api('POST', client.categoryPath('/fs/upload?' + new URLSearchParams({ path: cwd })), undefined,
            { raw: new Blob([]), headers: { 'X-Filename': encodeURIComponent(name), 'Content-Type': 'text/plain' } });
        } catch (e) { return e.message; }
        await fm.refresh();
        const entry = fm.state.entries.find((x) => x.path === made.path) || made;
        preview(entry, true);
      });
    const field = $('#entryName');
    const dot = field.value.lastIndexOf('.');
    field.setSelectionRange(0, dot > 0 && !(n && folder(n)) ? dot : field.value.length);
  }

  async function folders(path) {
    try { return ((await client.api('GET', client.categoryPath('/fs?' + new URLSearchParams({ path: path || '' })))).entries || []).filter(folder); } catch { return []; }
  }

  function destination(n, action) {
    const moving = action === 'move', verb = moving ? 'Move' : 'Copy';
    let target = n.path.split('/').slice(0, -1).join('/');
    if (target === 'projects' || target === 'conversations') target = '';
    let dirs = [];
    async function draw() {
      dirs = await folders(target);
      const inside = target === n.path || target.startsWith(n.path + '/');
      const parent = n.path.split('/').slice(0, -1).join('/');
      const invalid = inside || (moving && parent === target) || !target || !!writer(target);
      const box = $('#destination');
      if (!box) return;
      fill(box, h('p', { text: target ? pathText(target) : ctx.categoryName() }),
        h('div', { id: 'destinations' }, target ? button('up', target === rootOf(target) ? 'All projects' : 'Parent folder', 'back') : null,
          dirs.map((d, i) => { const b = button(String(i), labelOf(d), 'folder'); b.disabled = d.path === n.path; return b; })),
        writer(target) ? h('p', { text: 'Read only while AI writes here.' }) : null,
        h('div', { class: 'fileActions' }, button('cancel', 'Cancel', '', 'plain'), h('button', { class: 'primary', 'data-do': 'place', disabled: invalid, text: verb + ' here' })));
    }
    dialog(verb + ' “' + n.name + '”', h('div', { id: 'destination' }), async (id, el) => {
      if (id !== 'place') {
        target = id === 'up' ? (target === rootOf(target) ? '' : target.split('/').slice(0, -1).join('/')) : dirs[+id].path;
        await draw();
        $('#problem').textContent = '';
        return;
      }
      if (!target || writer(target) || (moving && writer(n.path))) return;
      el.disabled = true;
      const ok = moving ? await fm.move([n.path], target) : await fm.copy([n.path], target);
      if (!ok) { el.disabled = false; $('#problem').textContent = moving && fm.state.error && fm.state.error.status === 409 ? 'That name is in use here. Rename the item first.' : lastError('That did not work.'); return; }
      promptBox.close();
      if (moving && viewer.entry()) clearPreview();
      renderFiles();
      toast((moving ? 'Moved' : 'Copied') + ' to ' + pathText(target));
    });
    draw();
  }

  function trash(n) {
    form('Move to trash?', h('p', { text: `You can restore “${n.name}”${folder(n) ? ' and its contents' : ''} from Trash.` }), 'Move to trash', async () => {
      if (writer(n.path)) return 'AI is writing in this project.';
      if (isRoot(n) && linked(n.path).length) return 'This folder has linked conversations.';
      const ok = isRoot(n) ? await fm.deleteProject(n.name) : await fm.trash([n.path]);
      if (!ok) return lastError('It could not be moved to the trash.');
      fm.loadTrash();
      if (isRoot(n)) await client.refreshProjectLinks();
      if (isRoot(n)) navigate(ctx.folderPath(ctx.current()) || null);
      else { clearPreview(); renderFiles(); }
      toast('Moved to trash');
    });
  }

  async function restore(n) {
    if (!(await fm.restore([n.id]))) { toast(lastError('Restore the parent folder first.')); return; }
    loadRoots();
    client.refreshProjectLinks();   // a restored project takes its conversations back
    renderFiles();
    toast('Restored ' + n.name);
  }

  const download = (n) => downloadOf(ctx, fm, n);

  $('#create').onclick = (e) => dialog('New', [button('folder', 'New folder', 'folder'), button('file', 'New file', 'text')], (id) => nameDialog(id), e.currentTarget);
  $('#upload').onclick = (e) => dialog('Upload', [button('Files', 'Upload files', 'text'), button('Folder', 'Upload folder', 'folder')], (id) => {
    promptBox.close();
    $('#upload' + id).click();
  }, e.currentTarget);
  for (const el of all('#uploadFiles,#uploadFolder')) el.onchange = () => { upload([...el.files]); el.value = ''; };

  // Uploads belong to the category they were started in: each category has its own uploader,
  // bound to that category when it is made, so every file, piece, retry and finish of a batch goes there,
  // whatever the owner opens meanwhile. Progress shows while that category is on screen.
  const uploaders = new Map();
  function uploaderFor(category) {
    if (!uploaders.has(category)) {
      const bound = { ...client, state: client.state, categoryPath: (p) => `/api/${category}${p}`, api: client.api, addBusyCheck: client.addBusyCheck, whenSignedIn: client.whenSignedIn };
      const u = ctx.createFileManager(bound);
      u.subscribe(() => uploadProgress());
      uploaders.set(category, u);
    }
    return uploaders.get(category);
  }
  async function upload(files) {
    if (!files.length || !cwd || locked(cwd)) return;
    const category = client.state.category, folder = cwd, label = ctx.categoryName();
    const up = uploaderFor(category);
    query.value = '';
    fm.clearSearch();
    const total = files.length;
    toast('Uploading ' + (total === 1 ? files[0].name : total + ' files'));
    await up.upload(files, { folder });
    const done = up.state.uploads.filter((u) => u.status === 'done').length;
    const bad = up.state.uploads.filter((u) => u.status === 'failed' || u.status === 'too_large');
    up.clearUploads();
    const here = client.state.category === category;
    if (here && cwd === folder) await fm.refresh();
    renderFiles();
    const result = bad.length ? bad[0].name + ' · ' + (bad[0].error || 'Upload failed.') : 'Uploaded ' + Math.min(done, total) + (total === 1 ? ' file' : ' files');
    toast((here ? '' : label + ' · ') + result);
  }
  // While uploads run, the toast shows how far they are, for the category on screen.
  let progressShown = 0;
  function uploadProgress() {
    const up = uploaders.get(client.state.category);
    if (!up || !inFiles()) return;
    const list = up.state.uploads;
    const running = list.filter((u) => u.status === 'uploading' || u.status === 'queued');
    if (!running.length || performance.now() - progressShown < 500) return;
    progressShown = performance.now();
    const size = list.reduce((n, u) => n + u.size, 0) || 1, loaded = list.reduce((n, u) => n + (u.status === 'done' ? u.size : u.loaded || 0), 0);
    toast('Uploading · ' + Math.floor((loaded / size) * 100) + '%');
  }

  // ---- Preview and editing -------------------------------------------------------------------------
  function clearPreview() {
    viewer.clear();
    $('#inspect').replaceChildren();
  }

  async function preview(n, editing = false) {
    const edit = viewer.begin(n, editing), k = kind(n);
    $('#browserPane').hidden = true;
    $('#inspect').hidden = false;
    fill($('#inspect'), h('div', { class: 'previewNav' }, button('back', 'Files', 'back', 'plain'),
      h('div', { class: 'fileActions' }, edit ? [button('cancel', 'Cancel', '', 'plain'), button('save', 'Save', '', 'primary')]
        : [editable(n) ? button('edit', 'Edit', 'edit', 'secondary') : null, mini('download', 'Download', 'download'), mini('options', 'File actions', 'more')])),
      h('div', { class: 'previewBox' }, h('div', { class: 'line' }, icon(k === 'folder' ? 'folder' : k, 20), h('strong', { text: n.name }), h('span', { class: 'muted', text: describe(n) })),
        h('div', { id: 'content' }, h('p', { class: 'summaryLine', text: 'Opening…' }))));
    $('#fileSpace').scrollTop = 0;
    updateLock();
    await viewer.show($('#content'), { ready: updateLock, again: () => preview(n), noEdit: () => $('#inspect [data-do=edit]')?.remove(),
      save: () => $('#inspect [data-do=save]').click() });
  }

  $('#inspect').onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b || !b.dataset.do) return;
    const id = b.dataset.do, n = viewer.entry();
    if (id === 'back') guard(() => { clearPreview(); renderFiles(); });
    if (id === 'download') download(n);
    if (id === 'options') actionMenu(n, b);
    if (id === 'edit') preview(n, true);
    if (id === 'cancel') guard(() => preview(n));
    if (id === 'save' && $('#editor') && !locked(n.path)) {
      b.disabled = true;
      const { ok, here } = await viewer.save();
      b.disabled = false;
      if (!here) return;
      if (ok) { await fm.refresh(); preview(fm.state.entries.find((x) => x.path === n.path) || n); toast('Saved ' + n.name); }
      else if (!fm.state.preview || !fm.state.preview.conflict) toast(lastError('The file was not saved.'));
      updateLock();
    }
  };

  $('#projectMenu').append(icon('menu'));
  $('#projectMenu').onclick = () => ctx.toggleDrawer(true);
  fill($('#backChat'), icon('back', 16), h('span', { class: 'wide', text: 'Back to chat' }));
  fill($('#create'), icon('add', 17), h('span', { class: 'compact', text: 'New' }), icon('down', 14));
  fill($('#upload'), icon('upload', 17), 'Upload', icon('down', 14));
  query.before(icon('search', 16));

  document.addEventListener('keydown', (e) => {
    if (!inFiles() || $('dialog[open]') || $('#drawer').classList.contains('open')) return;
    if (e.key === 'Escape') {
      if (viewer.editing()) guard(() => preview(viewer.entry()));
      else if (viewer.entry()) { clearPreview(); renderFiles(); }
      else if (query.value) { query.value = ''; fm.clearSearch(); renderResults(); }
      else if (cwd && cwd !== rootOf(cwd)) navigate(cwd.split('/').slice(0, -1).join('/'));
      else ctx.files.guard(ctx.goChat);
    }
  });

  function draw() {
    if (!inFiles()) return;
    uploadProgress();
    if (!viewer.entry()) renderResults();
    updateLock();
    renderFiles.lastLinked !== linked(rootOf(cwd)).length && renderFiles();
    renderFiles.lastLinked = linked(rootOf(cwd)).length;
  }

  function focusSearch() {
    guard(() => { clearPreview(); renderFiles(); ctx.toggleDrawer(false); query.focus(); query.select(); });
  }

  return { navigate, guard, leave, draw, loadRoots, focusSearch, upload: (files) => upload(files) };
}
