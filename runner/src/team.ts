// Team mode: roles, members and saved teams (per category). The rules of a team turn live in engine.ts.
import { randomBytes } from 'node:crypto';
import type { Member, ProviderId, Role, Team } from './contract.ts';
import { ApiError } from './files.ts';
import type { Store } from './store.ts';

export const MAX_MEMBERS = 8;
export const MAX_ASSIGNS = 16;                 // per message from the person
export const ASSIGN_MS = 30 * 60 * 1000;       // the longest one assignment may take
export const TEAM_MS = 2 * 60 * 60 * 1000;     // all of a message's team work together
export const MAX_READERS = 3;                  // reading members at once in one conversation

// The built-in roles. Their briefs are written for the AI that plays the role; the person may change a brief.
export const BUILTIN_ROLES: Role[] = [
  { id: 'lead', title: 'Lead', writes: true, builtin: true,
    brief: 'You lead the team. Plan the work, give each part to the member whose role fits it with the tool assign, check what comes back, and put it together into the answer for the person. Do small things yourself; hand larger or specialist work to the others.' },
  { id: 'designer', title: 'Designer', writes: true, builtin: true,
    brief: 'You design what people see and use: screens, layouts, flows, colours, type and the words on the page. Work from the person\'s own words and the facts you are given, make clear choices that are easy to use, and say briefly why.' },
  { id: 'coder', title: 'Coder', writes: true, builtin: true,
    brief: 'You write and change code in the working folder. Keep to the project\'s existing style, make the smallest change that does the task completely, and run the tests or checks that show it works before you report what you changed.' },
  { id: 'workhorse', title: 'Workhorse', writes: true, builtin: true,
    brief: 'You do the bulk work that needs care more than invention: many similar edits, moving or renaming things, filling in data, repetitive checks. Do all of it exactly as asked, and report what you did and anything you could not do.' },
  { id: 'writer', title: 'Writer', writes: true, builtin: true,
    brief: 'You write text that people will read: documentation, messages, labels, letters. Write plainly and precisely in the language asked for, keep what the person said, and add no claims that are not in the facts you were given.' },
  { id: 'reviewer', title: 'Reviewer', writes: false, builtin: true,
    brief: 'You review work without changing it. Read the code, text or design you are pointed at and look for real problems: bugs, security holes, wrong facts, missed requirements. Report each finding with where it is and why it matters, the most important first, and say plainly when you find nothing.' },
  { id: 'researcher', title: 'Researcher', writes: false, builtin: true,
    brief: 'You find things out without changing anything. Read the files, the code and whatever else you can reach, and answer the question you were given. Keep what you checked apart from what you assume, and say where each fact comes from.' },
];
const BUILTIN = new Set(BUILTIN_ROLES.map((r) => r.id));

const PROVIDERS: ProviderId[] = ['claude', 'chatgpt', 'gemini'];

function str(v: unknown, what: string, max: number, min = 1): string {
  if (typeof v !== 'string') throw new ApiError(400, 'bad_request', `${what} must be text.`);
  const t = v.trim().replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').toWellFormed();
  if (t.length < min || t.length > max) throw new ApiError(400, 'bad_request', `${what} must have ${min} to ${max} characters.`);
  return t;
}

export class Roles {
  private store: Store;
  private now: () => number;
  constructor(store: Store, now: () => number) { this.store = store; this.now = now; }

  list(): Role[] {
    const rows = this.store.roleRows();
    const over = new Map(rows.filter((r) => r.builtin).map((r) => [r.id, r]));
    return [
      ...BUILTIN_ROLES.map((b) => ({ ...b, brief: over.get(b.id)?.brief ?? b.brief })),
      ...rows.filter((r) => !r.builtin && !BUILTIN.has(r.id)).map((r) => ({ id: r.id, title: r.title, brief: r.brief, writes: r.writes, builtin: false })),
    ];
  }

  get(id: string): Role | null {
    return this.list().find((r) => r.id === id) ?? null;
  }

  add(body: any): Role {
    body = body ?? {};
    const title = str(body.title, 'title', 40);
    const brief = str(body.brief, 'brief', 2000);
    if (typeof body.writes !== 'boolean') throw new ApiError(400, 'bad_request', 'writes must be true or false.');
    if (this.list().length >= 40) throw new ApiError(409, 'too_many', 'There are 40 roles already.');
    const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'role';
    const taken = new Set(this.list().map((r) => r.id));
    let id = base;
    for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
    const role: Role = { id, title, brief, writes: body.writes, builtin: false };
    this.store.putRole(role, this.now());
    return role;
  }

  patch(id: string, body: any): Role {
    const cur = this.get(id);
    if (!cur) throw new ApiError(404, 'not_found', 'No such role.');
    body = body ?? {};
    if (cur.builtin && (body.title !== undefined || body.writes !== undefined)) {
      throw new ApiError(400, 'builtin', 'A built-in role keeps its title and whether it writes; only its brief can change.');
    }
    const next: Role = {
      ...cur,
      title: body.title !== undefined ? str(body.title, 'title', 40) : cur.title,
      brief: body.brief !== undefined ? str(body.brief, 'brief', 2000) : cur.brief,
      writes: body.writes !== undefined ? (() => { if (typeof body.writes !== 'boolean') throw new ApiError(400, 'bad_request', 'writes must be true or false.'); return body.writes; })() : cur.writes,
    };
    this.store.putRole(next, this.now());
    return next;
  }

  remove(id: string): void {
    const cur = this.get(id);
    if (!cur) throw new ApiError(404, 'not_found', 'No such role.');
    if (cur.builtin) throw new ApiError(400, 'builtin', 'A built-in role cannot be removed.');
    if (this.store.listTeams().some((t) => t.members.some((m) => m.role === id)) || this.store.conversationsUsingRole(id) > 0) {
      throw new ApiError(409, 'in_use', 'A saved team or an open conversation uses this role.');
    }
    this.store.deleteRole(id);
  }
}

export function memberId(): string {
  return `m-${randomBytes(5).toString('hex')}`;
}

// Reserve explicit names first, then number role titles for unnamed members ("Coder", "Coder 2").
// An id is kept when it names an existing member of the same AI
// (its session stays); anything else gets a new id.
export function checkMembers(list: unknown, roles: Roles, defaultModel: (p: ProviderId) => string, keep: Member[] = []): Member[] {
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_MEMBERS) {
    throw new ApiError(400, 'bad_request', `members must hold 1 to ${MAX_MEMBERS} members; the first leads.`);
  }
  const used = new Set<string>();
  const key = (s: string) => s.toLowerCase().replace(/\s+/g, '-');
  const taken = new Set<string>();
  const names = list.map(x => {
    if (x?.name === undefined) return null;
    const name = str(x.name, 'Member name', 60).replace(/\s+/g, ' ');
    if (taken.has(key(name))) throw new ApiError(400, 'bad_request', 'Choose a unique member name for @mentions.');
    taken.add(key(name));
    return name;
  });
  return list.map((x: any, i) => {
    if (!x || typeof x !== 'object') throw new ApiError(400, 'bad_request', 'A member must be an object.');
    const role = roles.get(String(x.role ?? ''));
    if (!role) throw new ApiError(400, 'bad_request', `Unknown role: ${String(x.role ?? '')}.`);
    if (!PROVIDERS.includes(x.provider)) throw new ApiError(400, 'bad_request', 'Unknown provider.');
    if (x.model !== undefined && x.model !== null && (typeof x.model !== 'string' || x.model.length > 200)) throw new ApiError(400, 'bad_request', 'model must be a string.');
    if (x.effort !== undefined && x.effort !== null && (typeof x.effort !== 'string' || x.effort.length > 50)) throw new ApiError(400, 'bad_request', 'effort must be a string or null.');
    const old = typeof x.id === 'string' ? keep.find((k) => k.id === x.id && k.provider === x.provider) : undefined;
    let id = old && !used.has(old.id) ? old.id : memberId();
    while (used.has(id)) id = memberId();
    used.add(id);
    let name = names[i];
    if (!name) {
      name = role.title;
      for (let n = 2; taken.has(key(name)); n++) name = `${role.title} ${n}`;
      taken.add(key(name));
    }
    return {
      id, role: role.id, provider: x.provider as ProviderId,
      model: x.model || defaultModel(x.provider as ProviderId), effort: x.effort ?? null,
      name,
    };
  });
}

export class Teams {
  private store: Store;
  private roles: Roles;
  private defaultModel: (p: ProviderId) => string;
  private now: () => number;
  constructor(store: Store, roles: Roles, defaultModel: (p: ProviderId) => string, now: () => number) {
    this.store = store; this.roles = roles; this.defaultModel = defaultModel; this.now = now;
  }

  list(): Team[] { return this.store.listTeams(); }

  get(id: string): Team {
    const t = this.store.getTeam(id);
    if (!t) throw new ApiError(404, 'not_found', 'No such team.');
    return t;
  }

  add(body: any): Team {
    body = body ?? {};
    if (this.store.listTeams().length >= 50) throw new ApiError(409, 'too_many', 'There are 50 saved teams already.');
    const team: Team = { id: `t-${randomBytes(6).toString('hex')}`, name: str(body.name, 'name', 60), members: checkMembers(body.members, this.roles, this.defaultModel) };
    this.store.putTeam(team, this.now());
    return team;
  }

  patch(id: string, body: any): Team {
    const cur = this.get(id);
    body = body ?? {};
    const next: Team = {
      ...cur,
      name: body.name !== undefined ? str(body.name, 'name', 60) : cur.name,
      members: body.members !== undefined ? checkMembers(body.members, this.roles, this.defaultModel, cur.members) : cur.members,
    };
    this.store.putTeam(next, this.now());
    return next;
  }

  remove(id: string): void {
    this.get(id);
    this.store.deleteTeam(id);
  }
}
