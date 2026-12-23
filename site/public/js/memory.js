// Project memory without looks: the limits, the kinds of entries, searching, and what a changed revision
// means for text that is still being written. Requests are in client.js (loadMemory, saveMemory).
// Lengths are JavaScript string lengths, as the runner counts them.

export const LIMITS = { entries: 40, text: 2000, total: 12000 };
export const KINDS = [
  { id: 'instruction', label: 'Instruction', icon: 'pin', example: 'Run the tests before saying a change is finished.' },
  { id: 'decision', label: 'Decision', icon: 'check', example: 'Use SQLite for the offline cache.' },
  { id: 'note', label: 'Note', icon: 'text', example: 'The staging site is rebuilt every night at 02:00.' },
];
export const kindOf = (id) => KINDS.find((k) => k.id === id) || KINDS[2];

const lines = (text) => String(text).replace(/\r\n?/g, '\n').trim();   // a textarea only knows \n
export const same = (a, b) => !!a && !!b && a.kind === b.kind && a.enabled === b.enabled && lines(a.text) === lines(b.text);
export const total = (entries) => entries.reduce((n, e) => n + e.text.length, 0);
export const shared = (entries) => entries.filter((e) => e.enabled).length;

/** The entry in its old place, or at the end when it is new. Never changes the list it was given. */
export const put = (entries, entry) => (entries.some((e) => e.id === entry.id)
  ? entries.map((e) => (e.id === entry.id ? entry : e)) : [...entries, entry]);
export const without = (entries, id) => entries.filter((e) => e.id !== id);

/** Entries whose text or kind contains every word of the query. */
export function find(entries, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    const text = (kindOf(e.kind).label + '\n' + e.text).toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

const number = (n) => n.toLocaleString('en-US');

/** Why this entry cannot be saved into the list, as a sentence; '' when it can. */
export function problem(entries, entry) {
  const others = without(entries, entry.id), text = entry.text.trim();
  if (!text) return 'Write something to save.';
  if (text.length > LIMITS.text) return `This entry is over the limit of ${number(LIMITS.text)} characters by ${number(text.length - LIMITS.text)}.`;
  if (others.length >= LIMITS.entries) return `This project already has ${LIMITS.entries} entries. Delete one to add another.`;
  const over = total(others) + text.length - LIMITS.total;
  if (over > 0) return `The project would be over its limit of ${number(LIMITS.total)} characters by ${number(over)}. Shorten or delete an entry; paused ones count too.`;
  return '';
}

/**
 * After a conflict the latest memory was read again. base: the entry as the editor opened it (null: new),
 * draft: what is in the editor, latest: the entry as it is saved now (undefined: not there).
 *   saved    the latest version says the same as the draft (also: an earlier save whose answer was lost)
 *   removed  deleted elsewhere meanwhile
 *   changed  edited elsewhere meanwhile: show it before anything replaces it
 *   kept     only other entries changed
 */
export function reconcile(base, draft, latest) {
  if (same(latest, draft)) return 'saved';
  if (!latest) return base ? 'removed' : 'kept';
  return same(base, latest) ? 'kept' : 'changed';
}
