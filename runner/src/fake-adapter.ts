// A scripted stand-in for the three CLIs. Used by the tests and by `AIWS_FAKE=1`.
// It reads directives from the newest "[User]:" block of the prompt, so older messages that
// reappear in a rebuilt context do not run again. A directive may name one AI: {{gemini|hang}}.
//
//   {{text:STRING}}     stream STRING as text deltas ({{chunk:N}} code units each, default 4)
//   {{think:STRING}}    stream STRING as thinking deltas
//   {{wait:MS}}         pause
//   {{hang}}            wait until stop()
//   {{tool:TITLE}}      a command tool that runs and finishes
//   {{approval:TITLE}}  ask for approval, then say "allowed" or "refused"
//   {{image}}           write a small PNG in the state folder and emit it
//   {{imagepath:PATH}}  emit PATH as a finished image, as it is
//   {{model:ID}}        report the exact model that answers; {{model:ID|note=TEXT}} says a retired one was replaced
//   {{silent}}          answer with no text at all
//   {{file:NAME}}       write the file NAME (text "made by <id>") in the working folder
//   {{rm:NAME}}         remove the file NAME from the working folder
//   {{ask:ID:QUESTION}} lead mode: ask the colleague ID, then say "[asked ID: answer]" (or "failed: why")
//   {{assign:TO:TASK}}   team mode, the lead: assign TASK to TO (member name/id or role) and wait; says "[assigned TO: result]"
//   {{assignnw:TO:TASK}} the same without waiting; the results come at the end, each as "[follow-up TO: result]"
//   {{assigntwo:A:B:TASK}} two waiting assignments at the same moment (as parallel tool calls), then "[assigned A: …][assigned B: …]"
//                        In TASK, <<name:arg>> are the member's own directives (they become {{name:arg}} for it).
//   {{assign_review:TO:REVIEWER:TASK}}  assign with a reviewer, and wait; says "[assigned TO: result]"
//   {{assign_plan:ITEM;;ITEM}}  a whole plan; says "[plan: result]" (or "[plan: failed: why]"). An ITEM is
//                        KEY@MEMBER<KEY,KEY!REVIEWER#TITLE=TASK   (<after, !reviewer and #title may be left out, in this order)
//                        KEY~N or KEY~TASKID                      go on with the Nth open task the lead was told of, or with that task id
//   {{continue:N}}       assign with the task_id of the Nth open task the lead was told of (or continue:TASKID)
//   {{continue_all}}     assign_plan with every open task it was told of
//   {{verdict:approved}} {{verdict:changes}}  a reviewer's last line, "VERDICT: APPROVED" or "VERDICT: CHANGES NEEDED"
//                        In a TASK a directive may say when it runs: <<first|…>> only the first time, <<again|…>> when the
//                        task was cut off and goes on, <<return|…>> (or return1, return2) when a reviewer sent it back,
//                        <<review|…>> (or review1, review2, review3) for the reviewer, who runs no others.
//                        Example: {{assign_plan:a@coder!reviewer=Page <<file:a.txt>><<review1|verdict:changes>><<review2|verdict:approved>>;;b@writer<a=Text}}
//   {{resume|…}}        only in an answer that resumes the work this message began; without any, a resumed lead does {{continue_all}}
//   {{listen}}          wait until a message of the person has been given to this turn, unless one was read since the last {{listen}} (claude and chatgpt take them, gemini does not).
//                       What was given is read before the next directive and before the end: "[heard: TEXT]", then its own directives.
//   {{deaf}}            give back whatever is said from here on
//   {{mute}}            from here on never say whether a message was read (a program that died)
//   {{req}}             answer with the TurnRequest's servers, instructions, prompt and writable, as JSON
//   {{limits}}          emit one limit window
//   {{flood:N}}         N text deltas of 1,000 characters, as fast as possible
//   {{lost}}            end session_lost when resuming a session
//   {{lostalways}}      end session_lost every time
//   {{end:limit|signed_out|failed}}
//   {{throw}}           run() throws
// Without a text directive it answers "ok from <id>".
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Adapter, LimitWindow, PlanItem, ProviderId, ProviderStatus, TurnEnd, TurnEvent, TurnHandle, TurnRequest,
} from './contract.ts';

export interface FakeAdapter extends Adapter {
  requests: TurnRequest[];
  running: number;
  signedIn: boolean;
  statusCalls: number;
  // The plan's limits, for tests: normal (limitsValue), empty, or failing; slow by limitsDelayMs.
  limitsMode: 'normal' | 'empty' | 'fail';
  limitsValue: LimitWindow[];
  limitsDelayMs: number;
  limitsCalls: number;
}

export interface FakeOptions { stateDir?: string }

const LABELS: Record<ProviderId, string> = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };

// 1x1 PNG.
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

interface Directive { name: string; arg: string }

// The lines quoted right after a marker ("this is what to do:)").
function quotedAfter(prompt: string, at: number): string {
  const lines = prompt.slice(prompt.indexOf('\n', at) + 1).split('\n');
  const end = lines.findIndex((l) => !l.startsWith('>'));
  return (end < 0 ? lines : lines.slice(0, end)).map((l) => l.replace(/^> ?/, '')).join('\n');
}

const RESUMED = 'asks you to go on with the work above.';

export function parseDirectives(prompt: string, id: ProviderId): Directive[] {
  // A team member's assignment or review: only the task counts, with <<...>> as its own directives.
  const task = prompt.lastIndexOf('this is what to do:)');
  const review = prompt.lastIndexOf('this is what to review, round ');
  const at = prompt.lastIndexOf('[User]:');
  const work = Math.max(task, review);
  const scope = work >= 0 ? quotedAfter(prompt, work).replace(/<</g, '{{').replace(/>>/g, '}}') : at >= 0 ? prompt.slice(at) : prompt;
  const rest = work >= 0 ? prompt.slice(work) : '';
  const round = review >= 0 && review === work ? Number(/round (\d+)/.exec(rest)?.[1]) : 0;
  const returned = Number(/^\(You have worked on this, and .* asks for changes: return (\d+) of/m.exec(rest)?.[1] ?? 0);
  const again = /^\((?:Another member began this task|This task was begun before) and was cut off/m.test(rest);
  const resumed = work < 0 && prompt.includes(RESUMED);
  const runs = (when: string | undefined, n: string): boolean => {
    if (round) return when === 'review' && (!n || Number(n) === round);
    if (resumed !== (when === 'resume')) return false;
    switch (when) {
      case undefined: case 'resume': return true;
      case 'first': return !again && !returned;
      case 'again': return again;
      case 'return': return returned > 0 && (!n || Number(n) === returned);
      default: return when === id;
    }
  };
  const out: Directive[] = [];
  for (const m of scope.matchAll(/\{\{(?:([a-z]+)(\d*)\|)?([a-z_]+)(?::([^}]*))?\}\}/g)) {
    if (runs(m[1], m[2] ?? '')) out.push({ name: m[3], arg: m[4] ?? '' });
  }
  return out;
}

// KEY@MEMBER<KEY,KEY!REVIEWER#TITLE=TASK, or KEY~N
function parsePlan(arg: string, taskId: (x: string) => string): PlanItem[] {
  return arg.split(';;').map((item) => {
    const eq = item.indexOf('=');
    const m = /^\s*([^@~<!#]*)(?:@([^~<!#]*))?(?:~([^<!#]*))?(?:<([^!#]*))?(?:!([^#]*))?(?:#(.*))?$/.exec(eq < 0 ? item : item.slice(0, eq));
    const [, key = '', member, cont, after, reviewer, title] = m ?? [];
    return {
      key: key.trim(), ...(member ? { member: member.trim() } : {}), ...(eq >= 0 ? { task: item.slice(eq + 1) } : {}), ...(title ? { title } : {}),
      ...(after !== undefined ? { after: after.split(',').map((x) => x.trim()).filter(Boolean) } : {}),
      ...(reviewer ? { reviewer: reviewer.trim() } : {}), ...(cont ? { task_id: taskId(cont.trim()) } : {}),
    };
  });
}
const openTasks = (text: string): string[] => [...text.matchAll(/^To continue it: task_id "([^"]+)"/gm)].map((m) => m[1]);
// What a lead's message said to do when its work is resumed, by session.
const resumeScripts = new Map<string, Directive[]>();

let counter = 0;

export function createFakeAdapter(id: ProviderId, opts: FakeOptions = {}): FakeAdapter {
  const adapter: FakeAdapter = {
    id,
    requests: [],
    running: 0,
    signedIn: true,
    statusCalls: 0,
    limitsMode: 'normal',
    limitsValue: [{ label: '5h', usedPercent: 10, resetsAt: 1800000000 }],
    limitsDelayMs: 0,
    limitsCalls: 0,
    async limits(): Promise<LimitWindow[]> {
      adapter.limitsCalls++;
      if (adapter.limitsDelayMs) await new Promise((r) => setTimeout(r, adapter.limitsDelayMs));
      if (adapter.limitsMode === 'fail') throw new Error('fake: the limits could not be read');
      return adapter.limitsMode === 'empty' ? [] : adapter.limitsValue.map((l) => ({ ...l }));
    },
    async status(): Promise<ProviderStatus> {
      adapter.statusCalls++;
      return {
        id, label: LABELS[id], signedIn: adapter.signedIn, detail: adapter.signedIn ? null : 'not signed in',
        models: [
          { id: 'auto', label: 'Recommended', efforts: [], defaultEffort: null, resolves: 'Fake 1', isNew: false },
          { id: `${id}-fake-1`, label: 'Fake 1', efforts: ['low', 'high'], defaultEffort: 'low', resolves: null, isNew: false },
        ],
        defaultModel: `${id}-fake-1`, limits: adapter.limitsMode === 'normal' ? adapter.limitsValue.map((l) => ({ ...l })) : [], limitsAt: null,
      };
    },
    run(req: TurnRequest, emit: (e: TurnEvent) => void): TurnHandle {
      adapter.requests.push(req);
      let directives = parseDirectives(req.prompt, id);
      const resumed = !!req.team?.lead && req.prompt.includes(RESUMED);
      if (resumed && !directives.length) {
        directives = resumeScripts.get(req.nativeSessionId ?? '') ?? [{ name: 'continue_all', arg: '' }];
      }
      let open = openTasks(req.prompt);      // task ids the lead was last told of
      const taskId = (x: string) => (/^\d+$/.test(x) ? open[Number(x) - 1] ?? x : x);
      if (directives.some((d) => d.name === 'throw')) throw new Error('fake adapter refused to start');
      let stopped = false;
      // Like the real adapters: bypass is copied at the start and only setBypass() changes it; in bypass
      // a question is answered at once, with no approval event (the tool is still reported).
      let bypass = !!req.bypass;
      let wake: (() => void) | null = null;
      const approvals = new Map<string, (allow: boolean) => void>();
      const asks = new Map<string, (a: { text: string; failed: boolean }) => void>();
      let given: { id: string; text: string; attachments: string[] }[] = [];   // the person's messages, not read yet
      let deaf = false;
      let mute = false;
      let heard: (() => void) | null = null;
      let listened = false;
      const later: Promise<string>[] = [];   // assignments made without waiting
      const sleep = (ms: number) => new Promise<void>((resolve) => {
        const t = setTimeout(() => { wake = null; resolve(); }, ms);
        wake = () => { clearTimeout(t); wake = null; resolve(); };
      });
      const forever = () => new Promise<void>((resolve) => { wake = () => { wake = null; resolve(); }; });
      adapter.running++;

      const script = async (): Promise<TurnEnd> => {
        const sessionId = req.nativeSessionId ?? `fake-${id}-${++counter}`;
        await sleep(1);
        if (stopped) return { status: 'stopped' };
        if (directives.some((d) => d.name === 'lostalways') || (req.nativeSessionId && directives.some((d) => d.name === 'lost'))) {
          return { status: 'session_lost', message: 'fake session is gone' };
        }
        emit({ type: 'session', nativeSessionId: sessionId });
        if (req.team?.lead && !resumed) {
          const later = parseDirectives(`${req.prompt}\n${RESUMED}`, id);
          if (later.length) resumeScripts.set(sessionId, later); else resumeScripts.delete(sessionId);
        }
        // An assignment that is waited for: its answer, or null when the turn was stopped.
        const waitFor = async (e: (qid: string) => TurnEvent): Promise<string | null> => {
          const qid = `assign-${++counter}`;
          const got = new Promise<{ text: string; failed: boolean }>((resolve) => asks.set(qid, resolve));
          emit(e(qid));
          const a = await Promise.race([got, forever().then(() => null)]);
          if (a && openTasks(a.text).length) open = openTasks(a.text);
          return a && `${a.failed ? 'failed: ' : ''}${a.text}`;
        };
        let chunk = 4;
        let spoke = false;
        // Reads what was given: said, an echo, and its directives next.
        const read = () => {
          if (mute || stopped) return;
          for (const g of given.splice(0)) {
            listened = true;
            emit({ type: 'said', id: g.id });
            const text = g.text.replace(/^\[User\]: /, '').replace(/\{\{[^}]*\}\}/g, '').trim();
            emit({ type: 'text', delta: `[heard: ${text}${g.attachments.length ? ` +${g.attachments.length} file` : ''}]` });
            spoke = true;
            directives.unshift(...parseDirectives(g.text, id));
          }
        };
        directives = [...directives];
        for (;;) {
          read();
          const d = directives.shift();
          if (stopped || !d) break;
          switch (d.name) {
            case 'chunk': chunk = Math.max(1, Number(d.arg) || 1); break;
            case 'text':
            case 'think':
              if (d.name === 'text') spoke = true;
              for (let i = 0; i < d.arg.length && !stopped; i += chunk) {
                emit({ type: d.name === 'text' ? 'text' : 'thinking', delta: d.arg.slice(i, i + chunk) });
                await sleep(2);
              }
              break;
            case 'wait': await sleep(Number(d.arg) || 0); break;
            case 'hang': await forever(); break;
            case 'listen': if (!given.length && !listened) await Promise.race([new Promise<void>((r) => { heard = r; }), forever()]); read(); listened = false; break;
            case 'deaf': deaf = true; break;
            case 'mute': mute = true; break;
            case 'tool': {
              const tid = `tool-${++counter}`;
              emit({ type: 'tool', id: tid, kind: 'command', title: d.arg || 'ls', status: 'running' });
              await sleep(2);
              emit({ type: 'tool', id: tid, kind: 'command', title: d.arg || 'ls', status: 'done', output: 'fine' });
              break;
            }
            case 'ask': {
              // {{ask:gemini:the question}}: ask a colleague (lead mode) and say what came back.
              const i = d.arg.indexOf(':');
              const to = (i > 0 ? d.arg.slice(0, i) : d.arg) as ProviderId;
              const question = i > 0 ? d.arg.slice(i + 1) : 'what do you think?';
              const qid = `ask-${++counter}`;
              const got = new Promise<{ text: string; failed: boolean }>((resolve) => asks.set(qid, resolve));
              emit({ type: 'ask', id: qid, to, question } as TurnEvent);
              const a = await Promise.race([got, forever().then(() => null)]);
              if (a === null) break;
              emit({ type: 'text', delta: `[asked ${to}: ${a.failed ? 'failed: ' : ''}${a.text}]` });
              spoke = true;
              break;
            }
            case 'assign':
            case 'assignnw': {
              const i = d.arg.indexOf(':');
              const to = i > 0 ? d.arg.slice(0, i) : d.arg;
              const task = i > 0 ? d.arg.slice(i + 1) : 'do it';
              const qid = `assign-${++counter}`;
              const got = new Promise<{ text: string; failed: boolean }>((resolve) => asks.set(qid, resolve));
              emit({ type: 'assign', id: qid, to, task, wait: d.name === 'assign' } as TurnEvent);
              if (d.name === 'assignnw') {
                later.push(got.then((a) => `[follow-up ${to}: ${a.failed ? 'failed: ' : ''}${a.text}]`));
                break;
              }
              const a = await Promise.race([got, forever().then(() => null)]);
              if (a === null) break;
              emit({ type: 'text', delta: `[assigned ${to}: ${a.failed ? 'failed: ' : ''}${a.text}]` });
              spoke = true;
              break;
            }
            case 'assigntwo': {
              const [a1, b1, ...rest] = d.arg.split(':');
              const task = rest.join(':') || 'do it';
              const wait = [a1, b1].map((to) => {
                const qid = `assign-${++counter}`;
                const got = new Promise<{ text: string; failed: boolean }>((resolve) => asks.set(qid, resolve));
                emit({ type: 'assign', id: qid, to, task, wait: true } as TurnEvent);
                return got.then((r) => `[assigned ${to}: ${r.failed ? 'failed: ' : ''}${r.text}]`);
              });
              const all = await Promise.race([Promise.all(wait), forever().then(() => null)]);
              if (all) { emit({ type: 'text', delta: all.join('') }); spoke = true; }
              break;
            }
            case 'assign_review':
            case 'continue': {
              const [to, reviewer, ...text] = d.arg.split(':');
              const a = await waitFor((qid) => (d.name === 'continue' ? { type: 'assign', id: qid, to: '', task: '', wait: true, taskId: taskId(d.arg) }
                : { type: 'assign', id: qid, to, task: text.join(':') || 'do it', wait: true, reviewer }));
              if (a !== null) { emit({ type: 'text', delta: `[${d.name === 'continue' ? 'continued' : `assigned ${to}`}: ${a}]` }); spoke = true; }
              break;
            }
            case 'assign_plan':
            case 'continue_all': {
              const tasks = d.name === 'assign_plan' ? parsePlan(d.arg, taskId) : open.map((task_id, i) => ({ key: `t${i + 1}`, task_id }));
              if (!tasks.length) break;
              const a = await waitFor((qid) => ({ type: 'assign_plan', id: qid, tasks }));
              if (a !== null) { emit({ type: 'text', delta: `[plan: ${a}]` }); spoke = true; }
              break;
            }
            case 'verdict': emit({ type: 'text', delta: `\nVERDICT: ${d.arg === 'approved' ? 'APPROVED' : 'CHANGES NEEDED'}` }); spoke = true; break;
            case 'approval': {
              const aid = `appr-${++counter}`;
              if (bypass) {
                emit({ type: 'tool', id: aid, kind: 'command', title: d.arg || 'rm -rf /', status: 'done' });
                emit({ type: 'text', delta: 'allowed' });
                spoke = true;
                break;
              }
              const answer = new Promise<boolean>((resolve) => approvals.set(aid, resolve));
              emit({ type: 'approval', id: aid, kind: 'command', title: d.arg || 'rm -rf /', detail: 'fake detail' });
              const allow = await Promise.race([answer, forever().then(() => null)]);
              if (allow === null) break;
              emit({ type: 'tool', id: aid, kind: 'command', title: d.arg || 'rm -rf /', status: allow ? 'done' : 'refused' });
              emit({ type: 'text', delta: allow ? 'allowed' : 'refused' });
              spoke = true;
              break;
            }
            case 'image': {
              const dir = join(opts.stateDir ?? req.cwd, `fake-images-${id}`);
              mkdirSync(dir, { recursive: true });
              const path = join(dir, `image-${++counter}.png`);
              writeFileSync(path, TINY_PNG);
              emit({ type: 'image', path });
              break;
            }
            case 'imagepath': emit({ type: 'image', path: d.arg }); break;
            case 'model': { const [model, note] = d.arg.split('|note='); emit({ type: 'model', model, note: note ?? null }); break; }
            case 'silent': spoke = true; break;
            case 'file': writeFileSync(join(req.cwd, d.arg.replace(/[\\/]/g, '_') || 'out.txt'), `made by ${id}`); break;
            case 'rm': rmSync(join(req.cwd, d.arg.replace(/[\\/]/g, '_')), { force: true }); break;
            case 'req':
              emit({ type: 'text', delta: JSON.stringify({ servers: req.servers, instructions: req.instructions, prompt: req.prompt, writable: req.writable, team: req.team, session: req.nativeSessionId }) });
              spoke = true;
              break;
            case 'limits': emit({ type: 'limits', limits: [{ label: '5h', usedPercent: 42, resetsAt: 1800000000 }] }); break;
            case 'flood': {
              const n = Number(d.arg) || 100;
              const block = 'x'.repeat(1000);
              spoke = true;
              for (let i = 0; i < n && !stopped; i++) {
                emit({ type: 'text', delta: block });
                if (i % 500 === 499) await sleep(0);
              }
              break;
            }
            case 'end':
              if (d.arg === 'limit') return { status: 'limit', message: 'fake limit reached', resetsAt: 1800000000 };
              if (d.arg === 'signed_out') return { status: 'signed_out', message: 'fake login expired' };
              return { status: 'failed', message: 'fake failure' };
          }
        }
        // Results of assignments made without waiting come in as a follow-up, like the real programs' tickets.
        if (later.length && !stopped) {
          const all = await Promise.race([Promise.all(later), forever().then(() => null)]);
          if (all) { for (const t of all) emit({ type: 'text', delta: t }); spoke = true; }
        }
        if (stopped) return { status: 'stopped' };
        if (!spoke) emit({ type: 'text', delta: `ok from ${id}` });
        emit({ type: 'usage', inputTokens: req.prompt.length, outputTokens: 3, contextUsed: null, contextSize: null });
        return { status: 'completed' };
      };

      const done = script()
        .catch((err: Error): TurnEnd => ({ status: 'failed', message: String(err?.message ?? err) }))
        .then((end) => {
          adapter.running--;
          if (!mute) for (const g of given) emit({ type: 'unsaid', id: g.id });
          given = [];
          deaf = true;
          return end;
        });
      return {
        respond(approvalId: string, allow: boolean) {
          const r = approvals.get(approvalId);
          if (r) { approvals.delete(approvalId); r(allow); }
        },
        ...(id === 'gemini' ? {} : {
          say(mid: string, text: string, attachments: string[]) {
            if (deaf || stopped) { emit({ type: 'unsaid', id: mid }); return; }
            given.push({ id: mid, text, attachments });
            heard?.();
          },
        }),
        setBypass(on: boolean) { bypass = on; },
        answer(askId: string, text: string, failed = false) {
          const r = asks.get(askId);
          if (r) { asks.delete(askId); r({ text, failed }); }
        },
        stop() {
          stopped = true;
          const w = wake as (() => void) | null;
          if (w) w();
        },
        done,
      };
    },
  };
  return adapter;
}

export function createFakeAdapters(opts: FakeOptions = {}): FakeAdapter[] {
  return (['claude', 'chatgpt', 'gemini'] as ProviderId[]).map((id) => createFakeAdapter(id, opts));
}
