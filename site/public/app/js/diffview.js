// What Review changes and Git share: how a changed file is named and counted, and the table with its diff.
// File names and contents are text nodes only. The diff itself: /js/diff.js.

const KIND = {
  added: { icon: 'add', label: 'Added' },
  modified: { icon: 'edit', label: 'Modified' },
  deleted: { icon: 'minus', label: 'Deleted' },
  renamed: { icon: 'move', label: 'Renamed' },
  conflict: { icon: 'alert', label: 'Conflict' },
};
const BATCH = 1500, UNFOLD = 400, LONG_LINE = 4000;

export const plural = (n, word) => n.toLocaleString('en-US') + ' ' + word + (n === 1 ? '' : 's');

export default function diffView(ctx) {
  const { h, icon } = ctx.dom;
  const { diffLines, foldRows, lineEndings } = ctx.diff;

  const labelOf = (f) => (KIND[f?.status] || KIND.modified).label;
  const nameParts = (path) => { const i = path.lastIndexOf('/'); return [path.slice(0, i + 1), path.slice(i + 1)]; };
  function counts(f) {
    return Number.isFinite(f.additions) && Number.isFinite(f.deletions) && h('span', { class: 'changeCounts' },
      h('span', { class: 'added', text: '+' + f.additions }), h('span', { class: 'removed', text: '−' + f.deletions }));
  }
  function typeIcon(f) {
    const kind = KIND[f.status] || KIND.modified;
    return h('span', { class: 'changeType', 'data-status': f.status, title: kind.label }, icon(kind.icon, 14), h('span', { class: 'visuallyHidden', text: kind.label }));
  }
  /** The two lines of a file in the list. */
  function name(path) {
    const [dir, file] = nameParts(path);
    return h('span', { class: 'changeName' }, h('strong', { class: 'cut', text: file }), dir && h('small', { class: 'cut', text: dir.slice(0, -1) }));
  }
  /** The whole path, above the diff. */
  function pathOf(path) {
    const [dir, file] = nameParts(path);
    return h('span', { class: 'changesPath' }, dir && h('span', { text: dir }), h('strong', { text: file }));
  }

  const note = (head, text, action) => h('div', { class: 'changesState' }, h('strong', { text: head }), text && h('p', { text }), action);

  /** The nodes for one file's texts { before, after }. `code`: the scrolling region they are put in. */
  function contents(d, f, code) {
    if (f.binary) return note('Binary file', 'Its contents can’t be shown as text.');
    if ((f.status !== 'added' && typeof d.before !== 'string') || (f.status !== 'deleted' && typeof d.after !== 'string')) {
      return note('Contents not available', 'This file’s text wasn’t captured, for example because of its size.');
    }
    const before = d.before ?? '', after = d.after ?? '';
    if (!before && !after) return note('Empty file', f.status === 'deleted' ? 'The deleted file had no contents.' : 'The file has no contents.');
    if (before === after) return note('No text changes', 'The contents are the same before and after.');
    const diff = diffLines(before, after);
    if (!diff) return note('Too large to compare here', 'Open the file in Files to see its current contents.');
    const was = lineEndings(before), is = lineEndings(after);
    return [diff.simplified && h('p', { class: 'changesHint', text: 'Many lines changed, so removed and added lines are grouped together.' }),
      was && is && was !== is && h('p', { class: 'changesHint', text: `Line endings changed from ${was.toUpperCase()} to ${is.toUpperCase()}.` }), table(foldRows(diff.rows), code)];
  }

  function line(r) {
    let text = r.text.replace(/\r?\n$/, '');
    const more = text.length - LONG_LINE;
    if (more > 0) text = text.slice(0, LONG_LINE);
    return h('tr', { class: r.type }, h('td', { class: 'num', text: r.a ?? '' }), h('td', { class: 'num', text: r.b ?? '' }),
      h('td', { class: 'sign', text: r.type === 'add' ? '+' : r.type === 'del' ? '−' : '' }),
      h('td', { class: 'line' }, text, more > 0 && h('i', { text: ` … ${plural(more, 'more character')}` }),
        !r.text.endsWith('\n') && h('i', { text: ' No newline at end of file' })));
  }
  function table(items, code) {
    const body = h('tbody');
    /** A row with one button that puts more rows in its own place. */
    function more(cls, text, next) {
      const tr = h('tr', { class: cls }, h('td', { colspan: 4 }, h('button', { type: 'button', onclick: () => {
        tr.replaceWith(...next());
        code.focus({ preventScroll: true });
      } }, icon('down', 13), text)));
      return tr;
    }
    const fold = (rows) => more('fold', plural(rows.length, 'unchanged line'),
      () => [...rows.slice(0, UNFOLD).map(line), ...(rows.length > UNFOLD ? [fold(rows.slice(UNFOLD))] : [])]);
    const batch = (from) => {
      const out = items.slice(from, from + BATCH).map((x) => (x.fold ? fold(x.fold) : line(x)));
      const left = items.length - from - BATCH;
      if (left > 0) out.push(more('fold', `Show more · ${plural(left, 'row')} left`, () => batch(from + BATCH)));
      return out;
    };
    body.append(...batch(0));
    return h('table', { 'aria-label': 'Line changes: old line, new line, change, text' }, body);
  }

  return { labelOf, counts, typeIcon, name, pathOf, note, contents };
}
