// The one place where the workspace makes markup. Everything is built with createElement and text
// nodes: no HTML strings anywhere (the page's Trusted Types policy is 'none', so innerHTML would throw),
// and no style attributes.
// Text from a model, a file, a server, an MCP server or a skill only ever becomes a text node.

const SVG = 'http://www.w3.org/2000/svg';

/**
 * h('button', {class: 'plain', 'data-do': 'x', onclick: fn, text: 'Label'}, child, [children], null)
 * Props: class, text, on<event> (functions), and attributes (strings or numbers; true = empty, false or
 * null = left out). A few element properties are set as properties: value, checked, disabled, hidden,
 * readOnly, selected, defaultValue, tabIndex. Never 'style' or any *HTML property.
 */
export function h(tag, props, ...children) {
  const e = document.createElement(tag);
  setProps(e, props);
  append(e, children);
  return e;
}

const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'readOnly', 'selected', 'defaultValue', 'tabIndex', 'multiple', 'required']);

function setProps(e, props) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false && !PROPS.has(k)) continue;
    if (k === 'style' || /html/i.test(k)) throw new Error('dom.js: ' + k + ' is not allowed');
    if (k === 'class') e.className = String(v);
    else if (k === 'text') e.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (PROPS.has(k)) e[k] = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
}

export function append(parent, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === '') continue;
    parent.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return parent;
}

/** Replaces a node's children. */
export function fill(node, ...children) {
  node.replaceChildren();
  return append(node, children);
}

export function svg(tag, attrs, ...children) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) e.setAttribute(k, String(v));
  for (const c of children.flat()) if (c) e.append(c);
  return e;
}

// The design's icon set: 24 × 24, stroked, as in design/a/app.html.
export const tabIcons = ['case', 'user', 'heart', 'folder', 'people', 'codefile', 'tool', 'server', 'star', 'home', 'bolt', 'globe'];
const PATHS = {
  star: 'M12 2l3 6.5 7 1-5 5 1 7-6-3.5-6 3.5 1-7-5-5 7-1z',
  home: 'M2 11l10-9 10 9M5 9v12h5v-7h4v7h5V9',
  bolt: 'M14 2 4 14h7l-1 8 10-12h-7z',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20',

  diff: 'M5 2h10l4 4v16H5zM12 7v6m-3-3h6m-6 7h6',
  branch: 'M6 8v8M8.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M8.5 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M20.5 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 10q0 5-12 5',
  minus: 'M4 12h16',
  memory: 'M19 17H7a2 2 0 0 0 0 4h12V3H7a2 2 0 0 0-2 2v14M10 3v8l2.5-2 2.5 2V3',
  compare: 'M3 4h4l5 8h9M3 12h9M3 20h4l5-8m5-4 4 4-4 4',
  advice: 'M3 4h13v10H8l-5 4ZM19 8h2v13l-5-4h-5',
  exit: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  alert: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v6m0 4h.01',
  blocked: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M5.7 5.7l12.6 12.6',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M11 11h1v5h1m-1-9h.01',
  folder: 'M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v11H2zM2 9h20',
  more: 'M5 12h.2m6.7 0h.2m6.7 0h.2M6 12a.9.9 0 1 1-1.8 0 .9.9 0 1 1 1.8 0M13 12a.9.9 0 1 1-1.8 0 .9.9 0 1 1 1.8 0M20 12a.9.9 0 1 1-1.8 0 .9.9 0 1 1 1.8 0',
  server: 'M2 4h20v6H2zM2 14h20v6H2zM6 7h1m-1 10h1m5-7v4m1-5 2-4m1 4 2-4m-5 14 2-4m1 4 2-4',
  skill: 'M8 3H4a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h4m8-18h4a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-4M15 5 9 19',
  back: 'M20 12H4m7-7-7 7 7 7', right: 'M9 6l6 6-6 6', up: 'M6 15l6-6 6 6', trash: 'M3 6h18M9 6V3h6v3m4 0-1 15H6L5 6m5 4v7m4-7v7',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4', upload: 'M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4',
  edit: 'M4 21l1-5L18 3l4 4L9 20zM15 6l4 4', restore: 'M4 4v6h6M4 10a9 9 0 1 1 2 9', move: 'M3 19V5h7l3 3h8v3M11 17h11m-4-4 4 4-4 4',
  text: 'M5 2h10l4 4v16H5zM14 2v5h5M9 11h6m-6 4h5', codefile: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  pdf: 'M5 2h10l4 4v16H5zM14 2v5h5M7 18Q14 5 12 10T8 17Q5 19 11 16T17 17Q12 17 12 10',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  arrow: 'M4 12h16m-7-7 7 7-7 7', send: 'M12 20V4m-7 7 7-7 7 7', menu: 'M3 6h18M3 12h13M3 18h18', close: 'M5 5l14 14M19 5 5 19', add: 'M12 4v16M4 12h16',
  search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0', chat: 'M4 4h16v13H9l-5 4z',
  clip: 'M9 13l6-6a2 2 0 0 1 3 3l-8 8a4 4 0 0 1-6-6l9-9a6 6 0 0 1 8 9L10 23', image: 'M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M16 8h.1v.1H16z',
  stop: 'M6 6h12v12H6z', down: 'M6 9l6 6 6-6', tool: 'M4 6l6 6-6 6m8 0h8', check: 'M4 12l5 5L20 6',
  plug: 'M8 3v6m8-6v6M5 9h14v2a7 7 0 0 1-14 0zM12 18v4', user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  case: 'M3 7h18v13H3zM8 7V4h8v3M3 12q9 3 18 0m-9 1v2', heart: 'M12 21C8 17 2 13 2 8a5.5 5.5 0 0 1 10-3 5.5 5.5 0 0 1 10 3c0 5-6 9-10 13z',
  pin: 'M14 3l7 7-4 1-4 5-1 4-8-8 4-1 5-4zM8 16l-6 6',
  people: 'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 20a7 6 0 0 1 14 0m0-16q6 4 0 8m1 3q4 1 4 5', copy: 'M8 8h12v13H8zM15 5V3H4v13h1',
  panel: 'M3 4h18v16H3zM15 4v16', zoom: 'M14 4h6v6M10 20H4v-6m16-10-6 6M4 20l6-6', enter: 'M20 5v10H4m6-6-6 6 6 6',
  sliders: 'M3 7h5m4 0h9M3 17h9m4 0h5M8 5h4v4H8zM12 15h4v4h-4z',
};

export function icon(name, size = 18) {
  return svg('svg', { 'aria-hidden': 'true', width: size, height: size, viewBox: '0 0 24 24', fill: name === 'stop' ? 'currentColor' : 'none',
    stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg('path', { d: PATHS[name] }));
}

/** The design's project folder mark. */
export function folderMark(size = 24) {
  return svg('svg', { class: 'folderIcon', 'aria-hidden': 'true', width: size, height: size, viewBox: '0 0 28 28' },
    svg('path', { fill: 'currentColor', opacity: '.48', d: 'M1 22V6q0-2 2-2h8l3 3h10q2 0 2 2v13Z' }),
    svg('path', { fill: 'currentColor', d: 'M1 10h26l-1 12q0 2-2 2H4q-2 0-2-2Z' }),
    svg('path', { stroke: 'var(--bg)', 'stroke-width': '1.5', d: 'M11 24l8-14m-4 14 8-14m-4 14 8-14' }));
}

/** Provider marks shared by the model picker, connections and team views. */
export const mark = (i) => h('i', { 'aria-hidden': 'true', class: 'signature sig' + i });

// Two halves, separated by the same horizontal cut as Slip's wordmark.
export function astra(state = 'working') {
  if (state === 'waiting') return svg('svg', { class: 'astra waiting', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    svg('path', { fill: 'currentColor', 'fill-rule': 'evenodd',
      d: 'M10 2Q12 0 14 2L22 10Q24 12 22 14L14 22Q12 24 10 22L2 14Q0 12 2 10ZM10.7 6.5h2.6l-.3 7h-2ZM10.7 15.3h2.6v2.6h-2.6Z' }));
  return svg('svg', { class: 'astra working', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'currentColor' },
    svg('path', { d: 'M1 11C8 9 10 7 12 0C14 7 16 9 23 11Z' }),
    svg('path', { d: 'M1 13C8 15 10 17 12 24C14 17 16 15 23 13Z' }));
}

/** The design's button(id, label, symbol, cls, title). label: text, a node or a list of nodes. */
export function button(id, label, symbol, cls = 'choice', title = '') {
  return h('button', { type: 'button', class: cls, 'data-do': id, title: title || null, 'aria-label': title || null }, symbol ? icon(symbol) : null, label);
}
export const mini = (id, title, symbol) => button(id, '', symbol, 'icon', title);

export const $ = (s, root = document) => root.querySelector(s);
export const all = (s, root = document) => [...root.querySelectorAll(s)];

// ---- Formats ------------------------------------------------------------------------------------
export const clock = (t) => new Date(t).toTimeString().slice(0, 5);
export const timestamp = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export function bytes(s) {
  return s < 1024 ? s + ' B' : s < 1048576 ? (s / 1024).toFixed(1) + ' KB' : s < 1073741824 ? (s / 1048576).toFixed(1) + ' MB' : (s / 1073741824).toFixed(1) + ' GB';
}
