// Gemini through `agy acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio, one process per turn).
// Shapes from dev/probe/agy.ndjson and test/adapters/fixtures/agy-live.ndjson (agy 1.5.32).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Adapter, LimitWindow, ModelInfo, ProviderStatus, ToolKind, TurnEnd, TurnEvent, TurnHandle, TurnRequest, McpServer } from '../contract.ts';
import type { SandboxOptions } from '../sandbox.ts';
import type { Keyring } from '../keyring.ts';
import { rpcPeer, RpcError, isObj, lineReader, parseJson, type RpcPeer, type RpcId } from './rpc.ts';
import { withMcp } from '../mcp-catalog.ts';
import { openTurnMcp } from '../mcp-turn.ts';
import {
  OutputBuffer, capOutput, changedImages, exitFallback, insideDir, listImages, localId, pct,
  scratchDir, stateFolder, STOP_GRACE_MS, turnCore, withTimeout, type AdapterDeps, turnSsh, withSsh, bookOf, pickModel,
  turnDir, withSkills, fullDetail, freePath, freePattern, accountBox, ptyCommand, type AccountAccess, stateBinds, openColleagues, withColleagues, standingInstructions, type Colleagues, COLLEAGUE_SERVER, COLLEAGUE_TOOL_NAME, projectShield, withShield,
} from './common.ts';
import { imageCollector, openImageChecked } from './output.ts';
import { skillCall, slashText, plainText, skillsMount } from './skills.ts';

const INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'aiws', version: '1' } };
const BUS_IN_BOX = '/run/keyring/bus';
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

export interface AgyDeps extends AdapterDeps { keyring: Keyring | null }

const isAuth = (m: string) => /authentication required|not (signed|logged) in|sign in|log ?in required|unauthenticated/i.test(m);
const isLimit = (m: string) => /quota|rate.?limit|resource.?exhausted|limit (reached|exceeded)|usage limit|429/i.test(m);
const isLost = (e: unknown) => e instanceof RpcError && (e.code === -32002 || /session not found/i.test(e.message));

export function agyErrorEnd(e: unknown): TurnEnd {
  const msg = e instanceof Error ? e.message : String(e);
  if (isAuth(msg)) return { status: 'signed_out', message: 'Gemini is not signed in for this category' };
  if (isLost(e)) return { status: 'session_lost', message: msg };
  if (isLimit(msg)) return { status: 'limit', message: msg, resetsAt: null };
  return { status: 'failed', message: `Gemini: ${msg}`.slice(0, 1000) };
}

function kindOf(k: unknown): ToolKind {
  switch (k) {
    case 'execute': return 'command';
    case 'edit': case 'delete': case 'move': return 'edit';
    case 'read': return 'read';
    case 'search': return 'search';
    case 'fetch': return 'web';
    default: return 'other';
  }
}

function toolText(u: any): string | undefined {
  const parts: string[] = [];
  for (const c of Array.isArray(u?.content) ? u.content : []) {
    if (c?.type === 'content' && c.content?.type === 'text') parts.push(String(c.content.text));
    else if (c?.type === 'diff') parts.push(`${c.path ?? ''}\n${c.newText ?? ''}`);
  }
  if (parts.length) return capOutput(parts.join('\n'));
  if (u?.rawOutput !== undefined && !(isObj(u.rawOutput) && !Object.keys(u.rawOutput).length)) return capOutput(isObj(u.rawOutput) && typeof u.rawOutput.output === 'string' ? u.rawOutput.output : u.rawOutput);
  return undefined;
}

function toolStatus(s: unknown): 'running' | 'done' | 'failed' {
  return s === 'completed' ? 'done' : s === 'failed' ? 'failed' : 'running';
}

export function acpMcp(list: McpServer[]): unknown[] {
  return list.map(s => s.url
    ? { type: 'http', name: s.name, url: s.url, headers: Object.entries(s.headers ?? {}).map(([name, value]) => ({ name, value })) }
    : { name: s.name, command: s.command ?? '', args: s.args ?? [], env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })) });
}

// `agy usage --json`: groups of buckets with the fraction that is left.
export function agyLimits(out: unknown): LimitWindow[] {
  const groups = isObj(out) && isObj(out.command) && isObj(out.command.data) && Array.isArray(out.command.data.groups) ? out.command.data.groups : [];
  const res: LimitWindow[] = [];
  for (const g of groups) for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
    if (typeof b?.remaining_fraction !== 'number') continue;
    const t = b.reset_time ? Date.parse(b.reset_time) : NaN;
    res.push({ label: `${g.name}: ${b.window === '5h' ? '5 hours' : b.window === 'weekly' ? 'Weekly' : b.window ?? b.name}`, usedPercent: pct((1 - b.remaining_fraction) * 100), resetsAt: Number.isFinite(t) ? Math.floor(t / 1000) : null });
  }
  return res;
}

// "auto" first: the model agy itself selects for a new session.
export function agyModels(configOptions: unknown): { models: ModelInfo[]; defaultModel: string | null; aliases: Record<string, string> } {
  const opts: any[] = Array.isArray(configOptions) ? configOptions : [];
  const model = opts.find(o => o?.id === 'model' || o?.category === 'model');
  const thought = opts.find(o => o?.id === 'thought_level' || o?.category === 'thought_level');
  const efforts: string[] = (thought?.options ?? []).map((o: any) => String(o.value));
  const def = thought?.currentValue ? String(thought.currentValue) : null;
  // Claude and GPT models offered through Google are left out: those vendors take part on their own.
  const fixed: ModelInfo[] = (model?.options ?? []).filter((o: any) => !/claude|anthropic|gpt|openai/i.test(`${o?.value} ${o?.name}`)).map((o: any) => ({ id: String(o.value), label: String(o.name ?? o.value), efforts, defaultEffort: def, resolves: null, isNew: false }));
  const cur = fixed.find(m => m.id === String(model?.currentValue ?? ''));
  if (!cur) return { models: fixed, defaultModel: fixed[0]?.id ?? null, aliases: {} };
  return { models: [{ ...cur, id: 'auto', label: 'Recommended', resolves: cur.label }, ...fixed], defaultModel: 'auto', aliases: { auto: cur.id } };
}

const isObjLike = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// agy names an MCP tool mcp_<server>_<tool>; no server of a person may start with "aiws" (mcp-turn.ts).
export const AGY_COLLEAGUE_SLICE_S = 160;
const COLLEAGUE_AGY = `mcp_${COLLEAGUE_SERVER}_${COLLEAGUE_TOOL_NAME}`;
const ASSIGN_AGY = `mcp_${COLLEAGUE_SERVER}_assign`;
const isColleague = (t: any) => [COLLEAGUE_AGY, ASSIGN_AGY].includes(t?.name) || [`Run ${COLLEAGUE_AGY}`, `Run ${ASSIGN_AGY}`].includes(t?.title);

export function createAgyAdapter(deps: AgyDeps): Adapter {
  const gemini = () => stateFolder(deps, '.gemini');
  const argv = (...rest: string[]) => [...(deps.command ?? ['agy']), ...rest];
  const box = (cwd: string, writable: boolean, bus: string | null): SandboxOptions => ({
    cwd, writable, home: deps.home,
    binds: [...stateBinds(deps, 'agy', null), ...(bus ? [{ src: bus, dest: BUS_IN_BOX, mode: 'rw' as const }] : [])],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...(bus ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${BUS_IN_BOX}` } : {}) },
  });
  const bus = async () => deps.keyring ? deps.keyring.ensure() : null;

  function connect(p: ReturnType<typeof deps.launcher>, onNote: (m: string, params: any) => void, onReq: (id: RpcId, m: string, params: any) => void): RpcPeer {
    const rpc = rpcPeer(p.stdout!, p.stdin!, { jsonrpc: true, onNotification: onNote, onRequest: onReq });
    p.on('exit', () => rpc.close('agy exited'));
    p.on('error', (e: Error) => rpc.close(`agy could not run: ${e.message}`));
    return rpc;
  }

  async function usage(b: string | null): Promise<LimitWindow[]> {
    const p = deps.launcher(argv('usage', '--json'), box(scratchDir(deps), false, b));
    let text = '';
    p.stdin?.end();
    lineReader(p.stdout!, l => { text += l + '\n'; });
    p.stderr?.resume();
    await withTimeout(new Promise<void>((resolve) => { p.on('exit', () => resolve()); p.on('error', () => resolve()); }), 20000, 'agy usage').catch(() => p.kill('SIGKILL'));
    return agyLimits(parseJson(text.trim().split('\n').pop() ?? ''));
  }

  async function status(): Promise<ProviderStatus> {
    const st: ProviderStatus = { id: 'gemini', label: 'Gemini', signedIn: false, detail: null, models: [], defaultModel: null, limits: [] };
    let aliases: Record<string, string> = {};
    let p: ReturnType<typeof deps.launcher> | null = null;
    try {
      const b = await bus();
      p = deps.launcher(argv('acp'), box(scratchDir(deps), false, b));
      p.stderr?.resume();
      p.on('error', () => {});
      const rpc = connect(p, () => {}, (id) => rpc.respondError(id, -32601, 'not supported'));
      await withTimeout((async () => {
        await rpc.request('initialize', INIT, 20000);
        let s: any;
        try { s = await rpc.request('session/new', { cwd: scratchDir(deps), mcpServers: [] }, 30000); }
        catch (e) { if (isAuth((e as Error).message)) { st.detail = 'Not signed in'; return; } throw e; }
        const m = agyModels(s?.configOptions);
        st.models = m.models; st.defaultModel = m.defaultModel; aliases = m.aliases;
        st.signedIn = true;
        st.detail = s?._meta?.antigravity?.tier?.name ? String(s._meta.antigravity.tier.name) : null;
        if (s?.sessionId) await rpc.request('session/close', { sessionId: s.sessionId }, 5000).catch(() => {});
      })(), 60000, 'agy status');
      try { p.stdin?.end(); p.kill('SIGTERM'); } catch { /* gone */ }
      p = null;
      if (st.signedIn) st.limits = await usage(b).catch(() => []);
    } catch (e) {
      st.signedIn = false;
      st.detail = `Gemini could not be asked: ${(e as Error).message}`.slice(0, 300);
    } finally {
      try { p?.stdin?.end(); p?.kill('SIGTERM'); } catch { /* gone */ }
    }
    const kept = bookOf(deps).record('gemini', st.models, st.defaultModel, aliases);
    if (kept) { st.models = kept.models; st.defaultModel = kept.defaultModel; }
    return st;
  }

  function run(req: TurnRequest, emit: (e: TurnEvent) => void): TurnHandle {
    const core = turnCore(emit, exitFallback('Gemini'), req.bypass === true, { cwd: req.cwd, stateDirs: [gemini()] }, { readOnly: !req.writable });
    const refused = new Set<string>();   // tool calls we said no to: agy reports them as failed
    const handle: TurnHandle & { setBypass(on: boolean): void } = { respond: core.respond, answer: core.answer, stop: core.stop, done: core.done, setBypass: core.setBypass };
    const started = Date.now();
    let rpc: RpcPeer | null = null;
    let sessionId: string | null = req.nativeSessionId;
    let loading = false;          // session/load replays history as updates: not news
    let prompting = false;
    let lastMsg: string | null = null;
    let textSoFar = false;
    const tools = new Map<string, { kind: ToolKind; title: string }>();
    const hidden = new Set<string>();
    const perms = new Map<RpcId, any>(); // open permission requests, answered "cancelled" on stop
    let ctx: { used: number | null; size: number | null } = { used: null, size: null };
    const imagesBefore = listImages(req.cwd);

    let colleagues: Colleagues | null = null;
    const finish = (e: TurnEnd, usage?: any) => {
      if (core.ended) return;
      try {
        // The folder first, then agy's own brain/<session> (where its image helper saves); each image once.
        const brain = sessionId ? path.join(gemini(), 'antigravity-cli', 'brain', sessionId) : null;
        const take = imageCollector(req.cwd, path.join(turnDir(deps, req.turnId), 'images'), brain ? [brain] : []);
        const found = changedImages(imagesBefore, listImages(req.cwd));
        if (brain && fs.existsSync(brain)) for (const [p, m] of [...listImages(brain, 3)].sort((a, b) => a[1] - b[1])) if (m >= started - 1000) found.push(p);
        for (const p of found) { const got = take(p); if (got) core.emit({ type: 'image', path: got }); }
      } catch { /* images are a bonus */ }
      if (isObj(usage)) core.emit({ type: 'usage', inputTokens: Number(usage.inputTokens) || 0, outputTokens: Number(usage.outputTokens) || 0, contextUsed: ctx.used, contextSize: ctx.size });
      core.end(e);
      core.kill();
    };

    const onNote = (method: string, params: any) => {
      if (method !== 'session/update' || !isObj(params) || loading) return;
      if (sessionId && params.sessionId && params.sessionId !== sessionId) return;
      const u = params.update;
      if (!isObj(u)) return;
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          if (u.content?.type !== 'text' || typeof u.content.text !== 'string') return;
          if (u.messageId && lastMsg !== u.messageId) { if (textSoFar) core.emit({ type: 'text', delta: '\n\n' }); lastMsg = u.messageId; }
          textSoFar = true;
          core.emit({ type: 'text', delta: u.content.text });
          return;
        case 'agent_thought_chunk':
          if (u.content?.type === 'text' && typeof u.content.text === 'string') core.emit({ type: 'thinking', delta: u.content.text });
          return;
        case 'tool_call': case 'tool_call_update': {
          const id = String(u.toolCallId ?? '');
          if (!id) return;
          if (isColleague(u)) { hidden.add(id); return; } // the runner shows the question itself ("Asked Claude: ...")
          if (hidden.has(id)) return;
          const prev = tools.get(id);
          const t = { kind: u.kind ? kindOf(u.kind) : prev?.kind ?? 'other', title: String(u.title ?? prev?.title ?? u.name ?? 'tool').slice(0, 500) };
          tools.set(id, t);
          const st0 = toolStatus(u.status);
          const st = st0 === 'failed' && refused.has(id) ? 'refused' : st0;
          const out = st === 'running' ? undefined : toolText(u);
          core.emit({ type: 'tool', id, kind: t.kind, title: t.title, status: st, ...(out ? { output: out } : {}) });
          return;
        }
        case 'usage_update':
          if (typeof u.used === 'number') ctx.used = u.used;
          if (typeof u.size === 'number') ctx.size = u.size;
          return;
        default: return; // commands, titles, modes, plans: not part of the turn's record
      }
    };

    const pick = (options: any[], allow: boolean) => {
      // One-time answers only: a standing "always" would outlive this question. Without one, cancel.
      const o = options.find(o => o?.kind === (allow ? 'allow_once' : 'reject_once'));
      return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } };
    };

    const onReq = (id: RpcId, method: string, params: any) => {
      const r = rpc!;
      if (method !== 'session/request_permission') { r.respondError(id, -32601, `${method} is not supported here`); return; }
      const tc = params?.toolCall ?? {};
      const options: any[] = Array.isArray(params?.options) ? params.options : [];
      const kind = kindOf(tc.kind);
      // A location that is not an object with a string path makes every free answer impossible (it asks).
      const rawLocs: any[] = Array.isArray(tc.locations) ? tc.locations : [];
      const locsOk = (tc.locations === undefined || Array.isArray(tc.locations)) && rawLocs.every(l => typeof l?.path === 'string' && l.path !== '');
      const locs: string[] = locsOk ? rawLocs.map(l => l.path) : [];
      // A search's own words (patterns, folders) must not leave the folder either.
      const searchOk = kindOf(tc.kind) !== 'search' || Object.values(isObjLike(tc.rawInput) ? tc.rawInput : {}).flat().every(v => typeof v !== 'string' || freePattern(v) || freePath(v, req.cwd));
      if (core.stopped) { r.respond(id, { outcome: { outcome: 'cancelled' } }); return; }
      if (tc.kind === 'think') { r.respond(id, pick(options, true)); return; }
      // Our colleague tool (lead mode): asking changes nothing, so no question to the owner.
      if (isColleague(tc)) { r.respond(id, pick(options, true)); return; }
      // Reads and searches pass unasked only when every location is known and inside the folder.
      if ((kind === 'read' || kind === 'search') && searchOk && locs.length && locs.every(p => freePath(p, req.cwd))) { r.respond(id, pick(options, true)); return; }
      if (kind === 'edit') {
        if (!req.writable) { if (tc.toolCallId) refused.add(String(tc.toolCallId)); r.respond(id, pick(options, false)); return; }
        if (locs.length && locs.every(p => freePath(p, req.cwd))) { r.respond(id, pick(options, true)); return; }
      }
      perms.set(id, params);
      const raw = tc.rawInput ?? tc.args;
      const detail = fullDetail(isObj(raw) ? raw.CommandLine : null, raw);
      core.ask(String(tc.toolCallId ?? localId('perm')), kind, String(tc.title ?? tc.name ?? 'tool').slice(0, 500), detail).then(ok => {
        if (!perms.delete(id)) return;
        if (!ok && tc.toolCallId) refused.add(String(tc.toolCallId));
        r.respond(id, core.stopped ? { outcome: { outcome: 'cancelled' } } : pick(options, ok));
      });
    };

    core.onStop(() => {
      for (const id of [...perms.keys()]) { perms.delete(id); rpc?.respond(id, { outcome: { outcome: 'cancelled' } }); }
      if (rpc && sessionId && prompting) rpc.notify('session/cancel', { sessionId });
      else { core.end({ status: 'stopped' }); core.kill(); }
      setTimeout(() => { if (!core.ended) finish({ status: 'stopped' }); else core.kill(); }, STOP_GRACE_MS).unref();
    });

    (async () => {
      let b: string | null;
      try { b = await bus(); }
      catch (e) { core.end({ status: 'failed', message: `Gemini's keyring could not start: ${(e as Error).message}` }); return; }
      if (core.stopped) { core.end({ status: 'stopped' }); return; }
      let ssh: Awaited<ReturnType<typeof turnSsh>> = null;
      try { ssh = await turnSsh(deps, req); }
      catch (e) { core.end({ status: 'failed', message: `Gemini: the connected servers could not be set up: ${(e as Error).message}` }); return; }
      core.done.then(() => ssh?.stop());
      if (core.stopped) { ssh?.stop(); core.end({ status: 'stopped' }); return; }
      let p: ReturnType<typeof deps.launcher>;
      let turnMcp: Awaited<ReturnType<typeof openTurnMcp>>;
      let shield: ReturnType<typeof projectShield>;
      try {
        shield = projectShield(deps, req.cwd, path.join(turnDir(deps, req.turnId), 'hide'), true); // agy reads GEMINI.md, AGENTS.md and .agents by itself
        turnMcp = await openTurnMcp(req.mcp, { stateDir: deps.stateDir, home: deps.home, launcher: deps.launcher, boxed: deps.boxed, turnDir: turnDir(deps, req.turnId), cwd: req.cwd, writable: req.writable, shield });
      }
      catch (e) { core.end({ status: 'failed', message: `Gemini: the turn could not be prepared: ${(e as Error).message}` }); return; }
      // agy gives an MCP tool call 3 minutes and no more (measured: "context deadline exceeded" at 3m0s; progress does not
      // extend it), so the tool hands back a ticket every 160 s and the AI calls again to keep waiting.
      try { colleagues = await openColleagues(deps, req, core, AGY_COLLEAGUE_SLICE_S); turnMcp = withColleagues(turnMcp, colleagues); }
      catch (e) { turnMcp.close(); core.end({ status: 'failed', message: `Gemini: the turn could not be prepared: ${(e as Error).message}` }); return; }
      core.done.then(() => turnMcp.close());
      try { p = deps.launcher(argv('acp'), withShield(withMcp(withSsh(withSkills(box(req.cwd, req.writable, b), skillsMount(deps, req, 'agents')), ssh), turnMcp), shield)); }
      catch (e) { core.end({ status: 'failed', message: `Gemini could not start: ${(e as Error).message}` }); return; }
      core.attach(p);
      rpc = connect(p, onNote, onReq);
      try {
        await rpc.request('initialize', INIT, 30000);
        const mcpServers = acpMcp(turnMcp.servers);
        let fresh = false;
        if (sessionId) {
          try { await rpc.request('session/resume', { sessionId, cwd: req.cwd, mcpServers }, 60000); }
          catch (e) {
            if (isAuth((e as Error).message)) throw e;
            // agy answers an unreadable session with "retry, or load it with session/load"
            loading = true;
            try { await rpc.request('session/load', { sessionId, cwd: req.cwd, mcpServers }, 120000); }
            finally { loading = false; }
          }
        } else {
          const s = await rpc.request('session/new', { cwd: req.cwd, mcpServers }, 60000);
          sessionId = String(s?.sessionId ?? '');
          if (!sessionId) throw new Error('no session id');
          fresh = true;
        }
        core.emit({ type: 'session', nativeSessionId: sessionId });
        const pick = await pickModel(deps, 'gemini', 'Gemini', req.model, status);
        const set = await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: pick.model }, 30000);
        const now = (Array.isArray(set?.configOptions) ? set.configOptions : []).find((o: any) => o?.id === 'model')?.currentValue;
        core.emit({ type: 'model', model: typeof now === 'string' && now ? now : pick.exact ?? pick.model, note: pick.note });
        if (req.effort) await rpc.request('session/set_config_option', { sessionId, configId: 'thought_level', value: req.effort }, 30000);
        await rpc.request('session/set_config_option', { sessionId, configId: 'mode', value: 'default' }, 30000).catch(() => {});
        if (core.stopped) { finish({ status: 'stopped' }); return; }
        // "/name" of an enabled skill becomes agy's own command call; any other leading slash stays text.
        const call = skillCall(req.prompt, req.skillsDir);
        const standing = standingInstructions(req);
        const lead = fresh && standing ? standing : '';
        const prompt: any[] = call
          ? [{ type: 'text', text: slashText(call) }, ...(lead ? [{ type: 'text', text: lead }] : [])]
          : [{ type: 'text', text: plainText(lead ? `${lead}\n\n${req.prompt}` : req.prompt) }];
        for (const a of req.attachments) {
          if (IMAGE.test(a)) {
            const img = (deps.openImage ?? openImageChecked)(a, req.cwd);
            if (img) { prompt.push({ type: 'image', mimeType: img.mime, data: img.bytes.toString('base64') }); continue; }
          }
          prompt.push({ type: 'resource_link', uri: pathToFileURL(a).href, name: path.basename(a) });
        }
        prompting = true;
        let res = await rpc.request('session/prompt', { sessionId, prompt });
        // Results the lead did not wait for come back as a follow-up message in the same session.
        while (res?.stopReason === 'end_turn' && colleagues && !core.stopped) {
          const later = await colleagues.undelivered();
          if (!later || core.stopped) break;
          res = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: `Results have arrived.\n\n${later}` }] });
        }
        prompting = false;
        const sr = res?.stopReason;
        if (sr === 'cancelled') finish(core.stopped ? { status: 'stopped' } : { status: 'failed', message: 'Gemini cancelled the turn' }, res?.usage);
        else if (sr === 'refusal') finish({ status: 'failed', message: 'Gemini refused to answer' }, res?.usage);
        else finish({ status: 'completed' }, res?.usage); // end_turn, max_tokens, max_turn_requests
      } catch (e) {
        prompting = false;
        if (core.ended) return;
        if (e instanceof RpcError && e.code === -32099 && !/timed out/.test(e.message)) return; // the exit handler reports it
        if (core.stopped) { finish({ status: 'stopped' }); return; }
        finish(agyErrorEnd(e));
      }
    })();

    return handle;
  }

  // Only the plan's limits: `agy usage --json`, no model call, no session. Never touches signedIn or models.
  async function limits(): Promise<LimitWindow[]> { return usage(await bus()); }

  // --no-browser: a link and a code to paste back. The login lands in the runner's own keyring (the bus).
  async function account(): Promise<AccountAccess> {
    const b = await bus();
    const o = accountBox(deps, gemini(), { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...(b ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${BUS_IN_BOX}` } : {}) }, b ? [{ src: b, dest: BUS_IN_BOX, mode: 'rw' }] : []);
    return { login: argv('login', '--no-browser'), logout: argv('logout'), launch: (cmd, pty) => deps.launcher(pty ? ptyCommand(cmd) : cmd, o) };
  }

  return { id: 'gemini', status, run, limits, account };
}
