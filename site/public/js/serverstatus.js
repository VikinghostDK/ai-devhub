// The words of the Server page: from the state the site gives (GET /api/account/server) to plain sentences.
// No page and no requests in here, so it is tested on its own. What counts as a problem is not decided
// here: the server says it (level and notes). Times in the state are seconds since 1970.

export const HEADLINES = { ok: 'Everything is working', attention: 'Needs attention', problem: 'Something is wrong' };

const two = (n) => String(n).padStart(2, '0');
const plural = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');

/** "today 03:46", "yesterday 03:46", "20 Dec 03:46", "20 Dec 2025": the browser's own time zone. */
export function when(seconds, now = Date.now()) {
  if (!Number.isFinite(seconds)) return '';
  const d = new Date(seconds * 1000), today = new Date(now), yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const clock = two(d.getHours()) + ':' + two(d.getMinutes());
  if (d.toDateString() === today.toDateString()) return 'today ' + clock;
  if (d.toDateString() === yesterday.toDateString()) return 'yesterday ' + clock;
  if (d.getFullYear() !== today.getFullYear()) return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' ' + clock;
}

/** "3 days", "5 hours", "2 minutes": the largest whole unit. */
export function span(seconds) {
  if (!Number.isFinite(seconds)) return '';
  if (seconds >= 86400) return plural(Math.floor(seconds / 86400), 'day');
  if (seconds >= 3600) return plural(Math.floor(seconds / 3600), 'hour');
  return plural(Math.max(1, Math.floor(seconds / 60)), 'minute');
}

const GB = 1024 ** 3;
export function size(bytes) {
  if (!Number.isFinite(bytes)) return '';
  return bytes >= GB ? (bytes / GB).toFixed(1) + ' GB' : bytes >= 1024 ** 2 ? Math.round(bytes / 1024 ** 2) + ' MB' : Math.ceil(bytes / 1024) + ' KB';
}

const known = (...parts) => parts.filter(Boolean).join(' · ');

export const TAB_STATES = { running: 'Running', stopped: 'Stopped', failed: 'Failed', 'not answering': 'Not answering' };
export function tabLine(t, at) {
  return known(t.version && 'Version ' + t.version + (t.current ? '' : ', older than installed'),
    Number.isFinite(t.since) && Number.isFinite(at) && 'up ' + span(at - t.since),
    Number.isFinite(t.memory) && size(t.memory) + (t.memoryMax ? ' of ' + size(t.memoryMax) : '') + ' memory',
    t.busy && 'an AI is working');
}

const sameDay = (a, b) => a && b && a.day && a.day === b.day;
/** { text, more }: the last backup that passed its check, and what else is worth knowing. */
export function backupLines(b, now) {
  if (!b || (!b.last && !b.lastGood)) return { text: b?.running ? 'The first backup is being made.' : 'No backup yet. The first one is made during the night.', more: '' };
  const { last, lastGood } = b;
  const bytes = last?.ok && sameDay(last, lastGood) ? size(last.bytes) : '';
  const text = lastGood ? 'Last checked backup: ' + (when(lastGood.finished, now) || lastGood.day) + (bytes ? ', ' + bytes : '') : 'No good backup yet.';
  const failed = last && !last.ok && !b.running;
  return { text, more: known(b.running && 'A backup is being made now.', b.days > 0 && plural(b.days, 'day') + ' kept', Number.isFinite(b.freeBytes) && size(b.freeBytes) + ' free',
    failed && (lastGood ? 'The one after it did not work' : 'The last one did not work') + (last.message ? ': ' + last.message : '.')) };
}
export function offsiteLines(o, now) {
  if (!o || !o.configured) {
    return { text: 'Not set up. The backups are on this machine only, so if its disk breaks they are gone too. The guide explains how to add a copy.', more: '' };
  }
  const to = o.to ? ' to ' + o.to : '';
  const failed = o.last && !o.last.ok && !o.running;
  return { text: o.lastGood ? 'Last copy' + to + ': ' + (when(o.lastGood.finished, now) || o.lastGood.day) : 'No copy' + to + ' yet.',
    more: known(o.running && 'A copy is being made now.', failed && 'The last try did not work' + (o.last.message ? ': ' + o.last.message : '.')) };
}

export const TOOL_STATES = { ok: 'Installed', missing: 'Missing', off: 'Not installed', failed: 'Did not work', working: 'Working…' };
export function toolLine(t) { return known(t.version && 'Version ' + t.version, t.message); }
/** What its button does: the AI programs are updated, the rest is installed. */
export const toolAction = (t) => (t.id === 'programs' ? 'Update' : t.state === 'failed' ? 'Try again' : 'Install');

/** [[name, value]]: only what the server could tell. */
export function machineFacts(d, now) {
  const s = d.server || {}, u = d.upgrade;
  return [
    ['AI DevHub', known(d.installed && 'Version ' + d.installed, u && u.at && (u.ok ? 'updated ' + when(u.at, now) : 'the update to ' + (u.to || 'a new version') + ' did not work (' + when(u.at, now) + ')'))],
    ['Disk', Number.isFinite(s.diskFree) && size(s.diskFree) + ' free' + (s.diskTotal ? ' of ' + size(s.diskTotal) : '')],
    ['Memory', Number.isFinite(s.memUsed) && size(s.memUsed) + ' in use' + (s.memTotal ? ' of ' + size(s.memTotal) : '')],
    ['Processor', known(s.cpus && plural(s.cpus, 'core'), Number.isFinite(s.load1) && s.cpus && (s.load1 >= s.cpus ? 'very busy' : s.load1 >= s.cpus / 2 ? 'busy' : 'calm'))],
    ['Running for', span(s.uptime)],
  ].filter(([, v]) => v);
}
export const SERVICE_STATES = { running: 'Running', stopped: 'Stopped', failed: 'Failed', off: 'Off' };

/** Something is under way, so the page looks again soon. */
export function working(d) {
  return !!d && (!!d.backup?.running || !!d.offsite?.running || d.tools.some((t) => t.state === 'working'));
}
