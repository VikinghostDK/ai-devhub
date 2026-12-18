// Signing the AIs in from the page: the vendor program's own sign-in, run by this runner in a terminal of its own
// (the adapter's account box: a turn's box and network, the program's own folder writable), relayed as SignIn.
//
// The hard rules, all kept here:
//   - what the owner types goes to the program and nowhere else: never stored, logged or put in an event;
//   - what the program prints is only parsed, in memory, for the link, a device code and its question; nothing of
//     it is ever logged, and nothing printed after the link reaches a SignIn except the cleaned question;
//   - the link and the code live in memory only while the sign-in runs, and are dropped when it ends;
//   - we never read, copy or touch the vendors' login files: the program writes its own;
//   - one sign-in at a time per AI, none while a turn of that AI runs, ended after 15 minutes;
//   - the process and its terminal are gone afterwards (the box dies with its first process).
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { Adapter, ProviderId, ProviderStatus, SignIn } from './contract.ts';
import type { AccountAccess } from './adapters/common.ts';
import { ApiError } from './files.ts';

export const SIGNIN_MAX_MS = 15 * 60 * 1000;
export const LINK_WAIT_MS = 60 * 1000;     // a sign-in address on the vendor's list must appear by then
const KEEP_ENDED_MS = 10 * 60 * 1000;      // an ended sign-in can still be read (its state), without link or code
const BUFFER_MAX = 64 * 1024;              // the parse buffer; older output is dropped
const INPUT_MAX = 4096;
const PROVIDERS: ProviderId[] = ['claude', 'chatgpt', 'gemini'];

type WithAccount = Adapter & { account?(): Promise<AccountAccess> };

// Terminal codes out: CSI, OSC, single-character escapes, carriage returns, other control characters.
export function cleanTerminal(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export interface Parsed { url: string | null; userCode: string | null; prompt: string | null; foreign: boolean }

// The hosts each program's sign-in really sends the owner to (measured on the server, 18 Dec 2026). An address
// counts only when it is complete (ended by a space or a line end) and its parsed host is exactly one of these;
// any other address is ignored: never shown, never kept. With none of these within LINK_WAIT_MS, the sign-in ends.
export const LOGIN_HOSTS: Record<ProviderId, string[]> = {
  claude: ['claude.ai'],
  chatgpt: ['auth.openai.com'],
  gemini: ['accounts.google.com'],
};

// What a sign-in program has printed so far: its link, a device code shown with it, and an open question (the
// last line, unanswered, that asks for something).
export function parseSignIn(text: string, provider: ProviderId, linkShown = false): Parsed {
  const t = cleanTerminal(text);
  let url: string | null = null;
  let foreign = false;
  for (const m of t.matchAll(/https:\/\/[^\s"'<>`]+(?=[\s"'<>`])/g)) {
    let host = '';
    try { host = new URL(m[0]).hostname.toLowerCase(); } catch { foreign = true; continue; }
    if (LOGIN_HOSTS[provider].includes(host)) { url ??= m[0]; } else foreign = true;
  }
  let userCode: string | null = null;
  if (url) {
    const after = t.slice(t.indexOf(url) + url.length);
    userCode = after.match(/(?:^|\n)\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*(?:\n|$)/)?.[1] ?? null;
  }
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines.at(-1) ?? '';
  const asks = /(paste|enter|type|code|choose|select|press enter|\?\s*$|[:>]\s*$)/i.test(last) && /[:>?]\s*$/.test(last);
  const prompt = (url || linkShown) && asks && !/https:\/\//.test(last) ? last.slice(0, 300) : null;
  return { url, userCode, prompt, foreign };
}

interface Session {
  view: SignIn;
  child: ChildProcess | null;
  buf: string;
  timer: ReturnType<typeof setTimeout> | null;
  ended: boolean;
}

export interface SignInHooks {
  adapters: Map<ProviderId, Adapter>;
  busy(p: ProviderId): boolean;                        // a turn of that AI is running or waiting
  after(p: ProviderId): Promise<ProviderStatus | null>; // read status and limits again
  now?(): number;
  maxMs?: number;
  linkWaitMs?: number;
}

export class SignIns {
  private byId = new Map<string, Session>();
  private signingOut = new Set<ProviderId>();
  private h: SignInHooks;
  constructor(h: SignInHooks) { this.h = h; }

  private now() { return this.h.now ? this.h.now() : Date.now(); }
  private active(p: ProviderId): Session | null {
    for (const s of this.byId.values()) if (s.view.provider === p && !s.ended) return s;
    return null;
  }
  // A sign-in or sign-out of this AI is under way: the engine starts no turn of it meanwhile.
  busy(p: ProviderId): boolean { return !!this.active(p) || this.signingOut.has(p); }

  private adapter(p: string): WithAccount {
    if (!PROVIDERS.includes(p as ProviderId)) throw new ApiError(404, 'not_found', 'No such AI.');
    const a = this.h.adapters.get(p as ProviderId) as WithAccount | undefined;
    if (!a || typeof a.account !== 'function') throw new ApiError(404, 'not_found', 'This AI cannot be signed in from here.');
    return a;
  }

  async start(provider: string): Promise<SignIn> {
    const a = this.adapter(provider);
    const p = provider as ProviderId;
    if (this.h.busy(p)) throw new ApiError(409, 'busy', 'This AI is answering in a conversation. Sign in when it has finished.');
    if (this.busy(p)) throw new ApiError(409, 'busy', 'A sign-in or sign-out of this AI is already running.');
    const s: Session = { view: { id: randomUUID(), provider: p, state: 'starting', url: null, userCode: null, prompt: null, detail: null, startedAt: this.now() }, child: null, buf: '', timer: null, ended: false };
    this.byId.set(s.view.id, s);
    let acc: AccountAccess;
    try {
      acc = await a.account!();
      // Cancelled or shut down while we waited: nothing is started.
      if (s.ended) return { ...s.view };
      s.child = acc.launch(acc.login, true);
    } catch {
      this.end(s, 'failed', 'The sign-in program could not be started.');
      return { ...s.view };
    }
    const c = s.child!;
    c.stdout?.setEncoding('utf8');
    c.stderr?.setEncoding('utf8');
    const take = (d: string) => {
      if (s.ended) return;
      s.buf = (s.buf + d).slice(-BUFFER_MAX);
      const got = parseSignIn(s.buf, p, !!s.view.url);
      if (got.url && !s.view.url) s.view.url = got.url;
      if (got.userCode && !s.view.userCode) s.view.userCode = got.userCode;
      s.view.prompt = got.prompt;
      if (s.view.url) s.view.state = got.prompt ? 'needs_code' : s.view.state === 'working' ? 'working' : 'open_link';
    };
    c.stdout?.on('data', take);
    c.stderr?.on('data', take);
    c.stdin?.on('error', () => {});
    c.on('error', () => this.end(s, 'failed', 'The sign-in program could not be started.'));
    c.on('exit', (code) => {
      if (s.ended) return;
      if (code === 0) {
        this.end(s, 'done', null);
        this.h.after(p).catch(() => null);
      } else this.end(s, 'failed', `The sign-in did not finish (the program ended with code ${code ?? 'none'}).`);
    });
    s.timer = setTimeout(() => this.end(s, 'failed', 'The sign-in ended after 15 minutes without finishing.'), this.h.maxMs ?? SIGNIN_MAX_MS);
    s.timer.unref?.();
    const linkTimer = setTimeout(() => {
      if (!s.ended && !s.view.url) this.end(s, 'failed', `This version of the program printed no sign-in address AI DevHub recognises. Signing in with ai-login <tab> ${p} in a terminal on the server still works.`);
    }, this.h.linkWaitMs ?? LINK_WAIT_MS);
    linkTimer.unref?.();
    return { ...s.view };
  }

  get(id: string): SignIn {
    const s = this.byId.get(id);
    if (!s) throw new ApiError(404, 'not_found', 'No such sign-in.');
    return { ...s.view };
  }

  // The owner's answer goes to the program and nowhere else. The parse buffer is emptied, so nothing printed
  // around it (an echo, a reprint) is kept.
  input(id: string, body: unknown): SignIn {
    const s = this.byId.get(id);
    if (!s) throw new ApiError(404, 'not_found', 'No such sign-in.');
    if (s.ended || !s.child?.stdin) throw new ApiError(409, 'ended', 'This sign-in has ended.');
    const text = (body as any)?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > INPUT_MAX || /[\r\n\x00]/.test(text.trim())) throw new ApiError(400, 'bad_request', 'Send the code or answer as {text}, one line.');
    s.buf = '';
    s.view.prompt = null;
    s.view.state = 'working';
    try { s.child.stdin.write(text.trim() + '\r'); } catch { /* the exit says how it ended */ }
    return { ...s.view };
  }

  stop(id: string): void {
    const s = this.byId.get(id);
    if (!s) throw new ApiError(404, 'not_found', 'No such sign-in.');
    this.end(s, 'failed', 'The sign-in was cancelled.');
  }

  async signOut(provider: string): Promise<ProviderStatus | null> {
    const a = this.adapter(provider);
    const p = provider as ProviderId;
    if (this.h.busy(p)) throw new ApiError(409, 'busy', 'This AI is answering in a conversation. Sign out when it has finished.');
    if (this.busy(p)) throw new ApiError(409, 'busy', 'A sign-in or sign-out of this AI is running.');
    this.signingOut.add(p);
    try {
      const acc = await a.account!();
      const c = acc.launch(acc.logout, false);
      c.stdout?.resume(); c.stderr?.resume();      // read and dropped: never logged
      c.stdin?.end();
      await new Promise<void>(r => { const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } r(); }, 30_000); c.on('exit', () => { clearTimeout(t); r(); }); c.on('error', () => { clearTimeout(t); r(); }); });
    } finally { this.signingOut.delete(p); }
    return this.h.after(p);
  }

  // Stops every running sign-in (the runner is closing).
  close(): void { for (const s of this.byId.values()) this.end(s, 'failed', 'The runner stopped.'); }

  private end(s: Session, state: 'done' | 'failed', detail: string | null): void {
    if (s.ended) return;
    s.ended = true;
    if (s.timer) clearTimeout(s.timer);
    s.buf = '';
    s.view = { ...s.view, state, detail, url: null, userCode: null, prompt: null };
    const c = s.child;
    s.child = null;
    if (c && c.exitCode === null && c.signalCode === null) {
      try { c.stdin?.destroy(); } catch { /* gone */ }
      try { c.kill('SIGKILL'); } catch { /* gone */ }
    }
    const t = setTimeout(() => this.byId.delete(s.view.id), KEEP_ENDED_MS);
    t.unref?.();
  }
}
