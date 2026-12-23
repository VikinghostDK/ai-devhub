// A bounded line diff for Review changes. No looks and no DOM here.
// Lines keep their line ending, so a changed ending or a missing last newline is a change too.

export const LIMITS = { chars: 1_000_000, lines: 20_000, edits: 1_000 };

const split = (text) => text.match(/[^\n]*\n|[^\n]+$/g) || [];

/** Myers' shortest edit script: the matching pairs [i, j] in order, or null above `most` edits. */
function matches(x, y, most) {
  const n = x.length, m = y.length;
  if (!n || !m) return [];
  const max = Math.min(n + m, most), off = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) { i++; j++; }
      v[off + k] = i;
      if (i >= n && j >= m) { found = d; break; }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;
  const pairs = [];
  let i = n, j = m;
  for (let d = found; d > 0; d--) {
    const before = trace[d - 1], at = (k) => before[k + d - 1], k = i - j;
    const from = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const pi = at(from), pj = pi - from;
    while (i > pi && j > pj) pairs.push([--i, --j]);
    i = pi; j = pj;
  }
  while (i > 0 && j > 0) pairs.push([--i, --j]);
  return pairs.reverse();
}

/**
 * { rows, simplified } with rows { type: 'same' | 'del' | 'add', a, b, text }: a and b are the old and new
 * line numbers. null when the text is too large. simplified: too many edits to align, so the changed part
 * is given as one removed block and one added block (still correct, only less precise).
 */
export function diffLines(before, after, limits = LIMITS) {
  const old = before ?? '', now = after ?? '';
  if (old.length + now.length > limits.chars) return null;
  const a = split(old), b = split(now);
  if (a.length + b.length > limits.lines) return null;
  const ids = new Map();
  const id = (line) => { if (!ids.has(line)) ids.set(line, ids.size); return ids.get(line); };
  const x = a.map(id), y = b.map(id);
  let start = 0, endA = x.length, endB = y.length;
  while (start < endA && start < endB && x[start] === y[start]) start++;
  while (endA > start && endB > start && x[endA - 1] === y[endB - 1]) { endA--; endB--; }
  const pairs = matches(x.slice(start, endA), y.slice(start, endB), limits.edits);

  const rows = [];
  let i = 0, j = 0;
  const same = () => { rows.push({ type: 'same', a: i + 1, b: j + 1, text: a[i] }); i++; j++; };
  const change = (toA, toB) => {
    while (i < toA) { rows.push({ type: 'del', a: i + 1, b: null, text: a[i] }); i++; }
    while (j < toB) { rows.push({ type: 'add', a: null, b: j + 1, text: b[j] }); j++; }
  };
  while (i < start) same();
  for (const [p, q] of pairs || []) { change(start + p, start + q); same(); }
  change(endA, endB);
  while (i < a.length) same();
  return { rows, simplified: !pairs };
}

/** The rows with long unchanged stretches replaced by { fold: rows }. */
export function foldRows(rows, context = 3, least = 4) {
  const out = [];
  for (let i = 0; i < rows.length;) {
    if (rows[i].type !== 'same') { out.push(rows[i++]); continue; }
    let end = i;
    while (end < rows.length && rows[end].type === 'same') end++;
    const from = i ? i + context : 0, to = end < rows.length ? end - context : end;
    if (to - from >= least) {
      for (; i < from; i++) out.push(rows[i]);
      out.push({ fold: rows.slice(from, to) });
      i = to;
    }
    for (; i < end; i++) out.push(rows[i]);
  }
  return out;
}

/** 'crlf', 'lf', 'mixed', or null when the text has no line endings. */
export function lineEndings(text) {
  const crlf = /\r\n/.test(text ?? ''), lf = /(^|[^\r])\n/.test(text ?? '');
  return crlf && lf ? 'mixed' : crlf ? 'crlf' : lf ? 'lf' : null;
}

/** What a list of FileSummary adds up to. Undone files count as restored, not as changed lines; the line
 *  counts are null when one of them is unknown, never a partial sum. */
export function summarize(files) {
  const text = files.filter((f) => !f.restored && !f.binary);
  const known = text.length > 0 && text.every((f) => Number.isFinite(f.additions) && Number.isFinite(f.deletions));
  const sum = (k) => (known ? text.reduce((n, f) => n + f[k], 0) : null);
  return { files: files.length, restored: files.filter((f) => f.restored).length, additions: sum('additions'), deletions: sum('deletions') };
}
