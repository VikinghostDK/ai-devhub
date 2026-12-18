// QR Model 2, byte mode, level L. The enrollment URI stays in this page.
// Tables indexed by version: parity bytes per block and number of blocks.
const parity = [0,7,10,15,20,26,18,20,24,30,18,20,24,26,30,22,24,28,30,28,28,28,28,30,30,26,28,30,30,30,30,30,30,30,30,30,30,30,30,30,30];
const blocks = [0,1,1,1,1,1,2,2,2,2,4,4,4,4,4,6,6,6,6,7,8,8,9,9,10,12,12,12,13,14,15,16,17,18,19,19,20,21,22,24,25];

function multiply(x, y) {
  let product = 0;
  while (y) {
    if (y & 1) product ^= x;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
    y >>= 1;
  }
  return product;
}

function encode(bytes, version, capacity) {
  const count = blocks[version], n = parity[version];
  const bits = [];
  function write(value, size) {
    for (let i = size - 1; i >= 0; i--) bits.push((value >> i) & 1);
  }
  write(4, 4);
  write(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) write(byte, 8);
  write(0, 4);
  for (let i = 0; bits.length < capacity * 8; i++) write(i % 2 ? 17 : 236, 8);

  // Reed-Solomon generator over GF(256), then divide each block separately.
  let generator = [1], root = 1;
  for (let i = 0; i < n; i++) {
    generator.push(0);
    for (let j = i + 1; j > 0; j--) generator[j] ^= multiply(generator[j - 1], root);
    root = multiply(root, 2);
  }
  const data = [], checks = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const length = Math.floor((capacity + i) / count);
    const block = [], check = Array(n).fill(0);
    for (let j = 0; j < length; j++) {
      let byte = 0;
      for (let k = 0; k < 8; k++) byte = byte * 2 + bits[pos++];
      block.push(byte);
      const lead = check.shift() ^ byte;
      check.push(0);
      for (let k = 0; k < n; k++) check[k] ^= multiply(lead, generator[k + 1]);
    }
    data.push(block);
    checks.push(check);
  }
  bits.length = 0;
  for (const group of [data, checks]) {
    for (let i = 0; i < group[count - 1].length; i++)
      for (const b of group) if (i < b.length) write(b[i], 8);
  }
  return bits;
}

function bch(data, polynomial, length) {
  let rem = data;
  for (let i = 0; i < length; i++) {
    rem <<= 1;
    if (rem & (1 << length)) rem ^= polynomial;
  }
  return (data << length) | rem;
}

function template(version, mask) {
  const size = 17 + 4 * version;
  const rows = Array.from({ length: size }, () => Array(size).fill(null));
  function target(cx, cy, radius) {
    for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) {
      if (!rows[cy + y] || cx + x < 0 || cx + x >= size) continue;
      const r = Math.max(Math.abs(x), Math.abs(y));
      rows[cy + y][cx + x] = Number(radius === 4 ? r !== 2 && r !== 4 : r !== 1);
    }
  }
  for (let i = 0; i < size; i++) rows[6][i] = rows[i][6] = 1 - i % 2;
  target(3, 3, 4);
  target(size - 4, 3, 4);
  target(3, size - 4, 4);
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : 2 * Math.ceil((size - 13) / (2 * n - 2));
    const centers = [6];
    for (let i = 0; i < n - 1; i++) centers.push(size - 7 - i * step);
    for (const y of centers) for (const x of centers) {
      if ((x === 6 || y === 6) && (x + y === 12 || x + y === size - 1)) continue;
      target(x, y, 2);
    }
  }
  if (version >= 7) {
    const bits = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + i % 3, b = Math.floor(i / 3);
      rows[a][b] = rows[b][a] = (bits >> i) & 1;
    }
  }
  const format = bch(8 | mask, 0x537, 10) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const bit = (format >> i) & 1;
    rows[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = bit;
    rows[8][i < 8 ? size - i - 1 : i === 8 ? 7 : 14 - i] = bit;
  }
  rows[size - 8][8] = 1;
  return rows;
}

const masks = [
  (x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (x, y) => x*y % 2 + x*y % 3, (x, y) => (x*y % 2 + x*y % 3) % 2,
  (x, y) => ((x + y) % 2 + x*y % 3) % 2
];

function penalty(rows) {
  let score = 0, dark = 0;
  const n = rows.length;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const v = rows[y][x];
      dark += v;
      if (x && y && rows[y-1][x] === v && rows[y][x-1] === v && rows[y-1][x-1] === v) score += 3;
    }
    for (const line of [rows[y], rows.map(r => r[y])]) {
      const text = line.join('');
      for (const run of text.match(/0{5,}|1{5,}/g) || []) score += run.length - 2;
      score += 40 * (text.match(/00001011101|10111010000/g) || []).length;
    }
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / (n*n) - 10));
}

export function matrix(uri) {
  const bytes = new TextEncoder().encode(uri);
  for (let v = 1; v <= 40; v++) {
    const free = template(v, 0).flat().filter(cell => cell === null).length;
    const capacity = Math.floor(free / 8) - blocks[v] * parity[v];
    if (capacity < bytes.length + (v < 10 ? 2 : 3)) continue;
    const bits = encode(bytes, v, capacity);
    let best, lowest = Infinity;
    masks.forEach((mask, index) => {
      const rows = template(v, index), n = rows.length;
      let pos = 0, up = true;
      for (let col = n - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        for (let i = 0; i < n; i++) {
          const y = up ? n - 1 - i : i;
          for (const x of [col, col - 1]) {
            if (rows[y][x] === null) rows[y][x] = (bits[pos++] || 0) ^ Number(mask(x, y) === 0);
          }
        }
        up = !up;
      }
      const score = penalty(rows);
      if (score < lowest) { best = rows; lowest = score; }
    });
    return best;
  }
  return null;
}

export function draw({ svg, h }, uri) {
  const rows = matrix(uri);
  if (!rows) return h('p', { text: 'Address too long for QR. Enter the secret manually.' });
  const n = rows.length + 8;
  let d = '';
  rows.forEach((row, y) => row.forEach((bit, x) => {
    if (bit) d += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
  }));
  return svg('svg', { class: 'qr', viewBox: '0 0 ' + n + ' ' + n, role: 'img',
    'aria-label': 'Authenticator setup QR code', 'shape-rendering': 'crispEdges' },
    svg('rect', { width: n, height: n, fill: 'white' }), svg('path', { d, fill: 'black' }));
}

