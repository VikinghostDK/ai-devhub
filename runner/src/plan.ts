// Team work, the rules: which plan is right, what may start, what blocks what, when a review sends work back and
// when it may be resumed. No engine, no database, no clock: engine.ts asks and carries it out.
import type { Member, TaskState, TeamTask } from './contract.ts';

export const MAX_RETURNS = 2;                  // how often a reviewer can send a task back
export const TASK_MAX = 20_000;                // characters of one task's text
const TITLE_MAX = 80;

// What a task does next, or was doing when it was cut off: the work, a review of finished work, or the work again
// with the reviewer's findings. Kept with the task, so that finished work is never done twice.
export type Stage = 'work' | 'review' | 'return';
export interface StoredTask extends TeamTask {
  writes: boolean;                             // its member's role changes files
  stage: Stage;
  started: boolean;                            // a member has really begun it
  told: boolean;                               // the lead has its result
  resultId: string | null;                     // the message with the author's last finished work
  findingsId: string | null;                   // the message with the reviewer's last review
}

// What the page sees of it.
export function taskOut(t: StoredTask): TeamTask {
  const { writes: _w, stage: _s, started: _b, told: _t, resultId: _r, findingsId: _f, ...rest } = t;
  return rest;
}

const LIVE: ReadonlySet<TaskState> = new Set(['waiting', 'queued', 'running', 'reviewing']);
export const isLive = (t: Pick<TeamTask, 'state'>): boolean => LIVE.has(t.state);
export const isOpen = (t: Pick<TeamTask, 'state'>): boolean => t.state !== 'done';

export function titleOf(title: unknown, task: string): string {
  const given = typeof title === 'string' ? title.trim() : '';
  const t = (given || task.trim().split(/\r?\n/)[0]).replace(/\s+/g, ' ').trim().toWellFormed();
  const chars = [...t];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : t;
}

// A member id, then a role (the holder with the least to do, the first of equals; the lead last), then a member's name.
// not: left out when a role is asked for and somebody else holds it (the author, when a reviewer is chosen).
export function whoIs(members: Member[], to: unknown, load: ReadonlyMap<string, number> = new Map(), not?: string): Member | null {
  const norm = (s: string) => s.toLowerCase().trim().replace(/\s+/g, '-');
  const byId = members.find((m) => m.id === to);
  if (byId) return byId;
  const want = norm(String(to ?? ''));
  const holders = members.filter((m) => m.role === want);
  const free = holders.filter((m) => m.id !== members[0].id && m.id !== not);
  if (free.length) return free.reduce((a, b) => ((load.get(b.id) ?? 0) < (load.get(a.id) ?? 0) ? b : a));
  return holders[0] ?? members.find((m) => norm(m.name) === want) ?? null;
}

// ---- a plan -------------------------------------------------------------------------------------
export interface PlanContext {
  members: Member[];                           // members[0] leads
  writes(m: Member): boolean;
  tasks: ReadonlyMap<string, StoredTask>;      // every task of this group so far
  load: ReadonlyMap<string, number>;           // member id -> tasks it has now
  max: number; left: number;                   // assignments per message, and how many are left
  newId(): string;
}
export interface Planned {
  key: string; id: string; existing: StoredTask | null;
  member: Member; task: string; title: string; after: string[];   // after: task ids
  reviewer: Member | null;
}

const who = (members: Member[]): string => members.slice(1).map((m) => `${m.name} (${m.role})`).join(', ') || 'none besides you';
const short = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').slice(0, 60);

export function reviewerProblem(c: Pick<PlanContext, 'members' | 'writes'>, author: Member, reviewer: Member | null, asked: unknown): string | null {
  if (!reviewer) return `There is no member or role "${short(asked)}" in this team to review. Members: ${who(c.members)}.`;
  if (reviewer.id === author.id) return `${reviewer.name} cannot review its own work. Name another member in a reading role as the reviewer.`;
  if (reviewer.id === c.members[0].id) return 'You, the lead, cannot be the reviewer of a task: read the result yourself instead.';
  if (c.writes(reviewer)) return `${reviewer.name} has a writing role. A reviewer must have a reading role.`;
  return null;
}

// Why an open task cannot be continued, or null. asked: the member the lead named beside the task id, if any.
export function continueProblem(c: PlanContext, id: unknown, asked: unknown): string | null {
  const t = c.tasks.get(String(id));
  if (!t) return `There is no task with task_id "${short(id)}" in this work.`;
  if (t.state === 'done') return `The task "${t.title}" is finished already. Do not repeat it.`;
  if (isLive(t)) return `The task "${t.title}" is being worked on already.`;
  const m = c.members.find((x) => x.id === t.member);
  if (!m) return `The member that had the task "${t.title}" is not in the team any more. Give the work to another member as a new task.`;
  if (typeof asked === 'string' && asked.trim() && whoIs([c.members[0], m], asked)?.id !== m.id) {
    return `The task "${t.title}" belongs to ${m.name}. Leave the member out to continue it, or give the work to another member as a new task.`;
  }
  return null;
}

// The whole plan or nothing: every refusal is one plain sentence for the lead.
export function checkPlan(raw: unknown, c: PlanContext): { tasks: Planned[] } | { error: string } {
  const no = (error: string) => ({ error: `The plan was not started: ${error}` });
  if (!Array.isArray(raw) || !raw.length) return no('it has no tasks.');
  if (raw.length > c.max) return no(`it has ${raw.length} tasks; a plan can have at most ${c.max}.`);
  if (raw.length > c.left) return no(`it has ${raw.length} tasks, and only ${c.left} of the ${c.max} assignments of this message are left.`);
  const ids = new Map<string, string>();       // key -> task id
  for (const x of raw) {
    if (!x || typeof x !== 'object') return no('every task must be an object with key, member and task.');
    const key = typeof x.key === 'string' ? x.key.trim() : '';
    if (!key || key.length > 60) return no('every task needs a key: a short name of its own, at most 60 characters.');
    if (ids.has(key)) return no(`the key "${key}" is used twice.`);
    ids.set(key, x.task_id ? String(x.task_id) : c.newId());
  }
  if (new Set(ids.values()).size < ids.size) return no('the same task_id is in it twice.');
  const inPlan = new Set(ids.values());
  const load = new Map(c.load);
  const tasks: Planned[] = [];
  for (const x of raw) {
    const key = x.key.trim();
    const id = ids.get(key)!;
    const problem = x.task_id ? continueProblem(c, id, x.member) : null;
    if (problem) return no(problem);
    const existing = x.task_id ? c.tasks.get(id)! : null;
    const member = existing ? c.members.find((m) => m.id === existing.member)! : whoIs(c.members, x.member, load);
    if (!member) return no(`there is no member or role "${short(x.member)}" in this team. Members: ${who(c.members)}.`);
    if (member.id === c.members[0].id) return no(`the task "${key}" is for you, the lead: do that part yourself.`);
    const text = existing?.task ?? (typeof x.task === 'string' ? x.task.trim().toWellFormed() : '');
    if (!text) return no(`the task "${key}" is empty: write what the member should do.`);
    if (text.length > TASK_MAX) return no(`the task "${key}" is longer than ${TASK_MAX.toLocaleString('en-US')} characters.`);
    load.set(member.id, (load.get(member.id) ?? 0) + 1);

    let after: string[] = existing?.after ?? [];
    if (x.after !== undefined && x.after !== null) {
      if (!Array.isArray(x.after)) return no(`"after" of the task "${key}" must be a list of keys.`);
      const unknown = x.after.find((k: unknown) => typeof k !== 'string' || !ids.has(k.trim()));
      if (unknown !== undefined) return no(`the task "${key}" waits for "${short(unknown)}", which is not a key in this plan.`);
      after = [...new Set<string>(x.after.map((k: string) => ids.get(k.trim())!))];
    } else {
      const missing = missingDependency(existing, c.tasks, inPlan);
      if (missing) return no(`the task "${key}" needs "${missing.title}", which is not finished. Put that in the plan too (task_id "${missing.id}"), or give this task its own "after".`);
    }

    let reviewer: Member | null = null;
    if (typeof x.reviewer === 'string' && x.reviewer.trim()) {
      reviewer = whoIs(c.members, x.reviewer, load, member.id);
      const wrong = reviewerProblem(c, member, reviewer, x.reviewer);
      if (wrong) return no(`${key}: ${wrong}`);
    }
    tasks.push({ key, id, existing, member, task: text, title: existing?.title ?? titleOf(x.title, text), after, reviewer });
  }
  const loop = findCycle(tasks);
  if (loop) return no(`these tasks wait for each other: ${loop.join(', ')}.`);
  return { tasks };
}

// A task it needs that is neither finished nor coming.
export function missingDependency(t: StoredTask | null, tasks: ReadonlyMap<string, StoredTask>, inPlan: ReadonlySet<string> = new Set()): StoredTask | null {
  for (const id of t?.after ?? []) {
    const d = tasks.get(id);
    if (d && d.state !== 'done' && !isLive(d) && !inPlan.has(id)) return d;
  }
  return null;
}

// The keys of the tasks that can never start because they wait for each other; null when there are none.
function findCycle(tasks: Planned[]): string[] | null {
  let left = tasks;
  for (;;) {
    const ids = new Set(left.map((t) => t.id));
    const next = left.filter((t) => t.after.some((id) => ids.has(id)));
    if (!next.length) return null;
    if (next.length === left.length) {
      // What only waits for the loop is not part of it.
      let core = next;
      for (;;) {
        const needed = new Set(core.flatMap((t) => t.after));
        const inner = core.filter((t) => needed.has(t.id));
        if (inner.length === core.length) return core.map((t) => t.key);
        core = inner;
      }
    }
    left = next;
  }
}

// ---- running it ---------------------------------------------------------------------------------
// What the waiting tasks can do now. A task whose need ended without being done is blocked, and so is what waits for it.
export function settleWaiting(tasks: ReadonlyMap<string, StoredTask>): { ready: string[]; blocked: { id: string; by: string }[] } {
  const waiting = [...tasks.values()].filter((t) => t.state === 'waiting');
  const blocked = new Map<string, string>();
  for (let more = true; more;) {
    more = false;
    for (const t of waiting) {
      if (blocked.has(t.id)) continue;
      const by = t.after.find((id) => { const d = tasks.get(id); return !d || blocked.has(id) || (!isLive(d) && d.state !== 'done'); });
      if (by !== undefined) { blocked.set(t.id, by); more = true; }
    }
  }
  return {
    ready: waiting.filter((t) => !blocked.has(t.id) && t.after.every((id) => tasks.get(id)?.state === 'done')).map((t) => t.id),
    blocked: [...blocked].map(([id, by]) => ({ id, by })),
  };
}

export type Verdict = 'approved' | 'changes' | null;
// Only the last line the reviewer wrote itself counts. A quoted line ("> VERDICT: …") is somebody else's.
export function verdictOf(text: string): Verdict {
  const last = text.trimEnd().split(/\r?\n/).at(-1) ?? '';
  const m = /^[\s*_`]*VERDICT:[\s*_`]*(APPROVED|CHANGES NEEDED)[\s*_`.]*$/i.exec(last);
  return !m ? null : m[1].toUpperCase() === 'APPROVED' ? 'approved' : 'changes';
}

export function newReview(by: string): NonNullable<TeamTask['review']> {
  return { by, round: 0, max: MAX_RETURNS, verdict: null };
}

// A finished review: the task is done, or goes back to its author.
export function afterReview(review: NonNullable<TeamTask['review']>, verdict: Verdict):
  { next: 'done' | 'return'; review: NonNullable<TeamTask['review']>; reason: string | null } {
  if (verdict === 'approved') return { next: 'done', review: { ...review, verdict }, reason: null };
  if (verdict === null) return { next: 'done', review: { ...review, verdict }, reason: 'The reviewer gave no clear verdict, so this is not approved.' };
  if (review.round < review.max) return { next: 'return', review: { ...review, round: review.round + 1, verdict }, reason: null };
  return { next: 'done', review: { ...review, verdict }, reason: `The reviewer did not approve this, also after ${review.max} returns.` };
}

// ---- resuming -----------------------------------------------------------------------------------
export interface ResumeFacts {
  projectGone: boolean;
  leadId: string | null;                       // who wrote the answer this work belongs to
  members: Member[];                           // of the conversation now
  open: StoredTask[];
  signedOut(m: Member): string | null;         // a sentence, or null
  limited(m: Member): string | null;
}

// Why the newest unfinished work cannot go on now, in words for the person; null when it can.
export function resumeProblem(f: ResumeFacts): string | null {
  if (f.projectGone) return 'The project of this conversation is in the trash or gone. Restore it, or choose another project first.';
  const lead = f.members[0];
  if (!lead || !f.members.some((m) => m.id === f.leadId)) return 'The member that led this work is not in the team any more.';
  if (lead.id !== f.leadId) return `${f.members.find((m) => m.id === f.leadId)!.name}, who led this work, does not lead the team now.`;
  const stopper = f.signedOut(lead) ?? f.limited(lead);
  if (stopper) return stopper;
  const orphan = f.open.find((t) => !f.members.some((m) => m.id === t.member));
  return orphan ? `The member that had "${orphan.title}" is not in the team any more. Choose who does it.` : null;
}

// Why an open task cannot go to this member, or null.
export function handOverProblem(t: StoredTask | undefined, to: Member | undefined, members: Member[], writes: (m: Member) => boolean): string | null {
  if (!t || !isOpen(t)) return 'One of the tasks is not open any more.';
  if (!to) return `Choose a member of the team for "${t.title}".`;
  if (to.id === t.member) return null;
  if (to.id === members[0].id) return `${to.name} leads the team and hands the work out. Choose another member for "${t.title}".`;
  if (t.writes && !writes(to)) return `${to.name} only reads, and "${t.title}" changes files. Choose a member in a writing role.`;
  if (t.review?.by === to.id) return `${to.name} reviews "${t.title}", so it cannot do that task as well.`;
  return null;
}
