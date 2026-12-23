// ChatGPT through `codex app-server` (JSON-RPC over stdio, one process per turn).
// Protocol checked against `codex app-server generate-ts` for 0.178.0 and the recordings in dev/probe.
import fs from 'node:fs';
import path from 'node:path';
import type { Adapter, LimitWindow, ModelInfo, ProviderStatus, ToolKind, TurnEnd, TurnEvent, TurnHandle, TurnRequest } from '../contract.ts';
import type { SandboxOptions } from '../sandbox.ts';
import { rpcPeer, RpcError, isObj, type RpcPeer, type RpcId } from './rpc.ts';
import { withMcp } from '../mcp-catalog.ts';
import { openTurnMcp } from '../mcp-turn.ts';
import {
  OutputBuffer, capOutput, changedImages, exitFallback, insideDir, listImages, localId, pct, resumeAt,
  scratchDir, stateFolder, STOP_GRACE_MS, turnCore, windowLabel, withTimeout, type AdapterDeps, turnSsh, withSsh, bookOf, pickModel,
  turnDir, withSkills, freePath, projectDocs, accountBox, ptyCommand, type AccountAccess, stateBinds, openColleagues, withColleagues, standingInstructions, type Colleagues, COLLEAGUE_SERVER, COLLEAGUE_TOOL_NAME, projectShield, withShield,
  fullDetail,
} from './common.ts';
import { imageCollector } from './output.ts';
import { skillCall, skillsMount } from './skills.ts';

const CLIENT = { name: 'aiws', title: 'AI workspace', version: '1' };

// Codex's own sandbox works inside ours (tested on the server, 17 Dec 2026), so it stays on as a
// second wall. AIWS_CODEX_SANDBOX=off switches to danger-full-access; approvals ask either way.
function nestedSandbox(): boolean { return process.env.AIWS_CODEX_SANDBOX !== 'off'; }

export function codexLimits(rl: unknown): LimitWindow[] {
  if (!isObj(rl)) return [];
  const out: LimitWindow[] = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!isObj(w)) continue;
    out.push({ label: windowLabel(w.windowDurationMins), usedPercent: pct(w.usedPercent), resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : null });
  }
  return out;
}

function httpStatus(info: unknown): number | null {
  if (!isObj(info)) return null;
  for (const v of Object.values(info)) if (isObj(v) && typeof v.httpStatusCode === 'number') return v.httpStatusCode;
  return null;
}

// Maps codex's error info to how the turn ends. null: not one of ours, use 'failed'.
export function codexErrorEnd(err: unknown, limits: LimitWindow[]): TurnEnd | null {
  if (!isObj(err)) return null;
  const info = err.codexErrorInfo;
  const message = String(err.message ?? 'error');
  const status = httpStatus(info);
  if (info === 'unauthorized' || status === 401) return { status: 'signed_out', message: 'ChatGPT is not signed in for this category' };
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return { status: 'limit', message, resetsAt: resumeAt(limits) };
  return null;
}

function commandKind(item: any): ToolKind {
  const acts: any[] = Array.isArray(item?.commandActions) ? item.commandActions : [];
  if (acts.length && acts.every(a => a?.type === 'read')) return 'read';
  if (acts.length && acts.every(a => a?.type === 'search' || a?.type === 'listFiles')) return 'search';
  return 'command';
}

function commandTitle(item: any): string {
  const acts: any[] = Array.isArray(item?.commandActions) ? item.commandActions : [];
  const c = acts.map(a => a?.command).filter(Boolean).join(' && ');
  return String(c || item?.command || 'command').slice(0, 500);
}

function itemTool(item: any): { kind: ToolKind; title: string } | null {
  switch (item?.type) {
    case 'commandExecution': return { kind: commandKind(item), title: commandTitle(item) };
    case 'fileChange': return { kind: 'edit', title: (item.changes ?? []).map((c: any) => c?.path).filter(Boolean).join(', ').slice(0, 500) || 'file change' };
    case 'mcpToolCall': return item.server === 'aiws_colleague' ? null : { kind: 'mcp', title: `${item.server ?? 'mcp'}: ${item.tool ?? ''}` }; // the runner shows a colleague's question itself
    case 'dynamicToolCall': return { kind: 'other', title: String(item.tool ?? 'tool') };
    case 'webSearch': return { kind: 'web', title: String(item.query ?? 'web search').slice(0, 500) };
    case 'imageGeneration': return { kind: 'image', title: String(item.revisedPrompt ?? 'image').slice(0, 500) };
    case 'imageView': return { kind: 'read', title: String(item.path ?? 'image') };
    case 'collabAgentToolCall': case 'subAgentActivity': return { kind: 'other', title: 'helper agent' };
    default: return null;
  }
}

function itemStatus(item: any): 'running' | 'done' | 'failed' | 'refused' {
  const s = item?.status;
  if (s === 'declined') return 'refused';
  if (item?.type === 'mcpToolCall' && /user (rejected|cancelled) MCP tool call/i.test(String(item.error?.message ?? ''))) return 'refused';
  if (s === 'failed') return 'failed';
  if (item?.type === 'dynamicToolCall' && item.success === false) return 'failed';
  if (item?.type === 'commandExecution' && typeof item.exitCode === 'number' && item.exitCode !== 0) return 'failed';
  if (item?.type === 'imageGeneration' && item.failure) return 'failed';
  return 'done';
}

function itemOutput(item: any, live: OutputBuffer | undefined): string | undefined {
  switch (item?.type) {
    case 'commandExecution': return typeof item.aggregatedOutput === 'string' ? capOutput(item.aggregatedOutput) : live?.value();
    case 'fileChange': return capOutput((item.changes ?? []).map((c: any) => c?.diff ?? '').join('\n'));
    case 'mcpToolCall': return item.error ? capOutput(item.error?.message ?? item.error) : item.result ? capOutput(item.result?.content ?? item.result) : undefined;
    case 'dynamicToolCall': return item.contentItems ? capOutput(item.contentItems) : undefined;
    case 'imageGeneration': return item.failure ? capOutput(item.failure?.message ?? item.failure) : undefined;
    default: return undefined;
  }
}

const IMAGE_MIME = /\.(png|jpe?g|webp|gif)$/i;

// The second lock (the first is the shield): the project is not trusted, so codex reads no project config,
// hooks, rules or MCP servers, whatever lies on disk (measured: a .codex link's MCP server ran without it).
// How long codex waits for one ask_colleague call (tool_timeout_sec); measured on the server, see the report.
export const COLLEAGUE_WAIT_S = 900;
export const COLLEAGUE_SLICE_S = 240;

function untrusted(cwd: string): Record<string, { trust_level: string }> {
  const out: Record<string, { trust_level: string }> = { [cwd]: { trust_level: 'untrusted' } };
  try { out[fs.realpathSync(cwd)] = { trust_level: 'untrusted' }; } catch { /* the folder as given */ }
  return out;
}

export function createCodexAdapter(deps: AdapterDeps): Adapter {
  let lastLimits: LimitWindow[] = [];
  const codexHome = () => stateFolder(deps, '.codex');
  const argv = () => [...(deps.command ?? ['codex']), 'app-server'];
  const box = (cwd: string, writable: boolean): SandboxOptions => {
    const ch = codexHome();
    return { cwd, writable, home: deps.home, binds: stateBinds(deps, 'codex', null), env: { CODEX_HOME: ch, NO_BROWSER: '1' } };
  };

  function connect(p: ReturnType<typeof deps.launcher>, on: { note(method: string, params: any): void; req(id: RpcId, method: string, params: any): void }): RpcPeer {
    const rpc = rpcPeer(p.stdout!, p.stdin!, { jsonrpc: false, onNotification: on.note, onRequest: on.req });
    p.on('exit', () => rpc.close('codex exited'));
    p.on('error', (e: Error) => rpc.close(`codex could not run: ${e.message}`));
    return rpc;
  }

  async function status(): Promise<ProviderStatus> {
    const st: ProviderStatus = { id: 'chatgpt', label: 'ChatGPT', signedIn: false, detail: null, models: [], defaultModel: null, limits: [] };
    let autoId: string | null = null;
    let p: ReturnType<typeof deps.launcher> | null = null;
    try {
      p = deps.launcher(argv(), box(scratchDir(deps), false));
      p.stderr?.resume();
      p.on('error', () => { /* reported by the requests failing */ });
      const rpc = connect(p, { note() {}, req(id) { rpc.respondError(id, -32601, 'not supported'); } });
      await withTimeout((async () => {
        await rpc.request('initialize', { clientInfo: CLIENT }, 15000);
        rpc.notify('initialized');
        const acc = await rpc.request('account/read', {}, 15000);
        st.signedIn = !!acc?.account;
        if (acc?.account) st.detail = acc.account.type === 'chatgpt' ? `ChatGPT ${acc.account.planType ?? ''}`.trim() : String(acc.account.type);
        else st.detail = 'Not signed in';
        const models: ModelInfo[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 10; i++) {
          const page: any = await rpc.request('model/list', cursor ? { cursor } : {}, 15000);
          for (const m of page?.data ?? []) {
            if (!m || m.hidden) continue;
            models.push({ id: String(m.id), label: String(m.displayName ?? m.id), efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => String(e.reasoningEffort)), defaultEffort: m.defaultReasoningEffort ?? null, resolves: null, isNew: false });
            if (m.isDefault) st.defaultModel = String(m.id);
          }
          cursor = page?.nextCursor ?? null;
          if (!cursor) break;
        }
        if (!st.defaultModel && models.length) st.defaultModel = models[0].id;
        const def = models.find(m => m.id === st.defaultModel);
        // "auto": the model codex marks as default, whichever that is when a turn starts
        st.models = def ? [{ id: 'auto', label: 'Recommended', efforts: def.efforts, defaultEffort: def.defaultEffort, resolves: def.label, isNew: false }, ...models] : models;
        if (def) { st.defaultModel = 'auto'; autoId = def.id; }
        if (st.signedIn) {
          try {
            const r = await rpc.request('account/rateLimits/read', undefined, 15000);
            st.limits = lastLimits = codexLimits(r?.rateLimits);
          } catch { st.limits = lastLimits; }
        }
      })(), 45000, 'codex status');
    } catch (e) {
      st.signedIn = false;
      st.detail = `ChatGPT could not be asked: ${(e as Error).message}`.slice(0, 300);
    } finally {
      try { p?.stdin?.end(); p?.kill('SIGTERM'); } catch { /* gone */ }
    }
    const kept = bookOf(deps).record('chatgpt', st.models, st.defaultModel, autoId ? { auto: autoId } : {});
    if (kept) { st.models = kept.models; st.defaultModel = kept.defaultModel; }
    return st;
  }

  function run(req: TurnRequest, emit: (e: TurnEvent) => void): TurnHandle {
    const core = turnCore(emit, exitFallback('ChatGPT'), req.bypass === true, { cwd: req.cwd, stateDirs: [codexHome()] }, { readOnly: !req.writable });
    // Images only from the working folder or codex's own generated_images (savedPath comes from the CLI).
    const take = imageCollector(req.cwd, path.join(turnDir(deps, req.turnId), 'images'), [path.join(codexHome(), 'generated_images')]);
    const handle: TurnHandle & { setBypass(on: boolean): void } = { respond: core.respond, answer: core.answer, stop: core.stop, done: core.done, setBypass: core.setBypass };
    const started = Date.now();
    let threadId: string | null = req.nativeSessionId;
    let turnId: string | null = null;
    let rpc: RpcPeer | null = null;
    let pendingError: any = null;
    const items = new Map<string, any>();
    const outputs = new Map<string, OutputBuffer>();
    let lastTextItem: string | null = null;
    let textSoFar = false;
    const streamed = new Set<string>();
    const delivered = new Set<string>();
    const emitText = (id: string, delta: string) => {
      if (!delta) return;
      if (lastTextItem !== id) {
        if (textSoFar) core.emit({ type: 'text', delta: '\n\n' });
        lastTextItem = id;
      }
      textSoFar = true;
      core.emit({ type: 'text', delta });
    };
    let usage = { input: 0, output: 0, contextUsed: null as number | null, contextSize: null as number | null };

    const imagesBefore = listImages(req.cwd);
    let colleagues: Colleagues | null = null;
    let lastModel = ''; let lastPolicy: unknown = null;
    // The person's messages while this turn runs: turn/steer. Measured on 0.180.0: codex drops the text it is writing
    // when it is steered, so a message waits for the end of that text; the message shows as an item with our id once the
    // AI has it; a turn that is over refuses it; an interrupt forgets one that was accepted and not read.
    const toSay: { id: string; input: any[] }[] = [];
    const unread = new Set<string>();
    const asking = new Set<Promise<void>>();
    let turnOpen = false;
    let writing: string | null = null;
    const giveBack = (id: string) => { unread.delete(id); core.emit({ type: 'unsaid', id }); };
    const inputOf = (text: string, attachments: string[]): any[] => {
      const others = attachments.filter(a => !IMAGE_MIME.test(a));
      return [{ type: 'text', text: others.length ? `${text}\n\nAttached files: ${others.join(', ')}` : text, text_elements: [] },
        ...attachments.filter(a => IMAGE_MIME.test(a)).map(path => ({ type: 'localImage', path }))];
    };
    const steer = () => {
      if (!turnOpen || writing || core.stopped || core.ended) return;
      for (const m of toSay.splice(0)) {
        unread.add(m.id);
        const p: Promise<void> = rpc!.request('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: m.id, input: m.input }, 10000)
          .then(() => {}, e => { if (e instanceof RpcError && ![-32098, -32099].includes(e.code)) giveBack(m.id); }) // no answer at all: it stays uncertain
          .finally(() => asking.delete(p));
        asking.add(p);
      }
    };
    handle.say = (id, text, attachments) => {
      if (core.ended || core.stopped) { giveBack(id); return; }
      toSay.push({ id, input: inputOf(text, attachments) });
      steer();
    };
    core.done.then(() => { for (const m of toSay) emit({ type: 'unsaid', id: m.id }); });
    const finish = (e: TurnEnd) => {
      if (core.ended) return;
      // Images: the item's savedPath, then anything new in generated_images/<thread>, then the folder.
      try {
        const dir = threadId ? path.join(codexHome(), 'generated_images', threadId) : null;
        if (dir && fs.existsSync(dir)) {
          for (const f of fs.readdirSync(dir).filter(f => IMAGE_MIME.test(f))) {
            const p = path.join(dir, f);
            if (fs.statSync(p).mtimeMs >= started - 1000) { const got = take(p); if (got) core.emit({ type: 'image', path: got }); }
          }
        }
        for (const p of changedImages(imagesBefore, listImages(req.cwd))) { const got = take(p); if (got) core.emit({ type: 'image', path: got }); }
      } catch { /* images are a bonus; the turn's end is not */ }
      if (usage.input || usage.output) core.emit({ type: 'usage', inputTokens: usage.input, outputTokens: usage.output, contextUsed: usage.contextUsed, contextSize: usage.contextSize });
      core.end(e);
      core.kill();
    };

    const tool = (item: any, status?: 'running' | 'done' | 'failed' | 'refused') => {
      const t = itemTool(item);
      if (!t || !item?.id) return;
      const st = status ?? itemStatus(item);
      const out = st === 'running' ? undefined : itemOutput(item, outputs.get(item.id));
      core.emit({ type: 'tool', id: String(item.id), kind: t.kind, title: t.title, status: st, ...(out ? { output: out } : {}) });
    };

    const onNote = (method: string, params: any) => {
      if (!isObj(params)) return;
      if (params.threadId && threadId && params.threadId !== threadId) return; // helper agents' threads
      switch (method) {
        case 'item/agentMessage/delta':
          if (typeof params.delta === 'string' && params.delta && !delivered.has(params.itemId)) {
            streamed.add(params.itemId);
            emitText(params.itemId, params.delta);
          }
          return;
        case 'item/reasoning/summaryTextDelta':
          if (typeof params.delta === 'string') core.emit({ type: 'thinking', delta: params.delta });
          return;
        case 'item/reasoning/summaryPartAdded':
          core.emit({ type: 'thinking', delta: '\n\n' });
          return;
        case 'item/started':
          if (!isObj(params.item)) return;
          items.set(params.item.id, params.item);
          tool(params.item, 'running');
          if (params.item.type === 'agentMessage') writing = params.item.id;
          if (params.item.type === 'userMessage' && unread.delete(params.item.clientId)) core.emit({ type: 'said', id: params.item.clientId });
          return;
        case 'item/commandExecution/outputDelta': {
          let b = outputs.get(params.itemId);
          if (!b) { b = new OutputBuffer(); outputs.set(params.itemId, b); }
          if (typeof params.delta === 'string') b.add(params.delta);
          return;
        }
        case 'item/completed': {
          const item = params.item;
          if (!isObj(item)) return;
          if (item.id === writing) { writing = null; setImmediate(steer); }
          // Async notices can arrive as a complete item without any text deltas.
          if (item.type === 'agentMessage' && item.delivery === 'async') {
            if (!item.id || delivered.has(item.id)) return;
            delivered.add(item.id);
            const mode = item.moderation?.display?.mode;
            if (item.moderation?.moderated || (mode && mode !== 'show')) return;
            const text = typeof item.text === 'string' ? item.text : '';
            if (!streamed.has(item.id)) emitText(item.id, text);
            if (Array.isArray(item.questions)) {
              for (const q of item.questions) {
                if (typeof q?.title !== 'string' || !q.title || text.includes(q.title)) continue;
                const choices = Array.isArray(q.options) ? q.options.filter((o: unknown) => typeof o === 'string') : [];
                const prefix = lastTextItem === item.id ? '\n\n' : '';
                emitText(item.id, prefix + [q.title, ...choices.map((o: string) => '- ' + o)].join('\n'));
              }
            }
            return;
          }
          items.set(item.id, item);
          tool(item);
          if (item.type === 'imageGeneration' && typeof item.savedPath === 'string') {
            const got = take(item.savedPath); // copied out of ~/.codex: the engine takes images from the turn's folder
            if (got) core.emit({ type: 'image', path: got });
          }
          outputs.delete(item.id);
          return;
        }
        case 'thread/tokenUsage/updated': {
          const tu = params.tokenUsage;
          if (!isObj(tu)) return;
          if (isObj(tu.last)) { usage.input += Number(tu.last.inputTokens) || 0; usage.output += Number(tu.last.outputTokens) || 0; usage.contextUsed = Number(tu.last.totalTokens) || usage.contextUsed; }
          if (typeof tu.modelContextWindow === 'number') usage.contextSize = tu.modelContextWindow;
          return;
        }
        case 'account/rateLimits/updated': {
          const l = codexLimits(params.rateLimits);
          if (l.length) { lastLimits = l; core.emit({ type: 'limits', limits: l }); }
          return;
        }
        case 'turn/started':
          if (!turnId && params.turn?.id) turnId = params.turn.id;
          return;
        case 'error': {
          const mapped = codexErrorEnd(params.error, lastLimits);
          if (mapped) { // retrying will not help: end now
            if (rpc && threadId && turnId) rpc.request('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
            finish(mapped);
            return;
          }
          if (!params.willRetry) pendingError = params.error;
          return;
        }
        case 'turn/completed': {
          const t = params.turn;
          if (!isObj(t) || (turnId && t.id !== turnId)) return;
          turnOpen = false;
          writing = null;
          if (t.status === 'completed') {
            // The AI stopped waiting for a colleague (codex lets it answer while a call runs; a small model gives up
            // after some minutes): wait for the answer here, then hand it over in a follow-up message of this turn.
            const later = Promise.all([...asking]).then(() => colleagues?.undelivered() ?? null);
            if (!core.stopped) {
              later.then(async text => {
                if (!text || core.stopped || core.ended) { finish(core.stopped ? { status: 'stopped' } : { status: 'completed' }); return; }
                try {
                  const t2 = await rpc!.request('turn/start', { threadId, input: [{ type: 'text', text: `Your colleague's answer has arrived.\n\n${text}`, text_elements: [] }], model: lastModel, approvalPolicy: 'untrusted', sandboxPolicy: lastPolicy }, 60000);
                  turnId = t2?.turn?.id ?? turnId;
                  turnOpen = true;
                  steer();
                } catch (e) { finish({ status: 'failed', message: `ChatGPT: ${(e as Error).message}`.slice(0, 1000) }); }
              });
              return;
            }
            finish({ status: 'completed' });
          }
          else if (t.status === 'interrupted') { for (const id of [...unread]) giveBack(id); finish(core.stopped ? { status: 'stopped' } : { status: 'failed', message: 'ChatGPT ended the turn early' }); }
          else {
            const err = t.error ?? pendingError;
            finish(codexErrorEnd(err, lastLimits) ?? { status: 'failed', message: String(err?.message ?? 'ChatGPT failed').slice(0, 1000) });
          }
          return;
        }
        default: return; // everything else is informational
      }
    };

    const decide = async (id: RpcId, method: string, params: any) => {
      const r = rpc!;
      switch (method) {
        case 'item/commandExecution/requestApproval': {
          const item = items.get(params.itemId) ?? params;
          const title = commandTitle(item);
          const detail = fullDetail(params.command ?? item?.command, params); // the command codex will run, word for word
          const ok = await core.ask(String(params.itemId ?? localId('cmd')), commandKind(item), title, detail);
          r.respond(id, { decision: ok ? 'accept' : core.stopped ? 'cancel' : 'decline' });
          return;
        }
        case 'item/fileChange/requestApproval': {
          const item = items.get(params.itemId);
          const moveOf = (c: any) => [c?.kind?.move_path, c?.kind?.movePath, c?.move_path, c?.movePath].filter(x => x != null);
          const paths: unknown[] = (item?.changes ?? []).flatMap((c: any) => [c?.path, ...moveOf(c)]);
          if (!req.writable) { r.respond(id, { decision: 'decline' }); return; } // the folder is read-only this turn
          if (paths.length && paths.every(p => freePath(p, req.cwd)) && !params.grantRoot) { r.respond(id, { decision: 'accept' }); return; }
          const changes = (item?.changes ?? []).map((c: any) => `${c?.path}${moveOf(c).length ? ` -> ${moveOf(c).join(', ')}` : ''}\n${c?.diff ?? ''}`).join('\n\n');
          const ok = await core.ask(String(params.itemId ?? localId('edit')), 'edit', paths.join(', ') || 'file change', [params.grantRoot ? `Write access to ${params.grantRoot}` : null, changes].filter(Boolean).join('\n\n'));
          r.respond(id, { decision: ok ? 'accept' : core.stopped ? 'cancel' : 'decline' });
          return;
        }
        case 'execCommandApproval': case 'applyPatchApproval': { // older protocol, same rule
          const ok = await core.ask(localId('legacy'), method === 'applyPatchApproval' ? 'edit' : 'command', method === 'applyPatchApproval' ? 'file change' : String(params?.command?.join?.(' ') ?? 'command'), fullDetail(params?.command, params));
          r.respond(id, { decision: ok ? 'approved' : 'denied' });
          return;
        }
        case 'item/permissions/requestApproval': r.respond(id, { permissions: {}, scope: 'turn' }); return; // grant nothing extra
        case 'item/tool/requestUserInput': r.respond(id, { answers: {} }); return;
        case 'mcpServer/elicitation/request': {
          // Codex asks this way before it uses an MCP tool. A server's own questions to the person (a form, a link to
          // open) come by the same road but without Codex's label, or with fields to fill in: those are always declined.
          const meta = isObj(params._meta) ? params._meta as any : {};
          const fields = isObj(params.requestedSchema) && isObj((params.requestedSchema as any).properties) ? Object.keys((params.requestedSchema as any).properties) : [];
          // Our own colleague tool: asking changes nothing, so no question to the owner.
          if (meta.codex_approval_kind === 'mcp_tool_call' && params.serverName === COLLEAGUE_SERVER && [COLLEAGUE_TOOL_NAME, 'assign', 'assign_plan'].includes(meta.tool_name as string)) { r.respond(id, { action: 'accept', content: {}, _meta: null }); return; }
          if (meta.codex_approval_kind !== 'mcp_tool_call' || typeof meta.tool_name !== 'string' || (params.mode !== undefined && params.mode !== null && params.mode !== 'form') || fields.length) {
            r.respond(id, { action: 'decline', content: null, _meta: null });
            return;
          }
          // Everything the person approves: Codex's message when it says more, and all tool_params, whatever their type.
          let args = '';
          try { args = meta.tool_params === undefined ? '' : JSON.stringify(meta.tool_params, null, 2) ?? String(meta.tool_params); } catch { args = String(meta.tool_params); }
          if (typeof params.message === 'string' && params.message.trim().length > 12) args = args /* more than Codex's usual "Allow?" */ ? `${params.message.trim()}\n\n${args}` : params.message.trim();
          const ok = await core.ask(localId('mcp'), 'mcp', `${params.serverName ?? 'mcp'}: ${meta.tool_name}`, args); // all arguments, word for word
          r.respond(id, ok ? { action: 'accept', content: {}, _meta: null } : { action: core.stopped ? 'cancel' : 'decline', content: null, _meta: null });
          return;
        }
        default: r.respondError(id, -32601, `${method} is not supported here`); return;
      }
    };

    core.onStop(() => {
      if (rpc && threadId && turnId) rpc.request('turn/interrupt', { threadId, turnId }, STOP_GRACE_MS).catch(() => {});
      else { core.end({ status: 'stopped' }); core.kill(); }
      setTimeout(() => { if (!core.ended) finish({ status: 'stopped' }); else core.kill(); }, STOP_GRACE_MS).unref();
    });

    (async () => {
      let ssh: Awaited<ReturnType<typeof turnSsh>> = null;
      try { ssh = await turnSsh(deps, req); }
      catch (e) { core.end({ status: 'failed', message: `ChatGPT: the connected servers could not be set up: ${(e as Error).message}` }); return; }
      core.done.then(() => ssh?.stop());
      if (core.stopped) { ssh?.stop(); core.end({ status: 'stopped' }); return; }
      let p: ReturnType<typeof deps.launcher>;
      let turnMcp: Awaited<ReturnType<typeof openTurnMcp>>;
      let shield: ReturnType<typeof projectShield>;
      try {
        shield = projectShield(deps, req.cwd, path.join(turnDir(deps, req.turnId), 'hide'));
        turnMcp = await openTurnMcp(req.mcp, { stateDir: deps.stateDir, home: deps.home, launcher: deps.launcher, boxed: deps.boxed, turnDir: turnDir(deps, req.turnId), cwd: req.cwd, writable: req.writable, shield });
      }
      catch (e) { core.end({ status: 'failed', message: `ChatGPT: the turn could not be prepared: ${(e as Error).message}` }); return; }
      // Codex keeps a long MCP call going (tool_timeout_sec) but lets the model answer meanwhile, and after some
      // minutes it gives up waiting (measured: "still pending" at 6.5 and 8 minutes). So the tool hands back a ticket
      // every COLLEAGUE_SLICE_S seconds and the AI calls again to keep waiting.
      try { colleagues = await openColleagues(deps, req, core, COLLEAGUE_SLICE_S); turnMcp = withColleagues(turnMcp, colleagues); }
      catch (e) { turnMcp.close(); core.end({ status: 'failed', message: `ChatGPT: the turn could not be prepared: ${(e as Error).message}` }); return; }
      core.done.then(() => turnMcp.close());
      try { p = deps.launcher(argv(), withShield(withMcp(withSsh(withSkills(box(req.cwd, req.writable), skillsMount(deps, req, 'agents')), ssh), turnMcp), shield)); }
      catch (e) { core.end({ status: 'failed', message: `ChatGPT could not start: ${(e as Error).message}` }); return; }
      core.attach(p);
      rpc = connect(p, { note: onNote, req: (id, m, params) => { decide(id, m, params).catch(() => rpc?.respondError(id, -32603, 'internal error')); } });
      try {
        await rpc.request('initialize', { clientInfo: CLIENT }, 30000);
        rpc.notify('initialized');
        const sandbox = nestedSandbox() ? (req.writable ? 'workspace-write' : 'read-only') : 'danger-full-access';
        const mcp: Record<string, unknown> = {};
        for (const s of turnMcp.servers) mcp[s.name] = s.url ? { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) } : { command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) };
        // A colleague's answer can take minutes; codex's own limit per MCP tool call is 60 s unless set.
        if (mcp[COLLEAGUE_SERVER]) mcp[COLLEAGUE_SERVER] = { ...(mcp[COLLEAGUE_SERVER] as object), tool_timeout_sec: COLLEAGUE_WAIT_S, startup_timeout_sec: 30 };
        let answered: unknown = null;
        const pick = await pickModel(deps, 'chatgpt', 'ChatGPT', req.model, status);
        // Codex reads no project document by itself (project_doc_max_bytes 0: no AGENTS.md, AGENTS.override.md, here or
        // in any folder); the runner hands over the top one, as codex would choose it, read without following a link.
        const common = { model: pick.model, cwd: req.cwd, approvalPolicy: 'untrusted', sandbox, config: { project_doc_max_bytes: 0, projects: untrusted(req.cwd), ...(Object.keys(mcp).length ? { mcp_servers: mcp } : {}) } };
        if (threadId) {
          try { const r = await rpc.request('thread/resume', { threadId, ...common, excludeTurns: true }, 60000); answered = r?.model; }
          catch (e) {
            if (e instanceof RpcError && /no rollout|not found|unknown thread|no thread/i.test(e.message)) { finish({ status: 'session_lost', message: e.message }); return; }
            throw e;
          }
        } else {
          const docs = projectDocs(req.cwd, ['AGENTS.override.md']) || projectDocs(req.cwd, ['AGENTS.md']);
          const s = await rpc.request('thread/start', { ...common, developerInstructions: [standingInstructions(req), docs].filter(Boolean).join('\n\n') || null }, 60000);
          threadId = String(s?.thread?.id ?? '');
          answered = s?.model;
          if (!threadId) throw new Error('no thread id');
        }
        core.emit({ type: 'session', nativeSessionId: threadId });
        core.emit({ type: 'model', model: typeof answered === 'string' && answered ? answered : pick.exact ?? pick.model, note: pick.note });
        if (core.stopped) { finish({ status: 'stopped' }); return; }
        const input = inputOf(req.prompt, req.attachments);
        // "/name" of an enabled skill: codex's own skill input, pointing at the SKILL.md it can see.
        const call = skillCall(req.prompt, req.skillsDir);
        if (call) input.push({ type: 'skill', name: call.name, path: deps.boxed ? path.posix.join(deps.home, '.agents', 'skills', call.name, 'SKILL.md') : path.join(req.skillsDir!, call.name, 'SKILL.md') });
        const sandboxPolicy = !nestedSandbox() ? { type: 'dangerFullAccess' }
          : req.writable ? { type: 'workspaceWrite', writableRoots: [req.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
          : { type: 'readOnly', networkAccess: true };
        lastModel = pick.model; lastPolicy = sandboxPolicy;
        const t = await rpc.request('turn/start', { threadId, input, model: pick.model, ...(req.effort ? { effort: req.effort } : {}), summary: 'concise', approvalPolicy: 'untrusted', sandboxPolicy }, 60000);
        if (!turnId && t?.turn?.id) turnId = t.turn.id;
        turnOpen = !!turnId;
        steer();
        if (core.stopped && turnId) rpc.request('turn/interrupt', { threadId, turnId }, STOP_GRACE_MS).catch(() => {});
      } catch (e) {
        if (core.ended) return;
        const msg = (e as Error).message;
        if (/auth|sign.?in|log.?in|401/i.test(msg)) finish({ status: 'signed_out', message: msg });
        else if (!(e instanceof RpcError && e.code === -32099)) finish({ status: 'failed', message: `ChatGPT: ${msg}`.slice(0, 1000) });
        // -32099: the process went away; the exit handler reports it
      }
    })();

    return handle;
  }

  // Only the plan's limits: app-server's account/rateLimits/read, no model call, no thread. Never touches
  // signedIn or models; throws on trouble, so the engine keeps its numbers.
  async function limits(): Promise<LimitWindow[]> {
    const p = deps.launcher(argv(), box(scratchDir(deps), false));
    p.stderr?.resume();
    p.on('error', () => { /* the request fails */ });
    try {
      const rpc = connect(p, { note() {}, req(id) { rpc.respondError(id, -32601, 'not supported'); } });
      return await withTimeout((async () => {
        await rpc.request('initialize', { clientInfo: CLIENT }, 15000);
        rpc.notify('initialized');
        const r = await rpc.request('account/rateLimits/read', undefined, 15000);
        const l = codexLimits(r?.rateLimits);
        if (l.length) lastLimits = l;
        return l;
      })(), 30000, 'codex limits');
    } finally { try { p.stdin?.end(); p.kill('SIGTERM'); } catch { /* gone */ } }
  }

  // --device-auth: a link and a one-time code; the plain login would wait for a browser on this machine.
  async function account(): Promise<AccountAccess> {
    const o = accountBox(deps, codexHome(), { CODEX_HOME: codexHome(), NO_BROWSER: '1' });
    const bin = deps.command ?? ['codex'];
    return { login: [...bin, 'login', '--device-auth'], logout: [...bin, 'logout'], launch: (cmd, pty) => deps.launcher(pty ? ptyCommand(cmd) : cmd, o) };
  }

  return { id: 'chatgpt', status, run, limits, account };
}
