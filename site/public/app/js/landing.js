// dom.js with this page's version, so a release never pairs an old helper with new code.
const { h } = await import('./dom.js' + new URL(import.meta.url).search);

const signIn = document.querySelector('#signin');
const pending = document.querySelector('#pending');
const heading = document.querySelector('#heading');
const detail = document.querySelector('#detail');

function showState(hash) {
  if (hash === '#signed-out' && !detail.textContent && ['password', 'oidc'].includes(document.body.dataset.auth)) {
    heading.textContent = 'You’re signed out';
    document.title = heading.textContent + ' — AI DevHub';
  }
  if (signIn) {
    signIn.hidden = hash === '#checking';
    pending.hidden = !signIn.hidden;
  }
}
showState(location.hash);
window.addEventListener('hashchange', () => showState(location.hash));
document.addEventListener('keydown', event => {
  if (signIn && !signIn.hidden && event.key === 'Enter' && event.target === document.body && !event.repeat) signIn.click();
});

/* Slice a device-resolution print of the original lettering. Coordinates in
   the effect are in the same 902 × 150 units as the SVG above. */
const mark = document.querySelector('h1');
const canvas = mark.querySelector('canvas');
const ctx = canvas.getContext('2d');
const path = new Path2D(document.querySelector('#letters').getAttribute('d'));
const initials = new Path2D(document.querySelector('#initials').getAttribute('d'));
const colors = getComputedStyle(document.documentElement);
const orange = colors.getPropertyValue('--orange').trim();
const ink = colors.getPropertyValue('--ink').trim();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const random = (lo, hi) => lo + Math.random() * (hi - lo);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
let scale, left, topPad, maxShift, print, split, wrong;
const px = n => Math.round(n * scale);

function plate(color, corrupt = false) {
  const layer = h('canvas');
  layer.width = px(902);
  layer.height = px(150);
  const c = layer.getContext('2d');
  c.scale(scale, scale);
  c.fillStyle = color;
  c.fill(path, 'evenodd');
  c.fillStyle = orange;
  c.fill(initials, 'evenodd');
  c.fillStyle = color;
  if (corrupt) {
    // A backwards e and an upside-down u momentarily replace the originals.
    for (const [x, width] of [[351, 99], [683, 97]]) {
      c.save();
      c.beginPath();
      c.rect(x, 0, width, 150);
      c.clip();
      c.clearRect(x, 0, width, 150);
      c.translate(2*x + width, x === 683 ? 180 : 0);
      c.scale(-1, x === 683 ? -1 : 1);
      c.fill(path, 'evenodd');
      c.restore();
    }
  }
  return layer;
}

function resize() {
  const box = canvas.getBoundingClientRect();
  canvas.width = Math.round(box.width * devicePixelRatio);
  canvas.height = Math.round(box.height * devicePixelRatio);
  scale = canvas.height / 210;
  left = Math.round((canvas.width - px(902)) / 2);
  topPad = px(30);
  maxShift = Math.max(0, left / scale - 6);
  print = plate(ink);
  split = plate(orange);
  wrong = plate(ink, true);
  draw();
}

// Use shared pixel boundaries for adjacent rows to prevent hairline seams.
function strip(layer, y, end, dx, x = 0, width = 902, dy = 0) {
  const h = px(end) - px(y);
  const w = px(x + width) - px(x);
  if (!h || !w) return;
  const offset = px(clamp(dx, -maxShift, maxShift));
  ctx.drawImage(layer, px(x), px(y), w, h,
    left + px(x) + offset, topPad + px(y + dy), w, h);
}

function fracture(center, radius, strength, x = null) {
  const rows = [];
  const start = Math.max(0, center - radius);
  const end = Math.min(150, center + radius);
  for (let y = start; y < end;) {
    const next = Math.min(end, y + random(1, Math.random() < .72 ? 4 : 12));
    const dx = random(-1, 1) * strength * (1 - .6 * Math.abs(y - center) / radius);
    const kind = Math.random();
    rows.push({y, next, dx, kind, block: x ?? random(75, 830)});
    y = next;
  }
  return rows;
}

function draw(rows = [], power = 0, flip = false, kick = 0) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const source = flip ? wrong : print;
  // The resting cut is also the reduced-motion treatment.
  strip(source, 0, 78, 0, 0, 902, -kick * 5);
  strip(split, 78, 80, -19);
  strip(source, 78, 84, 15);
  strip(source, 84, 93, -7);
  strip(source, 93, 150, 0);
  for (const {y, next, dx, kind, block} of rows) {
    // Let individual rows lock in as they approach their final position.
    if (Math.abs(dx) * power < 1.5 && power < .4) continue;
    const shift = dx * power;
    const partial = kind < .32;
    const x = partial ? clamp(block - 64, 0, 774) : 0;
    const width = partial ? 128 : 902;
    const edge = topPad + px(y);
    const height = px(next) - px(y);
    if (!height) continue;
    ctx.clearRect(partial ? left + px(x) : 0, edge,
      partial ? px(width) : canvas.width, height);
    if (kind < .08 && power > .5) continue;
    if (kind > .8) strip(split, y, next, shift - 12 * power, x, width);
    if (kind < .22) strip(source, y, next, -shift, x, width, 5 * power);
    strip(source, y, next, shift, x, width);
    if (kind > .67 && power > .12) ctx.clearRect(0, edge, canvas.width, 1);
  }
}

/* Each burst keeps its own cut pattern. Replaying a previous displacement
   creates a stutter without reshuffling the whole word on every frame. */
let frame, current, leaving = false;
function stop() {
  cancelAnimationFrame(frame);
  current = null;
}
function rest() {
  stop();
  draw();
}
function play(kind, duration, rows, kick, flip) {
  stop();
  current = {kind, duration, rows, kick, flip, start: performance.now()};
  frame = requestAnimationFrame(tick);
}
function tick(now) {
  const {kind, duration, rows, kick, flip, start} = current;
  const t = clamp((now - start) / duration, 0, 1);
  if (t >= 1) {
    if (leaving) return enter();
    return rest();
  }
  let power;
  if (kind === 'arrival') {
    power = (1 - t) ** 1.65;
    if (t > .36 && t < .44) power = .64;
    if (t > .71 && t < .79) power = .24;
  } else if (kind === 'exit') {
    power = .12 + t * t;
    ctx.globalAlpha = Math.min(1, (1 - t) * 2);
  } else {
    power = (1 - t) ** 2;
  }
  const bounce = kind === 'arrival' ? Math.min(1, (1 - t) * 1.55) ** 3 : power;
  draw(rows, power, flip && t < .31, kick ? bounce : 0);
  frame = requestAnimationFrame(tick);
}

function disturb(event) {
  if (leaving || reduced.matches || document.hidden) return;
  const box = mark.getBoundingClientRect();
  const x = (event.clientX - box.left) * 902 / box.width;
  const y = (event.clientY - box.top) * 150 / box.height;
  if (x < -28 || x > 930 || y < -22 || y > 172) return;
  if (current?.kind === 'pointer' && performance.now() - current.start < 130) return;
  play('pointer', 380, fracture(clamp(y, 8, 142), 16, 54, x), x > 510 && y > 80, false);
}
mark.parentElement.addEventListener('pointermove', disturb);
mark.parentElement.addEventListener('pointerdown', disturb);

function enter() {
  stop();
  location.assign(signIn.href);
}
signIn?.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || reduced.matches) return;
  event.preventDefault();
  if (leaving) return;
  leaving = true;
  signIn.hidden = true;
  pending.hidden = false;
  play('exit', 320, fracture(75, 75, 180), true, false);
});

function reset() {
  stop();
  if (document.hidden) return;
  if (leaving) return enter();
  rest();
}
document.addEventListener('visibilitychange', reset);
reduced.addEventListener('change', reset);
window.addEventListener('pagehide', () => {
  stop();
  leaving = false;
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  ctx.globalAlpha = 1;
  showState(location.hash);
  reset();
});
canvas.hidden = false;
resize();
mark.querySelector('svg').setAttribute('hidden', '');
new ResizeObserver(resize).observe(mark);
window.addEventListener('resize', resize);
if (!reduced.matches && !document.hidden) {
  play('arrival', 720, fracture(75, 75, 140), true, true);
}
