// Runs adapters against fake CLIs. No network, no vendor programs, no sandbox.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, TurnEvent, TurnHandle, TurnRequest } from '../../src/contract.ts';
import { directLauncher } from '../../src/sandbox.ts';
import type { AdapterDeps } from '../../src/adapters/common.ts';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, '../../..');
export const probe = (name: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name.replace(/\.ndjson$/, '-probe.ndjson'));
export const fixture = (name: string) => path.join(here, 'fixtures', name);
// The smallest real PNG and JPEG headers: images are recognised by their bytes.
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
export const JPEG = Buffer.from('ffd8ffe000104a46494600010100', 'hex');

export interface Env { root: string; home: string; stateDir: string; cwd: string; log: string; deps(fake: string, scenario: string): AdapterDeps; scenario(steps: unknown[] | string, replace?: [string, string][]): string; clientLog(): any[] }

const roots: string[] = [];
process.on('exit', () => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

export function env(): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-ad-'));
  roots.push(root);
  const home = path.join(root, 'home'); const stateDir = path.join(root, 'state'); const cwd = path.join(root, 'conv');
  for (const d of [home, stateDir, cwd]) fs.mkdirSync(d, { recursive: true });
  const log = path.join(root, 'client.ndjson');
  let n = 0;
  return {
    root, home, stateDir, cwd, log,
    deps(fake, scenario) {
      return { category: 'test', home, stateDir, launcher: directLauncher, boxed: false, command: [process.execPath, path.join(here, fake), scenario, log] };
    },
    // Writes a scenario file. A string is a path to a recording; `replace` rewrites text in it (paths).
    scenario(steps, replace = []) {
      let text = typeof steps === 'string' ? fs.readFileSync(steps, 'utf8') : steps.map(s => JSON.stringify(s)).join('\n') + '\n';
      for (const [a, b] of replace) text = text.split(JSON.stringify(a).slice(1, -1)).join(JSON.stringify(b).slice(1, -1));
      const f = path.join(root, `scenario-${++n}.ndjson`);
      fs.writeFileSync(f, text);
      return f;
    },
    clientLog() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    },
  };
}

export function request(cwd: string, over: Partial<TurnRequest> = {}): TurnRequest {
  return { turnId: 't1', cwd, writable: true, model: 'm', effort: null, nativeSessionId: null, instructions: 'You are in a shared room.', prompt: 'hello', attachments: [], mcp: [], bypass: false, servers: [], ...over };
}

export interface Run { events: TurnEvent[]; handle: TurnHandle; text(): string; thinking(): string; tools(id?: string): Extract<TurnEvent, { type: 'tool' }>[]; approvals(): Extract<TurnEvent, { type: 'approval' }>[] }

// Starts a turn. `onEvent` may answer approvals or stop the turn.
export function start(adapter: Adapter, req: TurnRequest, onEvent?: (e: TurnEvent, h: TurnHandle) => void): Run {
  const events: TurnEvent[] = [];
  let h!: TurnHandle;
  const queued: TurnEvent[] = [];
  h = adapter.run(req, e => { events.push(e); if (h) onEvent?.(e, h); else queued.push(e); });
  for (const e of queued) onEvent?.(e, h);
  return {
    events, handle: h,
    text: () => events.filter(e => e.type === 'text').map(e => (e as any).delta).join(''),
    thinking: () => events.filter(e => e.type === 'thinking').map(e => (e as any).delta).join(''),
    tools: (id?: string) => events.filter(e => e.type === 'tool' && (!id || (e as any).id === id)) as any,
    approvals: () => events.filter(e => e.type === 'approval') as any,
  };
}

export function timeout<T>(p: Promise<T>, ms = 15000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('test timed out')), ms).unref())]);
}
