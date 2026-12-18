import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ProviderId, Snapshot } from '../src/contract.ts';
import { startRunner } from '../src/main.ts';
import type { Runner, RunnerConfig } from '../src/main.ts';
import { createFakeAdapters } from './fake-adapter.ts';
import type { FakeAdapter } from './fake-adapter.ts';

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'aiws-test-'));
}

export function removeHome(home: string): void {
  try { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); } catch (err) { console.error(`could not remove ${home}: ${(err as Error).message}`); }
}

export async function waitFor<T>(fn: () => T | Promise<T>, what = 'condition', timeout = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface Res { status: number; body: any; headers: Record<string, string | string[] | undefined> }

export function call(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const target = base.startsWith('http') ? { host: '127.0.0.1', port: Number(new URL(base).port) } : { socketPath: base };
    // JSON goes as application/json, as the site sends it; raw bytes carry whatever the test sets.
    const json = body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {};
    const req = request({ ...target, method, path, headers: { ...(raw ? { 'content-length': String(raw.length) } : {}), ...json, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const type = String(res.headers['content-type'] ?? '');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: type.startsWith('application/json') ? JSON.parse(buf.toString('utf8')) : buf });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

export interface Ev { id: number; event: string; data: any }

export interface Stream {
  events: Ev[];
  res: IncomingMessage | null;
  closed: boolean;
  comments: string[];
  waitFor(pred: (e: Ev, all: Ev[]) => boolean, what?: string, timeout?: number): Promise<Ev>;
  close(): void;
}

export function openStream(base: string, convId: string, after: number, opts: { lastEventId?: number; paused?: boolean } = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const s: Stream = {
      events: [], res: null, closed: false, comments: [],
      async waitFor(pred, what = 'event', timeout = 5000) {
        return waitFor(() => s.events.find((e) => pred(e, s.events)), what, timeout);
      },
      close() { req.destroy(); },
    };
    const target = base.startsWith('http') ? { host: '127.0.0.1', port: Number(new URL(base).port) } : { socketPath: base };
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    if (opts.lastEventId !== undefined) headers['last-event-id'] = String(opts.lastEventId);
    const req = request({ ...target, method: 'GET', path: `/conversations/${convId}/events?after=${after}` , headers }, (res) => {
      s.res = res;
      if (res.statusCode !== 200) { resolve(s); return; }
      if (opts.paused) { res.pause(); resolve(s); res.on('close', () => { s.closed = true; }); return; }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev: Partial<Ev> = {};
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) s.comments.push(line);
            else if (line.startsWith('id: ')) ev.id = Number(line.slice(4));
            else if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
          }
          if (ev.event) s.events.push(ev as Ev);
        }
      });
      res.on('close', () => { s.closed = true; });
      res.on('error', () => { s.closed = true; });
      resolve(s);
    });
    req.on('error', (e) => { s.closed = true; if (!s.res) reject(e); });
    req.end();
  });
}

// What a browser would show: a snapshot, then stream events applied to it.
export function apply(snap: Pick<Snapshot, 'messages'>, events: Ev[]): Map<string, Message> {
  const msgs = new Map<string, Message>(snap.messages.map((m) => [m.id, structuredClone(m)]));
  for (const e of events) {
    if (e.event === 'message') msgs.set(e.data.id, structuredClone(e.data));
    else if (e.event === 'text' || e.event === 'thinking') {
      const m = msgs.get(e.data.messageId);
      if (!m) throw new Error(`delta for unknown message ${e.data.messageId}`);
      if (e.event === 'text') m.text += e.data.delta; else m.thinking += e.data.delta;
    } else if (e.event === 'tool') {
      const m = msgs.get(e.data.messageId)!;
      const i = m.tools.findIndex((t) => t.id === e.data.tool.id);
      if (i >= 0) m.tools[i] = e.data.tool; else m.tools.push(e.data.tool);
    } else if (e.event === 'file') {
      const m = msgs.get(e.data.messageId)!;
      if (!m.files.some((f) => f.id === e.data.file.id)) m.files.push(e.data.file);
    }
  }
  return msgs;
}

export interface TestRunner {
  runner: Runner;
  home: string;
  base: string;
  fakes: FakeAdapter[];
  fake(id: ProviderId): FakeAdapter;
  api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Res>;
  conversation(body?: unknown): Promise<any>;
  post(convId: string, text: string, extra?: Record<string, unknown>): Promise<Res>;
  idle(convId: string): Promise<Snapshot>;
  close(): Promise<void>;
}

export async function makeRunner(cfg: Partial<RunnerConfig> = {}, home = tempHome()): Promise<TestRunner> {
  const fakes = (cfg.adapters as FakeAdapter[] | undefined) ?? createFakeAdapters({ stateDir: join(home, 'state') });
  const runner = await startRunner({ category: 'test', home, port: 0, keepaliveMs: 15_000, firstRefreshDelayMs: 0, ...cfg, adapters: fakes });
  const base = runner.address;
  const t: TestRunner = {
    runner, home, base, fakes,
    fake: (id) => fakes.find((f) => f.id === id)!,
    api: (method, path, body, headers) => call(base, method, path, body, headers),
    async conversation(body = {}) {
      const r = await call(base, 'POST', '/conversations', body);
      if (r.status !== 200) throw new Error(`create failed: ${JSON.stringify(r.body)}`);
      return r.body;
    },
    post: (convId, text, extra = {}) => call(base, 'POST', `/conversations/${convId}/messages`, { text, ...extra }),
    async idle(convId) {
      return waitFor(async () => {
        const r = await call(base, 'GET', `/conversations/${convId}`);
        return r.body.conversation.busy ? null : (r.body as Snapshot);
      }, 'conversation to be idle', 8000);
    },
    async close() {
      await runner.stop();
    },
  };
  return t;
}
