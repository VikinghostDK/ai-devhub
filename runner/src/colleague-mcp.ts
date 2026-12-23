// The lead's extra tools, as a stdio MCP server that runs inside the lead's box like the gate: ask_colleague in lead
// mode (AIWS_COLLEAGUES), and assign and assign_plan in team mode (AIWS_TEAM, the lead only). It only passes the question or the task
// to the runner over the turn's socket (AIWS_COLLEAGUE_SOCKET) and waits; the runner shows it, the engine runs the
// colleague or member, and the answer or result comes back as the tool's result.
// No imports beyond node:net and node:readline, so it runs from a single bound file.
//
// Waiting: while a question is open the server sends MCP progress notifications every 20 s when the caller gave
// a progress token. Where a program does not wait long enough (AIWS_COLLEAGUE_SLICE_S > 0), the tool returns
// after that many seconds with a ticket and a plain request to call again with it; the question is not asked
// twice, the next call just goes on waiting.
import net from 'node:net';
import readline from 'node:readline';

const SOCKET = process.env.AIWS_COLLEAGUE_SOCKET || '/run/aiws/colleague.sock';
const WHO = (process.env.AIWS_COLLEAGUES || '').split(',').filter(Boolean);
const SLICE_S = Number(process.env.AIWS_COLLEAGUE_SLICE_S || '0');
const TOOL = 'ask_colleague';
const NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
const names = WHO.map(w => NAMES[w] ?? w);
const and = (xs: string[]) => xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
const list = and(names);
// Team mode: the other members, as the runner gives them (id, name, role, title, brief, writes, ai).
type Mate = { id: string; name: string; role: string; title: string; brief: string; writes: boolean; ai: string };
const TEAM: Mate[] = (() => { try { const t = JSON.parse(process.env.AIWS_TEAM || 'null'); return Array.isArray(t) ? t : []; } catch { return []; } })();

const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const text = (t: string) => ({ content: [{ type: 'text', text: t }] });

let conn: net.Socket | null = null;
let seq = 0;
const waiting = new Map<number, (r: any) => void>();
function socket(): Promise<net.Socket> {
  if (conn && !conn.destroyed) return Promise.resolve(conn);
  return new Promise((resolve, reject) => {
    const c = net.createConnection(SOCKET);
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try { const m = JSON.parse(line); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } catch { /* ignore */ }
      }
    });
    const fail = () => { conn = null; for (const [id, w] of waiting) { waiting.delete(id); w({ done: true, failed: true, text: 'the workspace ended the question' }); } };
    c.on('close', fail);
    c.on('error', e => { fail(); reject(e); });
    c.on('connect', () => { conn = c; resolve(c); });
  });
}

async function call(args: any, progressToken: unknown): Promise<unknown> {
  const who = String(args?.who ?? '').toLowerCase();
  const key = WHO.find(w => w === who || (NAMES[w] ?? '').toLowerCase() === who);
  const name = key ? NAMES[key] ?? key : '';
  if (!key) return text(`There is no colleague called "${args?.who ?? ''}". You can ask ${list}.`);
  const question = typeof args?.question === 'string' ? args.question.trim() : '';
  const ticket = typeof args?.ticket === 'string' ? args.ticket : undefined;
  if (!question && !ticket) return text('Write the question for your colleague in "question".');
  let c: net.Socket;
  try { c = await socket(); } catch { return text(`${name} cannot be asked right now (the workspace is not reachable). Go on without this answer.`); }
  const id = ++seq;
  let tick: NodeJS.Timeout | null = null;
  let n = 0;
  if (progressToken !== undefined && progressToken !== null) {
    tick = setInterval(() => send({ method: 'notifications/progress', params: { progressToken, progress: ++n, message: `Waiting for ${name}…` } }), 20_000);
  }
  const r: any = await new Promise(res => { waiting.set(id, res); c.write(JSON.stringify({ id, op: 'ask', who: key, question, ticket, waitMs: SLICE_S > 0 ? SLICE_S * 1000 : 0 }) + '\n'); });
  if (tick) clearInterval(tick);
  if (!r?.done) {
    const min = Math.max(1, Math.round((Number(r?.elapsedS) || 0) / 60));
    return text(`${name} is still working on the answer (${min} min so far; an answer can take up to 15 minutes). Call ask_colleague again now with who "${name}" and ticket "${r?.ticket}" (no new question) to keep waiting. Do not give up and do not answer without ${name}'s reply while it is still working.`);
  }
  if (r.failed) return text(`${name} could not answer: ${String(r.text || 'no reason given')}. Go on without this answer.`);
  return text(`${name} answers:\n\n${String(r.text ?? '')}`);
}

// assign(member, task, wait?): member is a member's id, its name, or a role (any member holding it that is free).
function mateOf(x: string): { to: string; name: string } | null {
  const k = x.trim().toLowerCase();
  if (!k) return null;
  // a member id first, then a role (by id or title: any free member holding it), then a member's name
  const byId = TEAM.find(t => t.id.toLowerCase() === k);
  if (byId) return { to: byId.id, name: byId.name };
  const byRole = TEAM.filter(t => t.role.toLowerCase() === k || t.title.toLowerCase() === k);
  if (byRole.length === 1) return { to: byRole[0].id, name: byRole[0].name };
  if (byRole.length > 1) return { to: byRole[0].role, name: byRole[0].title };
  const byName = TEAM.find(t => t.name.toLowerCase() === k);
  return byName ? { to: byName.id, name: byName.name } : null;
}

async function assign(args: any, progressToken: unknown): Promise<unknown> {
  const ticket = typeof args?.ticket === 'string' ? args.ticket : undefined;
  const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : '';
  const member = String(args?.member ?? '');
  const mate = mateOf(member);
  if (!mate && !ticket && !(taskId && !member.trim())) return text(`There is no member called "${args?.member ?? ''}". The team: ${and(TEAM.map(t => `${t.name} (${t.id})`))}.`);
  const name = mate?.name ?? 'The member';
  const task = typeof args?.task === 'string' ? args.task.trim() : '';
  if (!task && !ticket && !taskId) return text('Write the task in "task", in full: what to do, where, and what counts as done.');
  const wait = args?.wait !== false;
  const reviewer = typeof args?.reviewer === 'string' && args.reviewer.trim() ? mateOf(args.reviewer)?.to ?? args.reviewer : undefined;
  let c: net.Socket;
  try { c = await socket(); } catch { return text(`${name} cannot be given work right now (the workspace is not reachable). Go on without it.`); }
  const id = ++seq;
  let tick: NodeJS.Timeout | null = null;
  let n = 0;
  if (wait && progressToken !== undefined && progressToken !== null) {
    tick = setInterval(() => send({ method: 'notifications/progress', params: { progressToken, progress: ++n, message: `Waiting for ${name}…` } }), 20_000);
  }
  const r: any = await new Promise(res => { waiting.set(id, res); c.write(JSON.stringify({ id, op: 'assign', to: mate?.to, label: name, task, ticket, wait, taskId: taskId || undefined, title: args?.title, reviewer, waitMs: !wait ? 1 : SLICE_S > 0 ? SLICE_S * 1000 : 0 }) + '\n'); });
  if (tick) clearInterval(tick);
  if (r?.kind === 'plan') return planText(r);   // a plan's ticket works here as well
  const who = r?.label || name;
  if (!r?.done && !wait && !ticket) return text(`${who} is working on it (ticket "${r?.ticket}"). Its result comes back to you by itself when it is done; go on with other work. To wait for it now, call assign with ticket "${r?.ticket}".`);
  if (!r?.done) {
    const min = Math.max(1, Math.round((Number(r?.elapsedS) || 0) / 60));
    return text(`${who} is still working (${min} min so far; an assignment can take up to 30 minutes). Call assign again now with ticket "${r?.ticket}" (no new task) to keep waiting, or go on with other work: the result also comes back by itself.`);
  }
  if (r.failed) return text(`${who} could not do the task: ${String(r.text || 'no reason given')}. Decide how to go on without it.`);
  return text(`${who} finished the task.\n\n${String(r.text ?? '')}`);
}

function planText(r: any): unknown {
  if (r?.done) return text(String(r.text || 'The plan ended without a word.'));
  const min = Math.max(1, Math.round((Number(r?.elapsedS) || 0) / 60));
  return text(`The plan is still being worked on (${min} min so far; it can take up to 2 hours). Call assign_plan again now with ticket "${r?.ticket}" (no tasks) to keep waiting. Do not change files yourself while it runs.`);
}

// assign_plan(tasks): checked and scheduled by the engine; this only turns names into ids where it can.
async function assignPlan(args: any, progressToken: unknown): Promise<unknown> {
  const ticket = typeof args?.ticket === 'string' ? args.ticket : undefined;
  const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
  if (!tasks.length && !ticket) return text('Give the plan in "tasks": 1 to 16 tasks, each with a key, a member and the task in full.');
  const id = (v: unknown) => (typeof v === 'string' && v.trim() ? mateOf(v)?.to ?? v : undefined);
  const list = tasks.map((t: any) => (t && typeof t === 'object' ? { ...t, member: id(t.member), reviewer: id(t.reviewer) } : t));
  let c: net.Socket;
  try { c = await socket(); } catch { return text('The team cannot be given work right now (the workspace is not reachable). Go on without it.'); }
  const n = ++seq;
  let tick: NodeJS.Timeout | null = null;
  let k = 0;
  if (progressToken !== undefined && progressToken !== null) {
    tick = setInterval(() => send({ method: 'notifications/progress', params: { progressToken, progress: ++k, message: 'Waiting for the team…' } }), 20_000);
  }
  const r: any = await new Promise(res => { waiting.set(n, res); c.write(JSON.stringify({ id: n, op: 'assign_plan', tasks: list, ticket, waitMs: SLICE_S > 0 ? SLICE_S * 1000 : 0 }) + '\n'); });
  if (tick) clearInterval(tick);
  return planText(r);
}

const TITLE = { type: 'string', description: 'A short name for the task, for the person to see (at most 80 characters)' };
const REVIEWER = { type: 'string', description: 'A member in a reading role, not the author, that checks the finished task and can send it back to the author twice: its id, its name, or a role' };
const TASK_ID = { type: 'string', description: 'Only to continue an unfinished task: its task_id. The member gets the stored task again, so member and task are not needed; a text given here is not used' };

function planTool() {
  return {
    name: 'assign_plan',
    description: [
      'Hand out work in several parts at once, to the same team as assign. You wait for all of it and get every result together.',
      'Each task has a key of its own and, in "after", the keys of the tasks it needs; it starts when those are done and gets their results. What can run at the same time does: up to three readers beside one writer. Writing tasks go one after another.',
      'A task that does not finish blocks only what needs it; the rest goes on. You are told how each task ended and why. A task that is not done can be continued with its task_id, here or in assign.',
      'Write each task in full, for a member that sees the conversation as background, but not your thinking. Do not change files yourself while the plan runs.',
      'A plan that is not right (an unknown member or key, a key used twice, tasks that wait for each other) is refused as a whole, with the reason. Limits: 16 tasks per message, 30 minutes per task, 2 hours in all.',
      ...(SLICE_S > 0 ? ['If the plan has not ended, the tool gives you a ticket: call assign_plan again with that ticket, as often as it asks.'] : []),
    ].join('\n'),
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        tasks: {
          type: 'array', minItems: 1, maxItems: 16,
          items: {
            type: 'object', additionalProperties: false, required: ['key'],
            properties: {
              key: { type: 'string', description: 'A short name for this task inside the plan, e.g. "page"' },
              member: { type: 'string', description: 'The member: its id, its name, or a role' },
              task: { type: 'string', description: 'The task, in full' },
              title: TITLE,
              after: { type: 'array', items: { type: 'string' }, description: 'Keys of the tasks that must be done first' },
              reviewer: REVIEWER, task_id: TASK_ID,
            },
          },
        },
        ticket: { type: 'string', description: 'Only to keep waiting: the ticket a previous call gave you' },
      },
    },
    annotations: { title: 'Assign a plan', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

function assignTool() {
  const lines = TEAM.map(t => `- ${t.name} (id "${t.id}", role ${t.title}, ${t.ai}; ${t.writes ? 'writes: changes files and runs commands' : 'only reads'}): ${t.brief}`);
  return {
    name: 'assign',
    description: [
      'Hand a task to a member of your team. The members really do the work, in the same folder as you:',
      ...lines,
      'Give each task to the member whose role fits it, and write the task in full: what to do, where, and what counts as done. The member sees the conversation as background, but not your own thinking or your tool results.',
      'A writing member works only while you wait for it: assign it with wait: true (the default), one writing member per call, never two writing members in the same batch of tool calls, and do not change files yourself in the same step. An assignment to a writing member with wait: false is refused.',
      'Reading members may be assigned with wait: false, up to three at once (also beside one writer): the call returns at once and each result comes back to you by itself when it is done.',
      'A waited call returns the member\'s final text and the files it changed.',
      'Limits: 16 assignments per message, 30 minutes per assignment, 2 hours in all. A member that cannot work gives you a plain sentence; decide how to go on.',
      ...(SLICE_S > 0 ? ['If a result is not ready, the tool gives you a ticket: call assign again with that ticket to keep waiting.'] : []),
    ].join('\n'),
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        member: { type: 'string', description: 'The member: its id, its name, or a role' },
        task: { type: 'string', description: 'The task, in full' },
        title: TITLE, reviewer: REVIEWER, task_id: TASK_ID,
        wait: { type: 'boolean', description: 'false: do not wait; the result comes back by itself when it is done' },
        ticket: { type: 'string', description: 'Only to wait for a result: the ticket a previous call gave you' },
      },
    },
    annotations: { title: 'Assign work', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

readline.createInterface({ input: process.stdin }).on('line', async line => {
  let m: any;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m.method !== 'string') return;
  const id = m.id;
  const isReq = typeof id === 'number' || typeof id === 'string';
  switch (m.method) {
    case 'initialize':
      send({ id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'aiws-colleague', version: '1' } } });
      return;
    case 'ping': if (isReq) send({ id, result: {} }); return;
    case 'tools/list':
      send({ id, result: { tools: [...(TEAM.length ? [assignTool(), planTool()] : []), ...(WHO.length ? [{
        name: TOOL,
        description: `Ask a colleague for a second opinion: ${list}. Your colleagues can read this project but only read and advise; they change nothing, and their answer comes back to you here. An answer can take several minutes, so ask when a second opinion is worth the wait: a decision with trade-offs, a review of your plan or change, a bug you are stuck on. Say in the question what you need and what you already know.${SLICE_S > 0 ? ' If the answer is not ready, the tool gives you a ticket: call it again with that ticket, as often as it asks, until the answer comes.' : ''}`,
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['who'],
          properties: {
            who: { type: 'string', enum: names, description: 'Which colleague to ask' },
            question: { type: 'string', description: 'The question, with what the colleague needs to know' },
            ...(SLICE_S > 0 ? { ticket: { type: 'string', description: 'Only to keep waiting for an answer: the ticket a previous call gave you' } } : {}),
          },
        },
        annotations: { title: 'Ask a colleague', readOnlyHint: true, openWorldHint: false },
      }] : [])] } });
      return;
    case 'tools/call':
      if (m.params?.name === 'assign' && TEAM.length) { send({ id, result: await assign(m.params?.arguments, m.params?._meta?.progressToken) }); return; }
      if (m.params?.name === 'assign_plan' && TEAM.length) { send({ id, result: await assignPlan(m.params?.arguments, m.params?._meta?.progressToken) }); return; }
      if (m.params?.name !== TOOL || !WHO.length) { send({ id, error: { code: -32602, message: `unknown tool ${m.params?.name}` } }); return; }
      send({ id, result: await call(m.params?.arguments, m.params?._meta?.progressToken) });
      return;
    default:
      if (isReq) send({ id, error: { code: -32601, message: `${m.method} not supported` } });
  }
});
process.stdin.on('end', () => process.exit(0));
