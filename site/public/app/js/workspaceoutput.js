// The Output tab of the workspace: the commands the AIs ran in this conversation, newest last. It follows
// while the reader is at the end and stays put when they have scrolled up. All text is text nodes only.
// Which commands, and what was cut: js/workspace.js.

const STATES = { running: ['', 'Running'], done: ['check', 'Done'], failed: ['alert', 'Failed'], refused: ['blocked', 'Refused'] };
const PAGE = 100;

export default function workspaceOutput(ctx) {
  const { h, icon, fill, clock, bytes, mark, astra } = ctx.dom;
  const rules = ctx.workspaceRules;
  let scope = null, failed = false, limit = PAGE, follow = true, rows = new Map();

  const choices = [['All', false], ['Failed', true]].map(([label, value]) => h('button', { type: 'button', 'aria-pressed': String(value === failed),
    onclick: () => { failed = value; limit = PAGE; follow = true; choices.forEach((b, i) => b.setAttribute('aria-pressed', String(!!i === failed))); draw(); } }, label, h('small')));
  const latest = h('button', { type: 'button', class: 'plain wsLatest', hidden: true, onclick: () => { follow = true; draw(); list.focus({ preventScroll: true }); } }, icon('down', 15), 'Newest');
  const earlier = h('button', { type: 'button', class: 'plain', hidden: true });
  const items = h('ol', { class: 'wsCommands', role: 'list' });
  const list = h('div', { class: 'wsOutputList', role: 'region', 'aria-label': 'Commands', tabIndex: 0 }, earlier, items);
  const empty = h('div', { class: 'wsState' });
  const node = h('div', { class: 'wsOutput' }, h('div', { class: 'wsOptions' }, h('div', { class: 'wsSizes', role: 'group', 'aria-label': 'Which commands' }, choices), h('div', { class: 'space' }), latest), empty, list);

  const atEnd = (el) => el.scrollHeight - el.clientHeight - el.scrollTop < 16;
  // Only the reader's own scrolling lets go of the end; a box that changes size does not.
  let byUser = -Infinity;
  const touched = () => { byUser = performance.now(); };
  for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) list.addEventListener(type, touched, { passive: true });
  list.addEventListener('scroll', () => {
    if (atEnd(list)) follow = true;
    else if (performance.now() - byUser < 1000) follow = false;
    latest.hidden = follow;
  }, { passive: true });
  const pin = () => { if (follow) list.scrollTop = list.scrollHeight; };
  new ResizeObserver(pin).observe(list);
  earlier.onclick = () => {
    const height = list.scrollHeight;
    follow = false;
    limit += PAGE;
    draw();
    list.scrollTop += list.scrollHeight - height;
    if (earlier.hidden) list.focus({ preventScroll: true });
  };

  function make(c) {
    const state = h('span', { class: 'wsRun' }), output = h('pre', { class: 'wsText', tabIndex: 0, 'aria-label': 'Output of ' + c.title.slice(0, 200) }), cut = h('p', { class: 'wsCut' });
    const el = h('li', { class: 'wsCommand' }, h('div', { class: 'wsBy' }, mark(ctx.speaker(c.message).index), h('strong', { class: 'cut', text: ctx.speaker(c.message).name }), state,
      h('time', { datetime: new Date(c.message.createdAt).toISOString(), title: 'The answer began ' + ctx.dom.timestamp(c.message.createdAt), text: clock(c.message.createdAt) })),
    h('pre', { class: 'wsLine', tabIndex: 0, 'aria-label': 'Command', text: c.title }), output, cut);
    return { el, state, output, cut, title: c.title, status: null, text: null };
  }
  function update(x, c) {
    if (x.status !== c.status) {
      x.status = c.status;
      const [symbol, word] = STATES[c.status] || ['info', c.status];
      x.state.dataset.state = c.status;
      fill(x.state, symbol ? icon(symbol, 14) : astra(), word);
    }
    const text = c.text, running = c.status === 'running', key = running + '\n' + text + c.cut;
    if (x.text === key) return;
    const stay = x.text !== null && !atEnd(x.output), last = x.shown || '';
    x.text = key;
    x.output.hidden = !text;
    // What was read or selected stays: a longer output only gets its new end.
    if (last && text.startsWith(last)) { if (text.length > last.length) x.output.append(text.slice(last.length)); } else x.output.textContent = text;
    x.shown = text;
    x.cut.textContent = c.cut ? `The output was cut here. Another ${bytes(c.cut)} was not kept.` : !text ? (running ? 'No output yet.' : 'No output.') : '';
    x.cut.hidden = !x.cut.textContent;
    if (running && !stay) x.output.scrollTop = x.output.scrollHeight;
  }

  function draw() {
    const cur = ctx.client.state.current;
    if (cur !== scope) { scope = cur; rows = new Map(); limit = PAGE; follow = true; items.replaceChildren(); }
    const every = rules.commands(cur?.messages), { list: now, earlier: more } = rules.shownCommands(every, { failed, limit });
    [every.length, every.filter(rules.isFailed).length].forEach((n, i) => { const el = choices[i].querySelector('small'); if (el.textContent !== String(n)) el.textContent = String(n); });
    const why = now.length ? '' : failed && every.length ? 'No failed commands\nNothing that ran in this conversation has failed.' : 'No commands yet\nWhat the AIs run in this conversation shows here, with its output.';
    if (empty.dataset.why !== why) { empty.dataset.why = why; const [head, text] = why.split('\n'); fill(empty, h('strong', { text: head }), h('p', { text })); }
    empty.hidden = !why;
    list.hidden = !!why;
    earlier.hidden = !more;
    if (more) earlier.textContent = `Show ${Math.min(more, PAGE)} earlier`;
    const next = new Map(now.map((c) => {
      let x = rows.get(c.key);
      if (!x || x.title !== c.title) x = make(c);
      return [c.key, x];
    }));
    rows = next;
    const wanted = [...next.values()];
    wanted.forEach((x, i) => { if (items.children[i] !== x.el) items.insertBefore(x.el, items.children[i] || null); });
    while (items.children.length > wanted.length) items.lastElementChild.remove();
    now.forEach((c) => update(rows.get(c.key), c));
    pin();
    latest.hidden = follow;
  }
  return { node, draw, show() { follow = true; draw(); requestAnimationFrame(pin); } };
}
