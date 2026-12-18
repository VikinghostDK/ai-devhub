// Newline-delimited JSON over a child's stdio, plus a JSON-RPC 2.0 peer on top of it.
// Bad lines, half lines and unknown messages are reported and skipped; nothing here throws on input.
import type { Readable, Writable } from 'node:stream';

export const MAX_LINE = 32 * 1024 * 1024; // a single line longer than this is dropped, not buffered forever

// Splits a byte stream into lines. A trailing half line is delivered to onEnd's `rest`, never parsed.
export function lineReader(input: Readable, onLine: (line: string) => void, onEnd?: (rest: string) => void, onDrop?: (bytes: number) => void): void {
  let buf = '';
  let dropping = false;
  let dropped = 0;
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf('\n', start);
      if (nl < 0) break;
      const piece = chunk.slice(start, nl);
      start = nl + 1;
      if (dropping) { dropping = false; onDrop?.(dropped + piece.length); dropped = 0; buf = ''; continue; }
      const line = buf + piece;
      buf = '';
      const t = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (t.trim() !== '') onLine(t);
    }
    const tail = chunk.slice(start);
    if (dropping) { dropped += tail.length; return; }
    buf += tail;
    if (buf.length > MAX_LINE) { dropping = true; dropped = buf.length; buf = ''; }
  });
  input.on('end', () => { const rest = dropping ? '' : buf; buf = ''; onEnd?.(rest); });
  input.on('error', () => { /* the process exit decides what happened */ });
}

export function parseJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

export function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class RpcError extends Error {
  code: number;
  data: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}

export type RpcId = number | string;
export interface RpcPeer {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<any>;
  notify(method: string, params?: unknown): void;
  respond(id: RpcId, result: unknown): void;
  respondError(id: RpcId, code: number, message: string): void;
  close(reason?: string): void;   // rejects everything still waiting
  readonly closed: boolean;
}

export interface RpcOptions {
  jsonrpc: boolean;                                         // add "jsonrpc":"2.0" to what we send
  onNotification(method: string, params: any): void;
  onRequest(id: RpcId, method: string, params: any): void;  // the peer asks us; answer with respond()
  onInvalid?(line: string): void;                           // not JSON, or not a JSON-RPC shape
}

export function rpcPeer(input: Readable, output: Writable, o: RpcOptions): RpcPeer {
  let next = 1;
  let closed = false;
  const pending = new Map<RpcId, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();

  const write = (m: Record<string, unknown>) => {
    if (closed || output.destroyed || !output.writable) return;
    const msg = o.jsonrpc ? { jsonrpc: '2.0', ...m } : m;
    try { output.write(JSON.stringify(msg) + '\n'); } catch { /* the pipe went away; exit handling covers it */ }
  };

  const settle = (id: RpcId, fn: (p: { resolve: (v: any) => void; reject: (e: Error) => void }) => void) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    fn(p);
  };

  lineReader(input, (line) => {
    const m = parseJson(line);
    if (!isObj(m)) { o.onInvalid?.(line); return; }
    const hasId = typeof m.id === 'number' || typeof m.id === 'string';
    if (typeof m.method === 'string') {
      if (hasId) o.onRequest(m.id, m.method, m.params);
      else o.onNotification(m.method, m.params);
      return;
    }
    if (hasId && ('result' in m || 'error' in m)) {
      if (isObj(m.error)) settle(m.id, p => p.reject(new RpcError(Number(m.error.code) || 0, String(m.error.message ?? 'error'), m.error.data)));
      else settle(m.id, p => p.resolve(m.result));
      return;
    }
    o.onInvalid?.(line);
  });

  const peer: RpcPeer = {
    get closed() { return closed; },
    request(method, params, timeoutMs) {
      if (closed) return Promise.reject(new RpcError(-32099, 'connection closed'));
      const id = next++;
      return new Promise((resolve, reject) => {
        const entry: { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout } = { resolve, reject };
        if (timeoutMs) entry.timer = setTimeout(() => settle(id, p => p.reject(new RpcError(-32098, `${method} timed out`))), timeoutMs);
        pending.set(id, entry);
        write(params === undefined ? { id, method } : { id, method, params });
      });
    },
    notify(method, params) { write(params === undefined ? { method } : { method, params }); },
    respond(id, result) { write({ id, result }); },
    respondError(id, code, message) { write({ id, error: { code, message } }); },
    close(reason = 'connection closed') {
      if (closed) return;
      closed = true;
      for (const id of [...pending.keys()]) settle(id, p => p.reject(new RpcError(-32099, reason)));
    },
  };
  return peer;
}
