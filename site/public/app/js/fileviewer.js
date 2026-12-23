// One file on show, in Files and in the workspace beside the chat: text and code, images and PDF (pdf.js,
// loaded only when a PDF is opened), the text editor with its version check, the "read only while an AI
// writes" lock and the question before unsaved edits are thrown away. What stands around it is the caller's.
// Contents are text nodes only.

const RASTER = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'];
const CODE = /\.(jsx?|mjs|cjs|tsx?|css|py|json|java|html?|sh|c|cpp|rb|rs|go|xml|vue|yaml|yml|sql|php|toml|ini)$/i;

const rootOf = (p) => (p ? p.split('/').slice(0, 2).join('/') : null);
export function kind(e) {
  if (e.kind === 'folder') return 'folder';
  const mime = String(e.mime || '').toLowerCase();
  if (mime === 'application/pdf' || /\.pdf$/i.test(e.name)) return 'pdf';
  if (RASTER.includes(mime)) return 'image';
  return CODE.test(e.name) ? 'codefile' : 'text';
}

let pdfLib = null;
async function pdfLibrary() {
  const v = encodeURIComponent(document.body.dataset.v || '');
  // pdf.js runs its parser on this page ("fake worker"): Trusted Types allow no worker script URL.
  globalThis.pdfjsWorker = await import('/app/pdf/pdf.worker.min.js?v=' + v);
  return import('/app/pdf/pdf.min.js?v=' + v);
}

/** fm: the file manager (js/files.js) that reads and saves. editorId: the text field's id. numbers: with line numbers. */
export default function fileViewer(ctx, { fm, editorId = null, numbers = false }) {
  const { h, mini } = ctx.dom;
  const { client } = ctx;
  let opened = null, edit = false, saving = false, token = 0, pdfDoc = null, host = null;

  /** The conversation whose AI writes in this path's project or folder now, or null. */
  const writer = (p) => { const r = rootOf(p); return r ? client.state.conversations.find((c) => c.busy && ctx.folderPath(c) === r) || null : null; };
  const editable = (e) => ['text', 'codefile'].includes(kind(e)) && ctx.previewKind(e) === 'text';
  const editor = () => (edit && host ? host.querySelector('textarea') : null);
  const dirty = () => { const ed = editor(); return !!ed && ed.value !== ed.defaultValue; };

  function clear() {
    token++;
    opened = host = null;
    edit = saving = false;
    if (pdfDoc) { pdfDoc.destroy(); pdfDoc = null; }
    if (fm.state.preview) fm.closePreview();
  }
  /** Takes a file; true when it will be edited. show() then puts it in its place. */
  function begin(n, editing = false) {
    clear();
    opened = n;
    edit = editing && editable(n) && !writer(n.path);
    return edit;
  }
  /** next() at once, or after a yes when there are unsaved edits; reset(entry) then drops them. */
  function guard(next, reset) {
    if (!dirty()) { next(); return; }
    ctx.ui.form('Discard unsaved changes?', h('p', { text: 'Your edits to ' + opened.name + ' will be lost.' }), 'Discard', () => { reset(opened); next(); });
  }

  async function showPDF(url, mine) {
    const lib = await (pdfLib ??= pdfLibrary());
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('fetch');
    const doc = await lib.getDocument({ data: await res.arrayBuffer(), useSystemFonts: true, useWasm: false, isEvalSupported: false }).promise;
    if (mine !== token) { doc.destroy(); return; }
    pdfDoc = doc;
    const box = host;
    box.replaceChildren(h('div', { class: 'tabs' }, mini('prev', 'Previous page', 'back'), h('span'), mini('next', 'Next page', 'arrow')), h('canvas'));
    let number = 1;
    async function draw() {
      const [prev, next] = box.querySelectorAll('button');
      prev.disabled = next.disabled = true;
      box.querySelector('span').textContent = number + ' / ' + doc.numPages;
      try {
        const page = await doc.getPage(number);
        if (mine !== token) return;
        const base = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: Math.min(1800 / base.width, 3000 / base.height) });
        const canvas = box.querySelector('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d'), canvas, viewport }).promise;
        prev.disabled = number === 1;
        next.disabled = number === doc.numPages;
        prev.onclick = () => { number--; draw(); };
        next.onclick = () => { number++; draw(); };
      } catch { if (mine === token) none(); }
    }
    await draw();
  }
  let noEdit = () => {};
  function none() {
    host?.replaceChildren(h('div', { class: 'blank', text: 'Preview unavailable. Download to open this file.' }));
    noEdit();
  }

  function textOf(k, text) {
    const pre = h('pre', { tabindex: '0' });
    if (!numbers) {
      if (k === 'codefile') ctx.highlight(pre, text); else pre.textContent = text || 'Empty file';
      return pre;
    }
    if (!text) return h('div', { class: 'blank', text: 'This file is empty.' });
    const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    const code = h('code');
    if (k === 'codefile') ctx.highlight(code, text); else code.textContent = text;
    pre.className = 'numbered';
    pre.append(h('span', { class: 'lineNumbers', 'aria-hidden': 'true', text: Array.from({ length: lines }, (_, i) => i + 1).join('\n') }), code);
    return pre;
  }

  /**
   * Puts the file in `place`. ready(): it is there. again(): show it once more, for reading (it could not be
   * edited). noEdit(): this file cannot be edited. save(): Ctrl+S.
   */
  async function show(place, on) {
    host = place;
    noEdit = on.noEdit;
    const n = opened, mine = token, k = kind(n);
    try {
      if (editable(n)) {
        await fm.openPreview(n);
        const p = fm.state.preview;
        if (mine !== token) return;
        if (!p || p.kind !== 'text' || p.error) throw new Error('text');
        if (p.truncated) { edit = false; noEdit(); }
        if (edit) {
          const ed = h('textarea', { id: editorId, spellcheck: 'false', 'aria-label': 'Edit text' });
          place.replaceChildren(ed);
          ed.defaultValue = ed.value = p.text;
          lock();
          ed.focus();
          ed.oninput = () => fm.editText(ed.value);
          ed.onkeydown = (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); on.save(); } };
        } else place.replaceChildren(textOf(k, p.text));
        on.ready();
      } else if (k === 'image') {
        const img = new Image();
        img.className = 'picture';
        img.alt = n.name;
        img.onerror = () => { if (mine === token) none(); };
        img.src = fm.fileUrl(n.path);
        place.replaceChildren(img);
      } else if (k === 'pdf') await showPDF(fm.fileUrl(n.path), mine);
      else throw new Error('none');
    } catch { if (mine === token) { if (edit) { await on.again(); return; } none(); } }
  }

  /** Saves the edits: { ok, here }. here: the same edit is still on show. */
  async function save() {
    const ed = editor(), mine = token;
    fm.editText(ed.value);
    saving = true;
    lock();
    const ok = await fm.saveText();
    if (mine !== token) return { ok, here: false };
    saving = false;
    if (ok) ed.defaultValue = ed.value;
    lock();
    return { ok, here: true };
  }
  /** The text field is read only while an AI writes here, and for the moment a save takes. */
  function lock() { const ed = editor(); if (ed) ed.readOnly = saving || !!writer(opened.path); }

  /** The line above the file: { key, text, action, label } or null. item: the conversation that writes here. */
  function notice(item) {
    const t = fm.state.preview;
    if (item) return { key: 'writer ' + item.id, text: `Read only while AI writes in “${item.title}”.`, action: 'visit', label: 'View chat' };
    if (t && t.conflict) return { key: 'conflict', text: 'This file changed since you opened it. Your edit is still here.', action: 'reload', label: 'Load the new version' };
    if (t && t.truncated && opened) return { key: 'truncated', text: 'Only the first 2 MB is shown. Download the file to see all of it.' };
    return null;
  }

  return { writer, editable, clear, begin, show, guard, dirty, save, lock, notice,
    entry: () => opened, editing: () => edit, saving: () => saving };
}

/** Downloads a file, or a folder as a ZIP. */
export function download(ctx, fm, n) {
  const a = ctx.dom.h('a', { href: fm.downloadUrl(n), download: n.name + (n.kind === 'folder' ? '.zip' : '') });
  document.body.append(a);
  a.click();
  a.remove();
}
