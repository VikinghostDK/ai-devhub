// The Preview tab of the workspace: one web page from the folder, in a frame that is closed in on both sides.
// The site serves it under /preview/<token>/ with its own rules (an opaque origin: no cookies, no API, and
// no internet unless it is allowed), and the frame says the same words again. Nothing here listens to the
// page, and the token is only ever in the frame's address: not in this page's address, storage or logs.
// The rules (which page, which address, when it is over): js/workspace.js.

const SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';
const SIZES = [['phone', 'Phone', 390], ['tablet', 'Tablet', 820], ['full', 'Full', 0]];

/** panel: { place(), visible(), internet(), setInternet(on) }, see workspaceview.js. */
export default function workspacePreview(ctx, panel) {
  const { h, icon, fill } = ctx.dom;
  const { client } = ctx;
  const rules = ctx.workspaceRules;
  const enc = encodeURIComponent;

  let place = null, page = null;       // the folder, and the page in it ('dist/index.html')
  let live = null;                     // { token, category, base, internet, expires } of the frame on show
  let turn = 0, state = '', problem = null, old = false, pages = null, size = 'full';

  const btn = (label, symbol, cls, onclick, title) => h('button', { type: 'button', class: cls, onclick, title: title || null, 'aria-label': title || null }, symbol && icon(symbol, 16), label && h('span', { text: label }));
  const address = h('input', { type: 'text', 'aria-label': 'Page in this folder', placeholder: 'index.html', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'none' });
  const reloadButton = btn('', 'restore', 'icon', () => { say('The page is loading again.'); void start(true); }, 'Reload the page');
  const ownButton = btn('', 'zoom', 'icon', ownWindow, 'Open in its own window');
  const sizes = SIZES.map(([id, label, width]) => h('button', { type: 'button', 'aria-pressed': String(id === size), title: width ? `${label}, ${width} pixels wide` : 'As wide as the panel',
    onclick: () => { size = id; sizes.forEach((b, i) => b.setAttribute('aria-pressed', String(SIZES[i][0] === size))); fit(); } }, label, width > 0 && h('small', { text: String(width) })));
  const net = h('button', { type: 'button', role: 'switch', class: 'wsNet', 'aria-checked': 'false', onclick: switchInternet }, h('span', { text: 'Allow internet' }), h('i'));
  const bar = h('form', { class: 'wsAddress' }, h('label', { class: 'search' }, icon('globe', 16), address), reloadButton, ownButton);
  const zoom = h('span', { class: 'wsZoom muted' });
  const options = h('div', { class: 'wsOptions' }, h('div', { class: 'wsSizes', role: 'group', 'aria-label': 'Width of the page' }, sizes), zoom, h('div', { class: 'space' }), net);
  const holder = h('div', { class: 'wsHolder' });
  const stage = h('div', { class: 'wsStage' }, holder);
  const said = h('div', { class: 'wsState' });
  const limits = h('p', { class: 'wsLimits' });
  const status = h('span', { class: 'visuallyHidden', role: 'status' });
  const node = h('div', { class: 'wsPreview' }, bar, options, stage, said, limits, status);
  const say = (text) => { status.textContent = text; };

  // ---- The token ------------------------------------------------------------------------------------------
  // Asked for when the tab is on show; given back when the panel closes, the folder changes or another one
  // takes its place. An answer that comes too late is given back at once.
  const give = (category, token) => void client.request('DELETE', `/api/${category}/preview/${token}`);
  async function ask(at, base, internet) {
    const r = await client.api('POST', `/api/${at.category}/preview`, { path: at.path + (base ? '/' + base : ''), internet });
    const token = rules.previewToken(r?.url);
    if (!token) throw new Error('The server gave no address for the preview.');
    return { token, category: at.category, base, internet, expires: rules.endsAt(r.expiresAt) };
  }
  function release() {
    holder.replaceChildren();
    if (live) give(live.category, live.token);
    live = null;
  }

  async function entries(at, path) {
    return (await client.api('GET', `/api/${at.category}/fs?` + new URLSearchParams({ path: at.path + (path ? '/' + path : '') })))?.entries || [];
  }

  /** Shows the page. fresh: load it again although it is on show. */
  async function start(fresh = false) {
    if (!place || !panel.visible()) return;
    const at = place, mine = ++turn, internet = panel.internet();
    const late = () => mine !== turn;
    problem = null;
    try {
      if (!page) {
        show('finding');
        const found = await rules.findPage((path) => entries(at, path));
        if (late()) return;
        if (!found) {
          release();
          const r = await client.api('GET', `/api/${at.category}/fs/search?` + new URLSearchParams({ q: '.htm', path: at.path }));
          if (late()) return;
          pages = (r?.entries || []).filter((e) => e.kind === 'file' && rules.isPage(e.name)).map((e) => e.path.slice(at.path.length + 1))
            .filter((p) => !p.split('/').some((x) => x === 'node_modules' || x.startsWith('.'))).slice(0, 50);
          old = false;
          show('choose');
          return;
        }
        page = found;
      }
      const { base } = rules.splitPage(page);
      if (!rules.alive(live) || live.base !== base || live.internet !== internet) {
        release();
        show('asking');
        const next = await ask(at, base, internet);
        if (late()) { give(next.category, next.token); return; }
        live = next;
        fresh = true;
      }
      if (fresh || old || !holder.firstChild) load();
      show('page');
    } catch (e) {
      if (late()) return;
      release();
      problem = e;
      show('error');
    }
  }
  function load() {
    old = false;
    // A new frame each time: no trace in this page's history, and nothing of the last page is left.
    holder.replaceChildren(h('iframe', { title: 'Preview of ' + page, sandbox: SANDBOX, referrerpolicy: 'no-referrer', allow: '',
      src: rules.pageAddress(live.token, rules.splitPage(page).rest) }));
    fit();
  }

  /** A window of its own has a token of its own: closing the panel must not break the page that is open there. */
  async function ownWindow() {
    if (!place || !page) return;
    const at = place, { base, rest } = rules.splitPage(page);
    ownButton.disabled = true;
    try {
      const own = await ask(at, base, panel.internet());
      if (at !== place) give(own.category, own.token);
      else window.open(rules.pageAddress(own.token, rest), '_blank', 'noopener,noreferrer');
    } catch (e) { ctx.ui.toast(e.message || 'The page could not be opened.'); }
    ownButton.disabled = state !== 'page';
  }

  // ---- What is on show ---------------------------------------------------------------------------------------
  function show(next) {
    state = next;
    const blank = next !== 'page';
    stage.hidden = blank;
    said.hidden = !blank;
    options.hidden = limits.hidden = next === 'choose' || next === 'error' && problem?.status === 404;
    reloadButton.disabled = !page && next !== 'choose';
    ownButton.disabled = next !== 'page';
    if (page && document.activeElement !== address) address.value = page;
    drawInternet();
    if (next === 'finding' || next === 'asking') fill(said, h('p', { class: 'loading', role: 'status', text: next === 'finding' ? 'Looking for a page…' : 'Opening the page…' }));
    else if (next === 'choose') fill(said, h('strong', { text: pages.length ? 'Which page?' : 'No web page here yet' }),
      h('p', { text: pages.length ? 'There is no index.html at the top or in dist, build, public or out.' : 'Ask for a page with an index.html, or type the path of a file above.' }),
      pages.length > 0 && h('ul', { class: 'wsPages', role: 'list' }, pages.map((p) => h('li', {}, btn(p, 'codefile', '', () => open(p))))));
    else if (next === 'error') {
      const missing = problem.status === 404;
      fill(said, h('strong', { text: missing ? 'Preview isn’t available for this folder' : 'The page couldn’t be opened' }),
        h('p', { text: missing ? 'The folder is gone, or this server has no preview yet.' : problem.message }), btn('Try again', '', 'secondary', () => start(true)));
    }
    if (next === 'page') fit();
  }
  function drawInternet() {
    const on = panel.internet();
    net.setAttribute('aria-checked', String(on));
    net.title = on ? 'This page may load from and send to the internet' : 'This page only gets files from this folder';
    const text = 'No saved data (localStorage) and no server-side code here.' + (on ? ' The page can reach the internet.' : ' Nothing loads from other sites unless you allow it.');
    if (limits.textContent !== text) limits.textContent = text;
  }
  function switchInternet() {
    const on = !panel.internet();
    panel.setInternet(on);
    drawInternet();
    say(on ? 'Internet allowed. The page is loading again.' : 'Internet off. The page is loading again.');
    release();                         // at once: the page must not go on with what was just taken from it
    void start(true);
  }
  function open(next) {
    page = next;
    address.value = next;
    return start(true);
  }
  bar.addEventListener('submit', (e) => {
    e.preventDefault();
    const next = rules.cleanPage(address.value);
    if (!next) { ctx.ui.toast('Enter a path inside this folder, such as index.html.'); return; }
    void open(next);
  });
  address.addEventListener('blur', () => { if (page) address.value = page; });

  /** A chosen width that does not fit is shown smaller, so the page still sees its full width. */
  function fit() {
    const frame = holder.firstElementChild, wide = SIZES.find((x) => x[0] === size)[2];
    const { clientWidth, clientHeight } = stage;
    if (!frame || !clientWidth) return;
    const scale = wide ? Math.min(1, clientWidth / wide) : 1;
    holder.style.width = wide ? Math.floor(wide * scale) + 'px' : '100%';
    frame.style.width = wide ? wide + 'px' : '100%';
    frame.style.height = scale < 1 ? Math.floor(clientHeight / scale) + 'px' : '100%';
    frame.style.transform = scale < 1 ? `scale(${scale})` : '';
    zoom.textContent = scale < 1 ? Math.round(scale * 100) + '%' : '';
  }
  new ResizeObserver(fit).observe(stage);

  // A page can take the focus at any moment, also when it has just loaded again by itself, and with it the
  // keys of somebody who is typing here. Unless they turned to the page, it goes straight back. The browser
  // tells nothing of a pointer over the frame, so while somebody types the pointer goes to the stage instead.
  let typing = null;
  function hold(el) {
    typing = el?.matches?.('textarea,input,select') ? el : null;
    stage.classList.toggle('wsHeld', !!typing);
  }
  document.addEventListener('focusin', (e) => hold(e.target), true);
  document.addEventListener('keydown', (e) => hold(e.key === 'Tab' ? null : e.target), true);
  document.addEventListener('pointerover', (e) => { if (!stage.contains(e.target)) hold(document.activeElement); }, true);
  for (const type of ['pointerenter', 'pointermove', 'pointerdown', 'wheel']) stage.addEventListener(type, () => hold(null), { passive: true });
  window.addEventListener('blur', () => {
    // Afterwards: during the event itself the browser still hands the keys to the frame.
    setTimeout(() => {
      if (!typing?.isConnected || !holder.firstElementChild || document.activeElement !== holder.firstElementChild) return;
      window.focus();
      typing.focus({ preventScroll: true });
    });
  });

  /** Another folder: nothing of the last one stays. */
  function follow() {
    const next = panel.place();
    if (next?.id === place?.id) return false;
    turn++;
    release();
    place = next && { ...next };
    page = pages = problem = null;
    old = false;
    address.value = '';
    state = '';
    if (place) void start();
    return true;
  }

  return {
    node, follow,
    /** The tab is on show (again): the page as it was, or loaded again when it is out of date or over. */
    show() { if (!follow()) void start(); },
    open(next) { follow(); return open(next); },
    /** Files changed: once when it is on show, otherwise when it is next. */
    changed() {
      old = true;
      if (!panel.visible() || !place) return;
      if (state === 'page') say('Files changed. The page is loading again.');
      void start();
    },
    close() { turn++; release(); state = ''; },
  };
}
