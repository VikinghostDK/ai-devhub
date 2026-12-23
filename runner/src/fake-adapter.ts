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
  Adapter, LimitWindow, ProviderId, ProviderStatus, TurnEnd, TurnEvent, TurnHandle, TurnRequest,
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

export function parseDirectives(prompt: string, id: ProviderId): Directive[] {
  // A team member's assignment: only its task counts, with <<...>> as its own directives.
  const task = prompt.lastIndexOf('this is what to do:)');
  const at = prompt.lastIndexOf('[User]:');
  const scope = task >= 0 ? prompt.slice(task).replace(/<</g, '{{').replace(/>>/g, '}}') : at >= 0 ? prompt.slice(at) : prompt;
  const out: Directive[] = [];
  for (const m of scope.matchAll(/\{\{(?:(claude|chatgpt|gemini)\|)?([a-z_]+)(?::([^}]*))?\}\}/g)) {
    if (m[1] && m[1] !== id) continue;
    out.push({ name: m[2], arg: m[3] ?? '' });
  }
  return out;
}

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
      const directives = parseDirectives(req.prompt, id);
      if (directives.some((d) => d.name === 'throw')) throw new Error('fake adapter refused to start');
      let stopped = false;
      // Like the real adapters: bypass is copied at the start and only setBypass() changes it; in bypass
      // a question is answered at once, with no approval event (the tool is still reported).
      let bypass = !!req.bypass;
      let wake: (() => void) | null = null;
      const approvals = new Map<string, (allow: boolean) => void>();
      const asks = new Map<string, (a: { text: string; failed: boolean }) => void>();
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
        let chunk = 4;
        let spoke = false;
        for (const d of directives) {
          if (stopped) break;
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
        .then((end) => { adapter.running--; return end; });
      return {
        respond(approvalId: string, allow: boolean) {
          const r = approvals.get(approvalId);
          if (r) { approvals.delete(approvalId); r(allow); }
        },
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
