// Claude through `claude -p` with stream-json in and out, one process per turn.
// Written from the documentation (code.claude.com: headless, cli-reference, agent-sdk, permissions,
// errors) and from what claude 2.1.351 prints signed out. Never --bare: it ignores the plan's login.
// Approvals go through --permission-prompt-tool to gate-mcp.ts, which asks the runner over a socket.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Adapter, LimitWindow, ModelInfo, ProviderStatus, ToolKind, TurnEnd, TurnEvent, TurnHandle, TurnRequest, McpServer } from '../contract.ts';
import type { SandboxOptions, Bind } from '../sandbox.ts';
import { openGate, type Gate, type GateAsk, type GateAnswer } from '../gate.ts';
import { withMcp } from '../mcp-catalog.ts';
import { openTurnMcp } from '../mcp-turn.ts';
import { lineReader, parseJson, isObj } from './rpc.ts';
import {
  capOutput, changedImages, exitFallback, insideDir, listImages, pct, stateFolder, scratchDir,
  STOP_GRACE_MS, turnCore, turnDir, withTimeout, type AdapterDeps, fullDetail, TOO_LARGE, freePath, freePattern, projectDocs, accountBox, ptyCommand, type AccountAccess, openColleagues, withColleagues, standingInstructions, type Colleagues, COLLEAGUE_SERVER, COLLEAGUE_TOOL_NAME, ruleFiles, stateBinds, projectShield, withShield, turnSsh, withSsh, bookOf, pickModel,
  withSkills,
} from './common.ts';
import { skillCall, slashText, plainText, skillsMount } from './skills.ts';
import { imageCollector, openImageChecked } from './output.ts';

export const GATE_SERVER = 'aiws_gate';
export const GATE_TOOL = `mcp__${GATE_SERVER}__approve`;
export const COLLEAGUE_TOOL = 'mcp__aiws_colleague__ask_colleague';
export const ASSIGN_TOOL = 'mcp__aiws_colleague__assign';
export const PLAN_TOOL = 'mcp__aiws_colleague__assign_plan';
const OWN_TOOLS = new Set([COLLEAGUE_TOOL, ASSIGN_TOOL, PLAN_TOOL]);
const GATE_SCRIPT = fileURLToPath(new URL('../gate-mcp.ts', import.meta.url));
const IN_BOX = { gateScript: '/run/aiws/gate-mcp.ts', gateSocket: '/run/aiws/gate.sock' };
export const MCP_CONFIG_IN_BOX = '/run/aiws/mcp-config.json';
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

// Claude's models, from the answer to the stream-json "initialize" control request (works signed out).
// value "default" becomes our "auto"; a value that differs from its resolvedModel (opus, sonnet, haiku,
// fable, ...) follows the newest of a family; every resolvedModel is also offered as a fixed model.
export function claudeModels(list: unknown): { models: ModelInfo[]; defaultModel: string | null; aliases: Record<string, string> } {
  const rows: any[] = Array.isArray(list) ? list.filter(r => isObj(r) && typeof r.value === 'string' && typeof r.resolvedModel === 'string') : [];
  const efforts = (r: any) => Array.isArray(r.supportedEffortLevels) ? r.supportedEffortLevels.map(String) : [];
  // A readable name for a row's exact model. Signed in, the names carry the version ("Opus 5.5");
  // signed out, the version is at the start of the description ("Opus 5.5 · ..." or "(currently Opus 5.5)").
  const versioned = (x: unknown) => typeof x === 'string' && /\d/.test(x) ? x.trim() : null;
  const nameOf = (r: any) => versioned(r.displayName) ?? versioned(String(r.description ?? '').match(/currently ([^)]+)\)/)?.[1]) ?? versioned(String(r.description ?? '').split(' · ')[0]) ?? String(r.resolvedModel);
  const exactName = new Map<string, string>();
  for (const r of rows) if (r.value === r.resolvedModel) exactName.set(r.resolvedModel, nameOf(r));
  for (const r of rows) if (!exactName.has(r.resolvedModel)) exactName.set(r.resolvedModel, nameOf(r));
  const family = (label: string) => label.replace(/\s*[\d.]+\s*$/, '').trim();
  const version = (label: string) => (label.match(/([\d.]+)\s*$/)?.[1] ?? '0').split('.').map(Number);
  const newer = (a: string, b: string) => { const x = version(a), y = version(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); } return false; };

  const follow: ModelInfo[] = [], fixed: ModelInfo[] = [];
  const aliases: Record<string, string> = {};
  for (const r of rows) {
    const exact = String(r.resolvedModel), name = exactName.get(exact)!;
    if (r.value === 'default') { aliases.auto = exact; follow.unshift({ id: 'auto', label: String(r.displayName ?? 'Recommended'), efforts: efforts(r), defaultEffort: null, resolves: name, isNew: false }); }
    else if (r.value !== exact) { aliases[r.value] = exact; follow.push({ id: r.value, label: family(String(r.displayName ?? r.value)) || r.value, efforts: efforts(r), defaultEffort: null, resolves: name, isNew: false }); }
    if (!fixed.some(m => m.id === exact)) fixed.push({ id: exact, label: name, efforts: efforts(r), defaultEffort: null, resolves: null, isNew: false });
  }
  // A family the program lists only by exact models (signed in, Fable has no alias row) still gets its
  // "newest of the family" entry: by the version in the names, nothing written in here.
  const newest = new Map<string, ModelInfo>();
  for (const m of fixed) { const fam = family(m.label); if (!/^[A-Za-z]+$/.test(fam)) continue; const cur = newest.get(fam); if (!cur || newer(m.label, cur.label)) newest.set(fam, m); }
  for (const [fam, m] of newest) {
    const id = fam.toLowerCase();
    if (id === 'auto' || id in aliases) continue;
    aliases[id] = m.id;
    follow.push({ id, label: fam, efforts: m.efforts, defaultEffort: null, resolves: m.label, isNew: false });
  }
  return { models: [...follow, ...fixed], defaultModel: follow[0]?.id === 'auto' ? 'auto' : fixed[0]?.id ?? null, aliases };
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const DENIED = 'The user declined this action.';

export function claudeKind(name: string): ToolKind {
  if (name === 'Bash' || name === 'BashOutput' || name === 'KillShell' || name === 'Monitor') return 'command';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (name === 'Read' || name === 'NotebookRead') return 'read';
  if (name === 'Glob' || name === 'Grep' || name === 'LS' || name === 'ToolSearch') return 'search';
  if (name === 'WebFetch' || name === 'WebSearch') return 'web';
  if (name.startsWith('mcp__')) return 'mcp';
  return 'other';
}

export function claudeTitle(name: string, input: any): string {
  const i = isObj(input) ? input : {};
  const v = i.command ?? i.file_path ?? i.notebook_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description;
  return String(v ? (name === 'Bash' ? v : `${name} ${v}`) : name).slice(0, 500);
}

// Claude reads no project source here (--setting-sources user), so the runner hands over CLAUDE.md at the top and
// in .claude, and .claude/rules/*.md.
export const projectInstructions = (cwd: string) => projectDocs(cwd, ['CLAUDE.md', '.claude/CLAUDE.md', ...ruleFiles(cwd, '.claude/rules')]);
function appendPrompt(...parts: (string | null | undefined)[]): string[] {
  const t = parts.filter(Boolean).join('\n\n');
  return t ? ['--append-system-prompt', t] : [];
}

// Every location field present, each judged; one that is not a string makes the whole call ask.
const LOCATION_FIELDS = ['file_path', 'notebook_path', 'path'];
function locationsOf(input: any): string[] | 'bad' {
  const i = isObj(input) ? input : {};
  const present = LOCATION_FIELDS.filter(k => k in i && i[k] !== undefined && i[k] !== null);
  if (present.some(k => typeof i[k] !== 'string')) return 'bad';
  return present.map(k => i[k] as string);
}

// The standing rule, the same for all three: reading and editing inside the folder is free,
// a read-only turn cannot edit, everything else asks the person.
export function claudePolicy(ask: GateAsk, cwd: string, writable: boolean): 'allow' | 'deny' | 'ask' {
  // Asking a colleague changes nothing; assigning work is not itself a change (the member's own work asks as usual).
  if (OWN_TOOLS.has(ask.toolName)) return 'allow';
  const locs = locationsOf(ask.input);
  const input: any = isObj(ask.input) ? ask.input : {};
  if (EDIT_TOOLS.has(ask.toolName) && !writable) return 'deny';
  if (locs === 'bad') return 'ask';
  const free = locs.every(p => freePath(p, cwd));
  if (READ_TOOLS.has(ask.toolName)) {
    // Glob's pattern and Grep's glob filter: never one that could leave the folder or reach a protected name.
    const pats = [ask.toolName === 'Glob' ? input.pattern : undefined, input.glob].filter(x => x !== undefined && x !== null);
    if (!pats.every(g => typeof g === 'string' && freePattern(g))) return 'ask';
    return free ? 'allow' : 'ask';
  }
  if (EDIT_TOOLS.has(ask.toolName)) return locs.length && free ? 'allow' : 'ask';
  return 'ask';
}

const LIMIT_LABEL: Record<string, string> = { five_hour: '5 hours', seven_day: 'Weekly', seven_day_opus: 'Weekly (Opus)', seven_day_sonnet: 'Weekly (Sonnet)' };

export function claudeLimit(info: unknown): LimitWindow | null {
  if (!isObj(info)) return null;
  let used = typeof info.utilization === 'number' ? (info.utilization <= 1 ? info.utilization * 100 : info.utilization) : null;
  if (info.status === 'rejected') used = 100;
  if (used === null) return null;
  let reset = typeof info.resetsAt === 'number' ? info.resetsAt : null;
  if (reset && reset > 1e12) reset = Math.floor(reset / 1000);
  const type = typeof info.rateLimitType === 'string' ? info.rateLimitType : '';
  return { label: LIMIT_LABEL[type] ?? (type || 'Plan'), usedPercent: pct(used), resetsAt: reset };
}

const SIGNED_OUT = /not logged in|please run \/login|login expired|authentication required|oauth (session|token)|invalid api key|could not resolve authentication|token has expired|failed to authenticate|does not have access to claude/i;
const LIMIT = /hit your .*limit|usage limit reached|limit · resets|credit balance is too low|usage credits/i;
const LOST = /no conversation found|failed to resume/i;

export function claudeEnd(result: any, assistantError: string | null, rejected: LimitWindow | null): TurnEnd {
  const text = [result?.result, ...(Array.isArray(result?.errors) ? result.errors : [])].filter(x => typeof x === 'string').join(' ');
  const apiErr = String(result?.api_error ?? '');
  if (!result?.is_error && result?.subtype === 'success') return { status: 'completed' };
  if (assistantError === 'authentication_failed' || apiErr === 'no_credential' || SIGNED_OUT.test(text)) return { status: 'signed_out', message: 'Claude is not signed in for this category' };
  if (assistantError === 'rate_limit' || rejected || LIMIT.test(text)) return { status: 'limit', message: text || 'Claude usage limit reached', resetsAt: rejected?.resetsAt ?? null };
  if (LOST.test(text)) return { status: 'session_lost', message: text };
  return { status: 'failed', message: `Claude: ${text || result?.subtype || 'failed'}`.slice(0, 1000) };
}

// The plan's usage, from Claude's own /usage command in print mode: a local command, no model call,
// nothing counted (num_turns 0). Lines like "Current session: 41% used · 59m of 5h · resets Dec 17, 6pm (UTC)".
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function claudeUsage(text: string, now = Date.now()): LimitWindow[] {
  const out: LimitWindow[] = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^Current ([^:]+): (\d+(?:\.\d+)?)% used(.*)$/);
    if (!m) continue;
    const label = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    let resetsAt: number | null = null;
    const r = m[3].match(/resets ([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2})(?::(\d{2}))?(am|pm) \(UTC\)/);
    if (r && MONTHS.includes(r[1])) {
      const h = (Number(r[3]) % 12) + (r[5] === 'pm' ? 12 : 0);
      const y = new Date(now).getUTCFullYear();
      let t = Date.UTC(y, MONTHS.indexOf(r[1]), Number(r[2]), h, Number(r[4] ?? 0));
      if (t < now - 2 * 86400000) t = Date.UTC(y + 1, MONTHS.indexOf(r[1]), Number(r[2]), h, Number(r[4] ?? 0));
      resetsAt = Math.floor(t / 1000);
    }
    out.push({ label, usedPercent: pct(Number(m[2])), resetsAt });
  }
  return out;
}

export function mcpConfig(servers: McpServer[], gate: { command: string; script: string; socket: string }): string {
  const all: Record<string, unknown> = {};
  for (const s of servers) {
    if (s.name === GATE_SERVER) continue;
    all[s.name] = s.url ? { type: 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) } : { type: 'stdio', command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) };
  }
  all[GATE_SERVER] = { type: 'stdio', command: gate.command, args: [gate.script], env: { AIWS_GATE_SOCKET: gate.socket } };
  return JSON.stringify({ mcpServers: all });
}

const TAKE_BACK_MS = 500;    // after an end with an unread line: time to take it back, not to answer it
const QUIET_MS = 30_000;     // how soon another round must begin after a result, when a line was not read yet

export function createClaudeAdapter(deps: AdapterDeps): Adapter {
  let lastLimits: LimitWindow[] = [];
  const configDir = () => stateFolder(deps, '.claude');
  const argv = (...rest: string[]) => [...(deps.command ?? ['claude']), ...rest];
  const box = (cwd: string, writable: boolean, extra: Bind[] = [], env: Record<string, string> = {}, turn: string | null = null): SandboxOptions => ({
    cwd, writable, home: deps.home,
    binds: [...stateBinds(deps, 'claude', turn), ...extra],
    env: { CLAUDE_CONFIG_DIR: configDir(), DISABLE_AUTOUPDATER: '1', ...env },
  });

  // One short claude process that answers the initialize control request; no model is asked.
  async function askModels(): Promise<ReturnType<typeof claudeModels>> {
    const p = deps.launcher(argv('-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'), box(scratchDir(deps), false));
    p.stderr?.resume();
    p.on('error', () => {});
    const got = new Promise<unknown>((resolve, reject) => {
      lineReader(p.stdout!, l => { const m = parseJson(l); if (isObj(m) && m.type === 'control_response' && m.response?.request_id === 'models') resolve(m.response?.response?.models); });
      p.on('exit', () => reject(new Error('claude exited before answering')));
    });
    p.stdin!.on('error', () => {});
    p.stdin!.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
    try { return claudeModels(await withTimeout(got, 30000, 'claude initialize')); }
    finally { try { p.stdin!.end(); p.kill('SIGTERM'); } catch { /* gone */ } }
  }

  async function askUsage(): Promise<LimitWindow[]> {
    const p = deps.launcher(argv('-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config'), box(scratchDir(deps), false));
    p.stderr?.resume();
    p.on('error', () => {});
    const got = new Promise<string>((resolve, reject) => {
      let text = '';
      lineReader(p.stdout!, l => { const m = parseJson(l); if (!isObj(m)) return; if (m.type === 'assistant' && Array.isArray(m.message?.content)) text += m.message.content.map((b: any) => b?.text ?? '').join(''); if (m.type === 'result') resolve(m.local_command === 'usage' || m.num_turns === 0 ? text : ''); });
      p.on('exit', () => reject(new Error('claude exited before answering')));
    });
    p.stdin!.on('error', () => {});
    p.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: '/usage' }, parent_tool_use_id: null }) + '\n');
    try { return claudeUsage(await withTimeout(got, 30000, 'claude /usage')); }
    finally { try { p.stdin!.end(); p.kill('SIGTERM'); } catch { /* gone */ } }
  }

  async function status(): Promise<ProviderStatus> {
    const st: ProviderStatus = { id: 'claude', label: 'Claude', signedIn: false, detail: null, models: [], defaultModel: null, limits: lastLimits };
    const fresh = await askModels().catch(() => null);
    const kept = bookOf(deps).record('claude', fresh?.models ?? [], fresh?.defaultModel ?? null, fresh?.aliases ?? {});
    if (kept) { st.models = kept.models; st.defaultModel = kept.defaultModel; }
    try {
      const p = deps.launcher(argv('auth', 'status', '--json'), box(scratchDir(deps), false));
      p.stdin?.end();
      p.stderr?.resume();
      let out = '';
      p.stdout!.setEncoding('utf8');
      p.stdout!.on('data', (d: string) => { if (out.length < 1e6) out += d; });
      await withTimeout(new Promise<void>((resolve, reject) => { p.on('exit', () => resolve()); p.on('error', reject); }), 30000, 'claude auth status').catch(e => { p.kill('SIGKILL'); throw e; });
      const j = parseJson(out.trim());
      if (!isObj(j)) throw new Error('unreadable answer');
      st.signedIn = j.loggedIn === true;
      st.detail = st.signedIn ? [j.authMethod, j.subscriptionType].filter(x => typeof x === 'string' && x !== 'none').join(', ') || null : 'Not signed in';
      if (st.signedIn) {
        const used = await askUsage().catch(() => [] as LimitWindow[]);
        if (used.length) st.limits = lastLimits = used;
      }
    } catch (e) {
      st.signedIn = false;
      st.detail = `Claude could not be asked: ${(e as Error).message}`.slice(0, 300);
    }
    return st;
  }

  function run(req: TurnRequest, emit: (e: TurnEvent) => void): TurnHandle {
    const core = turnCore(emit, exitFallback('Claude'), req.bypass === true, { cwd: req.cwd, stateDirs: [configDir()] }, { readOnly: !req.writable });
    const handle: TurnHandle & { setBypass(on: boolean): void } = { respond: core.respond, answer: core.answer, stop: core.stop, done: core.done, setBypass: core.setBypass };
    let gate: Gate | null = null;
    let chosen: { model: string; exact: string | null; note: string | null } | null = null;
    let modelSent = false;
    let forgetConfig: (() => void) | null = null;
    const sayModel = (m: unknown) => {
      if (modelSent || typeof m !== 'string' || !m || m.startsWith('<')) return;
      modelSent = true;
      core.emit({ type: 'model', model: m, note: chosen?.note ?? null });
    };
    let sessionSent = false;
    let assistantError: string | null = null;
    let rejected: LimitWindow | null = null;
    let lastMsgId: string | null = null;
    let textSoFar = false;
    const streamed = new Set<string>();   // message ids whose text came as deltas
    const tools = new Map<string, { kind: ToolKind; title: string }>();
    const refused = new Set<string>();
    let ctxUsed: number | null = null;
    const imagesBefore = listImages(req.cwd);
    let sock: string;
    const dir = turnDir(deps, req.turnId);
    if (process.platform === 'win32') sock = `\\\\.\\pipe\\aiws-gate-${randomBytes(8).toString('hex')}`;
    else sock = path.join(dir, 'gate.sock');

    let colleagues: Colleagues | null = null;
    // Lines written after the first one. Claude repeats a line when it has read it (--replay-user-messages): at the next
    // tool result, or, when it was through, at the start of another round with its own result. So a completed result ends
    // the turn only when nothing is unread. Measured on 2.1.357: after an interrupt or an error it goes on with unread
    // lines by itself, so they are taken back first; it confirms each one.
    const unread = new Map<string, string | null>();      // a line's uuid -> the message's id, null for our own
    let early: { id: string; content: any[] }[] | null = []; // said before the first line went out
    let answering = true;
    let collecting = false;
    let quiet: NodeJS.Timeout | undefined;
    const send = (m: object) => { try { child?.stdin?.write(JSON.stringify(m) + '\n'); } catch { /* gone */ } };
    const addLine = (content: any, id: string | null) => {
      const uuid = randomUUID();
      unread.set(uuid, id);
      answering = true;
      send({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null });
    };
    const takeBack = () => { for (const uuid of unread.keys()) send({ type: 'control_request', request_id: `back-${uuid}`, request: { subtype: 'cancel_async_message', message_uuid: uuid } }); };
    const contentOf = (text: string, attachments: string[]): any[] => {
      const images: any[] = [];
      const others: string[] = [];
      for (const a of attachments) {
        if (IMAGE.test(a)) { const img = (deps.openImage ?? openImageChecked)(a, req.cwd); if (img) { images.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.bytes.toString('base64') } }); continue; } }
        others.push(a);
      }
      return [{ type: 'text', text: others.length ? `${text}\n\nAttached files: ${others.join(', ')}` : text }, ...images];
    };
    handle.say = (id, text, attachments) => {
      if (core.ended || core.stopped || child?.stdin?.destroyed) { core.emit({ type: 'unsaid', id }); return; }
      const content = contentOf(text, attachments);
      if (early) early.push({ id, content }); else addLine(content, id);
    };
    core.done.then(() => { clearTimeout(quiet); for (const m of early ?? []) emit({ type: 'unsaid', id: m.id }); });

    const finish = (e: TurnEnd) => {
      if (core.ended) return;
      takeBack();
      try { const take = imageCollector(req.cwd, path.join(turnDir(deps, req.turnId), 'images')); for (const p of changedImages(imagesBefore, listImages(req.cwd))) { const got = take(p); if (got) core.emit({ type: 'image', path: got }); } } catch { /* bonus */ }
      core.end(e);
      gate?.close();
      core.close(unread.size ? TAKE_BACK_MS : STOP_GRACE_MS); // stdin closed: claude exits by itself once the session is saved
    };

    const onAsk = async (a: GateAsk): Promise<GateAnswer> => {
      const rule = claudePolicy(a, req.cwd, req.writable);
      if (rule === 'allow') return { allow: true };
      if (rule === 'deny') { if (a.toolUseId) refused.add(a.toolUseId); return { allow: false, message: 'This turn has read-only access to the folder; files cannot be changed.' }; }
      const id = a.toolUseId ?? `gate-${randomBytes(6).toString('hex')}`;
      const detail = fullDetail(a.toolName === 'Bash' || a.toolName === 'PowerShell' ? a.input.command : null, a.input);
      const ok = await core.ask(id, claudeKind(a.toolName), claudeTitle(a.toolName, a.input), detail);
      if (!ok && a.toolUseId) refused.add(a.toolUseId);
      return ok ? { allow: true } : { allow: false, message: core.stopped ? 'The turn was stopped.' : core.tooLarge(id) ? TOO_LARGE : DENIED };
    };

    const handleLine = (line: string) => {
      const m = parseJson(line);
      if (!isObj(m)) return;
      clearTimeout(quiet);
      if (core.ended && m.type !== 'control_response') return; // a round it began by itself after the end
      if (!sessionSent && typeof m.session_id === 'string' && m.session_id) { sessionSent = true; core.emit({ type: 'session', nativeSessionId: m.session_id }); }
      if (m.type === 'system' && m.subtype === 'init') { sayModel(m.model); forgetConfig?.(); }
      if (m.type === 'assistant' && isObj(m.message)) sayModel(m.message.model);
      switch (m.type) {
        case 'stream_event': {
          if (m.parent_tool_use_id) return; // helper agents' words are not the answer
          const ev = m.event;
          if (!isObj(ev)) return;
          if (ev.type === 'message_start' && isObj(ev.message) && typeof ev.message.id === 'string') {
            if (lastMsgId !== ev.message.id) { lastMsgId = ev.message.id; if (textSoFar) core.emit({ type: 'text', delta: '\n\n' }); }
            streamed.add(ev.message.id);
          }
          if (ev.type === 'content_block_delta' && isObj(ev.delta)) {
            if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') { textSoFar = true; core.emit({ type: 'text', delta: ev.delta.text }); }
            else if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') core.emit({ type: 'thinking', delta: ev.delta.thinking });
          }
          return;
        }
        case 'assistant': {
          const msg = m.message;
          if (typeof m.error === 'string') assistantError = m.error;
          if (!isObj(msg) || !Array.isArray(msg.content)) return;
          if (isObj(msg.usage)) ctxUsed = (Number(msg.usage.input_tokens) || 0) + (Number(msg.usage.cache_read_input_tokens) || 0) + (Number(msg.usage.cache_creation_input_tokens) || 0) + (Number(msg.usage.output_tokens) || 0) || ctxUsed;
          const synthetic = typeof m.error === 'string' || m.is_api_error_message === true;
          for (const b of msg.content) {
            if (!isObj(b)) continue;
            if (b.type === 'text' && typeof b.text === 'string' && !m.parent_tool_use_id && !synthetic && !streamed.has(String(msg.id))) {
              if (lastMsgId !== msg.id) { if (textSoFar) core.emit({ type: 'text', delta: '\n\n' }); lastMsgId = String(msg.id); }
              textSoFar = true;
              core.emit({ type: 'text', delta: b.text });
            } else if (b.type === 'tool_use' && typeof b.id === 'string') {
              const name = String(b.name ?? 'tool');
              if (name === GATE_TOOL || OWN_TOOLS.has(name)) continue; // the runner shows the question itself ("Asked Gemini: ...")
              const t = { kind: claudeKind(name), title: claudeTitle(name, b.input) };
              tools.set(b.id, t);
              core.emit({ type: 'tool', id: b.id, kind: t.kind, title: t.title, status: 'running' });
            }
          }
          return;
        }
        case 'control_response': {
          const back = isObj(m.response) && isObj(m.response.response) ? m.response.response : null;
          if (back?.cancelled !== true || typeof back.message_uuid !== 'string') return;
          const id = unread.get(back.message_uuid);
          unread.delete(back.message_uuid);
          if (id) core.emit({ type: 'unsaid', id });
          return;
        }
        case 'user': {
          if (m.isReplay === true && typeof m.uuid === 'string') {
            const id = unread.get(m.uuid);
            unread.delete(m.uuid);
            if (id) core.emit({ type: 'said', id });
            return;
          }
          const content = isObj(m.message) && Array.isArray(m.message.content) ? m.message.content : [];
          for (const b of content) {
            if (!isObj(b) || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
            const t = tools.get(b.tool_use_id);
            if (!t) continue;
            const raw = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => c?.type === 'text' ? c.text : `[${c?.type ?? 'content'}]`).join('\n') : '';
            const status = refused.has(b.tool_use_id) ? 'refused' : b.is_error ? 'failed' : 'done';
            core.emit({ type: 'tool', id: b.tool_use_id, kind: t.kind, title: t.title, status, output: capOutput(raw) });
          }
          return;
        }
        case 'rate_limit_event': {
          const l = claudeLimit(m.rate_limit_info);
          if (!l) return;
          if (m.rate_limit_info?.status === 'rejected') rejected = l;
          lastLimits = [...lastLimits.filter(x => x.label !== l.label), l];
          core.emit({ type: 'limits', limits: lastLimits });
          return;
        }
        case 'result': {
          const u = isObj(m.usage) ? m.usage : {};
          const input = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
          const size = isObj(m.modelUsage) ? Object.values(m.modelUsage).map((x: any) => Number(x?.contextWindow) || 0).find(Boolean) ?? null : null;
          if (input || u.output_tokens) core.emit({ type: 'usage', inputTokens: input, outputTokens: Number(u.output_tokens) || 0, contextUsed: ctxUsed, contextSize: size });
          const end: TurnEnd = core.stopped ? { status: 'stopped' } : claudeEnd(m, assistantError, rejected);
          // Results the lead did not wait for (assign with wait: false, or a long wait it gave up on) come back as a
          // follow-up message in the same session before the turn ends.
          if (end.status !== 'completed') { finish(end); return; }
          if (unread.size) { // another round follows with what it has not read yet; it starts at once
            quiet = setTimeout(() => finish(end), QUIET_MS);
            return;
          }
          answering = false;
          if (collecting) return;
          collecting = true;
          (colleagues?.undelivered() ?? Promise.resolve(null)).then(text => {
            collecting = false;
            if (core.stopped || !child?.stdin || child.stdin.destroyed) { finish(core.stopped ? { status: 'stopped' } : end); return; }
            if (text) addLine(`Results have arrived.\n\n${text}`, null);
            else if (!answering) finish(end); // else the person wrote meanwhile: another result follows
          });
          return;
        }
        default: return; // system/init, status, api_retry, control responses, anything new
      }
    };

    core.onStop(() => {
      const c = child;
      if (c?.stdin && !c.stdin.destroyed) {
        takeBack();
        try { c.stdin.write(JSON.stringify({ type: 'control_request', request_id: `stop-${randomBytes(4).toString('hex')}`, request: { subtype: 'interrupt' } }) + '\n'); } catch { /* gone */ }
      } else { core.end({ status: 'stopped' }); core.kill(); }
      setTimeout(() => { if (!core.ended) finish({ status: 'stopped' }); else core.kill(); }, STOP_GRACE_MS).unref();
    });

    let child: ReturnType<typeof deps.launcher> | null = null;
    (async () => {
      let ssh: Awaited<ReturnType<typeof turnSsh>> = null;
      try { ssh = await turnSsh(deps, req); }
      catch (e) { core.end({ status: 'failed', message: `Claude: the connected servers could not be set up: ${(e as Error).message}` }); return; }
      core.done.then(() => ssh?.stop());
      if (core.stopped) { ssh?.stop(); core.end({ status: 'stopped' }); return; }
      try { gate = await openGate(sock, onAsk); }
      catch (e) { core.end({ status: 'failed', message: `Claude's approval channel could not open: ${(e as Error).message}` }); return; }
      if (core.stopped) { gate.close(); core.end({ status: 'stopped' }); return; }
      const gateCfg = deps.boxed
        ? { command: 'node', script: IN_BOX.gateScript, socket: IN_BOX.gateSocket }
        : { command: process.execPath, script: GATE_SCRIPT, socket: sock };
      const pick = await pickModel(deps, 'claude', 'Claude', req.model, status);
      chosen = pick;
      const known = bookOf(deps).last('claude')?.models.find(m => m.id === pick.model);
      const mcpFile = path.join(dir, 'mcp-config.json');
      let turnMcp: Awaited<ReturnType<typeof openTurnMcp>>;
      let shield: ReturnType<typeof projectShield>;
      try {
        shield = projectShield(deps, req.cwd, path.join(turnDir(deps, req.turnId), 'hide'));
        turnMcp = await openTurnMcp(req.mcp, { stateDir: deps.stateDir, home: deps.home, launcher: deps.launcher, boxed: deps.boxed, turnDir: turnDir(deps, req.turnId), cwd: req.cwd, writable: req.writable, shield });
      }
      catch (e) { gate?.close(); core.end({ status: 'failed', message: `Claude: the turn could not be prepared: ${(e as Error).message}` }); return; }
      try { colleagues = await openColleagues(deps, req, core); turnMcp = withColleagues(turnMcp, colleagues); }
      catch (e) { turnMcp.close(); gate?.close(); core.end({ status: 'failed', message: `Claude: the turn could not be prepared: ${(e as Error).message}` }); return; }
      core.done.then(() => turnMcp.close());
      const skills = skillsMount(deps, req, 'claude');
      fs.writeFileSync(mcpFile, mcpConfig(turnMcp.servers, gateCfg), { mode: 0o600 });
      forgetConfig = () => { try { fs.writeFileSync(mcpFile, '{"mcpServers":{}}'); fs.rmSync(mcpFile, { force: true }); } catch { /* gone */ } };
      core.done.then(() => forgetConfig?.());
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
        '--model', pick.model,
        ...(req.effort && (!known || known.efforts.includes(req.effort)) ? ['--effort', req.effort] : []),
        // the configuration (URLs, headers, tokens) goes in a file, never on the command line, which every
        // process in the box could read from /proc. Emptied and removed as soon as Claude has started.
        '--strict-mcp-config', '--mcp-config', deps.boxed ? MCP_CONFIG_IN_BOX : mcpFile,
        '--permission-prompt-tool', GATE_TOOL,
        // default, not acceptEdits: acceptEdits also lets mkdir, touch, mv and cp run unasked. File tools
        // inside the folder are still free, through the gate's policy; shell commands ask.
        '--permission-mode', 'default',
        // A project's settings never run anything: no hooks from any source, and only the user's own settings are
        // read (a second wall behind the hidden .claude; it also keeps nested sub/.claude/skills away, measured).
        // That source setting also stops Claude reading the project's CLAUDE.md, so the runner hands it over below.
        '--settings', '{"disableAllHooks":true}', '--setting-sources', 'user',
        ...skills.args,
        ...appendPrompt(standingInstructions(req), projectInstructions(req.cwd)),
        ...(req.nativeSessionId ? ['--resume', req.nativeSessionId] : [])];
      const binds: Bind[] = deps.boxed ? [{ src: GATE_SCRIPT, dest: IN_BOX.gateScript, mode: 'ro' }, { src: sock, dest: IN_BOX.gateSocket, mode: 'rw' }, { src: mcpFile, dest: MCP_CONFIG_IN_BOX, mode: 'ro' }] : [];
      try { child = deps.launcher(argv(...args), withShield(withMcp(withSsh(withSkills(box(req.cwd, req.writable, binds, { MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000) }, deps.boxed ? dir : null), skills), ssh), turnMcp), shield)); }
      catch (e) { gate.close(); core.end({ status: 'failed', message: `Claude could not start: ${(e as Error).message}` }); return; }
      core.attach(child);
      child.on('exit', () => gate?.close());
      lineReader(child.stdout!, handleLine);
      // "/name" of an enabled skill becomes Claude's own skill call; any other leading slash stays text.
      const call = skillCall(req.prompt, req.skillsDir);
      const body = call ? slashText(call) : plainText(req.prompt);
      send({ type: 'user', message: { role: 'user', content: contentOf(body, req.attachments) }, parent_tool_use_id: null });
      for (const m of early ?? []) addLine(m.content, m.id);
      early = null;
    })();

    core.done.then(() => gate?.close());
    return handle;
  }

  // Only the plan's limits: Claude's own /usage, a local command without a model call and without a session
  // (--no-session-persistence). Never touches signedIn or models; throws on trouble, so the engine keeps its numbers.
  async function limits(): Promise<LimitWindow[]> {
    const l = await askUsage();
    if (l.length) lastLimits = l;
    return l;
  }

  async function account(): Promise<AccountAccess> {
    const o = accountBox(deps, configDir(), { CLAUDE_CONFIG_DIR: configDir(), DISABLE_AUTOUPDATER: '1', NO_BROWSER: '1' });
    return { login: argv('auth', 'login', '--claudeai'), logout: argv('auth', 'logout'), launch: (cmd, pty) => deps.launcher(pty ? ptyCommand(cmd) : cmd, o) };
  }

  return { id: 'claude', status, run, limits, account };
}
