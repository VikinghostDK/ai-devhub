// Team tasks and resume: every rule and every sentence, without DOM (looks: app/js/tasksview.js).
// Shapes: TeamTask and team.resume in runner/src/contract.ts. Times are unix ms, except a provider's own
// limit windows (LimitWindow.resetsAt), which are unix seconds.

const TROUBLE = ['failed', 'limit', 'signed_out', 'stopped', 'interrupted', 'blocked'];

/** What a runner sends as `team`, or an empty team for one that knows no tasks. */
export function teamFrom(raw) {
  return { tasks: Array.isArray(raw?.tasks) ? raw.tasks : [], resume: raw?.resume || null };
}

/** Tasks by group, in the order they were given: the place in its group is a task's number. */
export function byGroup(tasks) {
  const groups = new Map();
  for (const t of tasks || []) groups.has(t.group) ? groups.get(t.group).push(t) : groups.set(t.group, [t]);
  return groups;
}

/** "14:00" today, "24 Dec, 14:00" on another day; '' for a time that is unknown or over. */
export function resetTime(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= now) return '';
  const d = new Date(at), time = d.toTimeString().slice(0, 5);
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' + time;
}

/** A runner's sentence for people: its exact UTC times become the reader's own. */
export function localTimes(text, now = Date.now()) {
  return String(text ?? '').replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (iso) => {
    const d = new Date(iso);
    return resetTime(d.getTime(), now) || d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' + d.toTimeString().slice(0, 5);
  });
}

const limitText = (at, now) => { const time = resetTime(at, now); return 'Limit reached' + (time ? ', resets ' + time : ''); };

/** Done, and nobody who was asked to review it withheld the approval. */
export const approved = (t) => t.state === 'done' && (!t.review || t.review.verdict === 'approved');
export const isOpen = (t) => t.state !== 'done';
export const needsAttention = (t) => TROUBLE.includes(t.state) || (t.state === 'done' && !approved(t));

/** The numbers of the tasks this one needs that are not done. */
function unmet(task, tasks) {
  return (task.after || []).map((id) => tasks.findIndex((t) => t.id === id))
    .filter((i) => i >= 0 && isOpen(tasks[i])).map((i) => i + 1).sort((a, b) => a - b).join(', ');
}

/** A task's state in words. asking: one of its messages waits for the person's decision. */
export function stateText(task, tasks = [task], { now = Date.now(), asking = false } = {}) {
  if (asking) return 'Needs approval';
  switch (task.state) {
    case 'waiting': { const n = unmet(task, tasks); return n ? 'Waiting for ' + n : 'Waiting'; }
    case 'blocked': { const n = unmet(task, tasks); return n ? 'Blocked by ' + n : 'Blocked'; }
    case 'queued': return 'Queued';
    case 'running': return 'Working';
    case 'reviewing': return 'In review';
    case 'done': return approved(task) ? 'Done' : 'Done, not approved';
    case 'limit': return limitText(task.resetsAt, now);
    case 'signed_out': return 'Signed out';
    case 'stopped': return 'Stopped';
    case 'interrupted': return 'Interrupted';
    case 'failed': return 'Failed';
    default: return String(task.state);
  }
}

/** "Returned 1 of 2" for a task its reviewer sent back. */
export function returned(task) {
  const r = task.review;
  return r && r.round > 0 ? `Returned ${Math.min(r.round, r.max)} of ${r.max}` : '';
}

/** Why a task needs a look; '' for one that does not. */
export function reasonText(task) {
  if (!needsAttention(task)) return '';
  if (task.reason) return localTimes(task.reason);
  if (task.state === 'blocked') return 'A task it needs did not finish, so it never started.';
  if (task.state !== 'done') return '';
  return task.review.verdict === 'changes' ? 'The reviewer still asks for changes.' : 'The reviewer gave no clear approval.';
}

/** "3 of 7 tasks are not finished." */
export function openText(open, total) {
  if (total < open || !total) return open === 1 ? '1 task is not finished.' : open + ' tasks are not finished.';
  if (total === 1) return 'The task is not finished.';
  return `${open} of ${total} tasks ${open === 1 ? 'is' : 'are'} not finished.`;
}

/** The offer to resume, once nothing runs any more: events can arrive just before or after each other. */
export function resumeOffer(current) {
  const resume = current?.team?.resume;
  if (!resume || current.conversation.busy) return null;
  return current.messages.some((m) => m.status === 'running' || m.status === 'queued') ? null : resume;
}

// ---- Who does it ----------------------------------------------------------------------------------

/** What keeps a member from working now: { text, until } (until: the time it ends, or ''), or null. */
export function memberTrouble(member, { providers = [], tasks = [], members = [], now = Date.now() } = {}) {
  const p = providers.find((x) => x.id === member.provider);
  if (p && p.signedIn === false) return { text: 'Signed out', until: '' };
  // The reset time a task was given is the surest; else what the vendor's own numbers say.
  const providerOf = (id) => members.find((m) => m.id === id)?.provider;
  const known = tasks.filter((t) => t.state === 'limit' && providerOf(t.member) === member.provider && t.resetsAt > now).map((t) => t.resetsAt);
  const full = (p?.limits || []).filter((l) => Number(l.usedPercent) >= 100 && (l.resetsAt == null || l.resetsAt * 1000 > now));
  if (!known.length && !full.length) return null;
  const times = known.length ? known : full.filter((l) => l.resetsAt != null).map((l) => l.resetsAt * 1000);
  const at = times.length ? Math.max(...times) : null;
  return { text: limitText(at, now), until: resetTime(at, now) };
}

/** Whether a task is for a member who may write; null when that is no longer known. */
export function taskWrites(task, { members = [], messages = [], roleOf = () => null }) {
  const role = messages.find((m) => task.messageIds?.includes(m.id) && m.member === task.member)?.role
    ?? members.find((m) => m.id === task.member)?.role;
  return roleOf(role)?.writes ?? null;
}

/** Every member as a choice for this task: { member, note, refused, hint }. A refused one cannot be chosen; hint: said once chosen. */
export function candidates(task, context) {
  const { members = [], roleOf = () => null } = context;
  const writes = taskWrites(task, context);
  return members.map((member, i) => {
    const refused = member.id === task.member ? '' : i === 0 ? 'Leads the team' :
      member.id === task.review?.by ? 'Reviews this task' : writes && roleOf(member.role)?.writes === false ? 'Read only' : '';
    const trouble = memberTrouble(member, context);
    return { member, refused, note: refused || trouble?.text || '',
      hint: refused || !trouble ? '' : `${member.name} cannot work ${trouble.until ? 'before ' + trouble.until : 'right now'}.` };
  });
}

/** Only what the person changed, and only for tasks that are still open: the body of the request. */
export function handovers(open, choices) {
  const out = {};
  for (const t of open) if (choices[t.id] && choices[t.id] !== t.member) out[t.id] = choices[t.id];
  return out;
}

/** Open tasks whose member has left the team and that nobody else was chosen for. */
export function orphans(open, members, choices = {}) {
  const here = new Set(members.map((m) => m.id));
  return open.filter((t) => !here.has(choices[t.id] || t.member));
}

/**
 * Why resume is not possible now, or ''. The runner's reason counts, with one exception: when a member has
 * left the team, choosing someone else is the way on. The lead must be able to work either way.
 */
export function blockedReason(resume, open, context, choices = {}) {
  const { members = [] } = context;
  if (!resume.reason) return '';
  const left = orphans(open, members);
  if (!left.length || orphans(open, members, choices).length) return localTimes(resume.reason);
  return !members.length || memberTrouble(members[0], context) ? localTimes(resume.reason) : '';
}

/** A refusal in plain words: the runner's own sentence when it has one. */
export function refusalText(e) {
  if (!e || e.status === 0) return 'The connection failed, so it is not certain that the team resumed. Look at the conversation before you try again.';
  const own = e.message && e.message !== e.code ? e.message : '';
  return localTimes(own) || {
    busy: 'The team is already working.',
    stale: 'The conversation has moved on since this was offered.',
    cannot_resume: 'The team cannot resume now.',
    bad_member: 'One of the chosen members cannot take that task. Choose someone else.',
  }[e.code] || 'The team could not resume. Try again.';
}
