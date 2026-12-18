// Signing the AIs in from the page: every state, and the hard rules (nothing typed is stored, logged or sent on).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeRunner, waitFor, type TestRunner } from './helpers.ts';
import { cleanTerminal, parseSignIn } from '../src/signin.ts';

const CODE = 'SECRET-CODE-7731-QX';

// Stand-in sign-in programs, as the three real ones behave (measured on the server, signed out):
//   paste: a link, then a question; the right code signs in, a wrong one asks again (Claude, Gemini)
//   device: a link and a one-time code, then it waits until the vendor says yes (ChatGPT)
//   fail: a link, then it gives up with an error
const FAKE = `
const mode = process.argv[2], ok = process.argv[3], link = process.argv[4] || 'https://claude.ai/oauth/authorize?state=ONE-TIME-STATE';
const out = (s) => process.stdout.write(s);
if (mode === 'logout') { out('Signed out.\\n'); process.exit(0); }
if (mode === 'slow-logout') { setTimeout(() => process.exit(0), 1500); }
else {
out('\\x1b[1mOpening browser to sign in…\\x1b[0m\\r\\nIf the browser didn\\'t open, visit:\\r\\n\\x1b]8;;x\\x07' + link + '\\x1b]8;;\\x07\\r\\n');
if (mode === 'device') { out('2. Enter this one-time code (expires in 15 minutes)\\n   ABCD-12345\\n'); setTimeout(() => process.exit(0), Number(process.argv[3] || 600)); }
else if (mode === 'fail') { setTimeout(() => { out('Error: something after the link ' + 'NOT-TO-BE-KEPT\\n'); process.exit(3); }, 100); }
else if (mode === 'hang') { setInterval(() => {}, 1000); }
else {
  out('Paste code here if prompted > ');
  require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    if (l.trim() === ok) { out('\\nLogin successful.\\n'); process.exit(0); }
    out('\\nThat code did not work.\\nPaste code here if prompted > ');
  });
}
}`;

async function setup(maxMs?: number): Promise<{ t: TestRunner; fake: string; started: { pid: number }[]; logs: string[]; restore: () => void }> {
  const t = await makeRunner();
  const fake = path.join(t.home, 'fake-login.cjs');
  fs.writeFileSync(fake, FAKE);
  const started: { pid: number }[] = [];
  const modes: Record<string, string[]> = { claude: ['paste', CODE], chatgpt: ['device', '600', 'https://auth.openai.com/codex/device'], gemini: ['paste', CODE, 'https://accounts.google.com/o/oauth2/auth?state=ONE-TIME-STATE'] };
  for (const f of t.fakes) {
    (f as any).account = async () => ({
      login: modes[f.id], logout: ['logout'],
      launch: (cmd: string[]) => { const c = spawn(process.execPath, [fake, ...cmd], { stdio: ['pipe', 'pipe', 'pipe'] }); started.push({ pid: c.pid! }); return c; },
    });
  }
  if (maxMs) (t.runner as any).engine.signins.h.maxMs = maxMs;
  // Every line anything prints while the test runs.
  const logs: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, out: process.stdout.write, err: process.stderr.write };
  const grab = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  console.log = grab; console.error = grab; console.warn = grab; console.info = grab;
  process.stdout.write = ((s: any, ...r: any[]) => { logs.push(String(s)); return (orig.out as any).call(process.stdout, s, ...r); }) as any;
  process.stderr.write = ((s: any, ...r: any[]) => { logs.push(String(s)); return (orig.err as any).call(process.stderr, s, ...r); }) as any;
  const restore = () => { Object.assign(console, { log: orig.log, error: orig.error, warn: orig.warn, info: orig.info }); process.stdout.write = orig.out; process.stderr.write = orig.err; };
  return { t, fake, started, logs, restore };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = (t: TestRunner, id: string, state: string) => waitFor(async () => { const r = await t.api('GET', `/signin/${id}`); return r.body.state === state ? r.body : null; }, `sign-in ${state}`);

test('terminal codes are cleaned; the link, a device code and the question are found', () => {
  assert.equal(cleanTerminal('\x1b[1mbold\x1b[0m\r\n\x1b]8;;u\x07link\x1b]8;;\x07'), 'bold\nlink');
  assert.deepEqual(parseSignIn('Open:\r\n  https://auth.openai.com/codex/device\r\n2. Enter this code\r\n   WXYZ-12345\r\n', 'chatgpt'), { url: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-12345', prompt: null, foreign: false });
  assert.deepEqual(parseSignIn('visit:\nhttps://claude.ai/o\nPaste code here if prompted > ', 'claude'), { url: 'https://claude.ai/o', userCode: null, prompt: 'Paste code here if prompted >', foreign: false });
  assert.deepEqual(parseSignIn('Paste the authorization code (or full callback URL) and press Enter:', 'gemini'), { url: null, userCode: null, prompt: null, foreign: false }, 'no question before a link');
});

test('a code pasted back: starting, the link and the question, working, done; status read again; nothing typed kept anywhere', async () => {
  const { t, started, logs, restore } = await setup();
  try {
    const s = await t.api('POST', '/signin/claude');
    assert.equal(s.status, 201);
    assert.equal(s.body.provider, 'claude');
    const open = await until(t, s.body.id, 'needs_code');
    assert.equal(open.url, 'https://claude.ai/oauth/authorize?state=ONE-TIME-STATE');
    assert.equal(open.prompt, 'Paste code here if prompted >');
    // a wrong code: asked again
    const w = await t.api('POST', `/signin/${s.body.id}/input`, { text: 'WRONG-ONE' });
    assert.equal(w.body.state, 'working'); assert.equal(w.body.prompt, null);
    await until(t, s.body.id, 'needs_code');
    // the right one
    const before = t.fake('claude').statusCalls ?? 0;
    await t.api('POST', `/signin/${s.body.id}/input`, { text: CODE });
    const done = await until(t, s.body.id, 'done');
    assert.deepEqual([done.url, done.userCode, done.prompt, done.detail], [null, null, null, null], 'the link is gone once it ended');
    await waitFor(() => !alive(started[0].pid), 'the program to be gone');
    if (typeof t.fake('claude').statusCalls === 'number') await waitFor(() => t.fake('claude').statusCalls > before, 'status read again');
  } finally { restore(); await t.close(); }
  const home = t.home;
  // the logs and every file of the runner's (its database included): no typed code, no link
  for (const l of logs) { assert.ok(!l.includes(CODE) && !l.includes('WRONG-ONE') && !l.includes('ONE-TIME-STATE'), l.slice(0, 200)); }
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = walk(home).filter(f => !f.endsWith('fake-login.cjs'));
  assert.ok(files.some(f => /\.(db|sqlite)(-wal)?$/.test(f) || /store/.test(f)), 'the database was searched: ' + files.slice(0, 5).join(', '));
  for (const f of files) {
    const b = fs.readFileSync(f);
    for (const needle of [CODE, 'WRONG-ONE', 'ONE-TIME-STATE']) assert.equal(b.indexOf(needle), -1, `${needle} in ${f}`);
  }
});

test('a device code: the link and the code, then done without input', async () => {
  const { t, restore } = await setup();
  try {
    const s = await t.api('POST', '/signin/chatgpt');
    // The CLI writes the URL and the code separately. The first poll can see just the URL.
    const open = await waitFor(async () => {
      const { body } = await t.api('GET', `/signin/${s.body.id}`);
      return body.state === 'open_link' && body.userCode ? body : null;
    }, 'device code');
    assert.equal(open.userCode, 'ABCD-12345');
    assert.equal(open.prompt, null);
    await until(t, s.body.id, 'done');
  } finally { restore(); await t.close(); }
});

test('one at a time per AI; 409 while a turn of that AI runs; another AI may sign in meanwhile', async () => {
  const { t, restore } = await setup();
  try {
    const a = await t.api('POST', '/signin/claude');
    assert.equal((await t.api('POST', '/signin/claude')).status, 409);
    assert.equal((await t.api('POST', '/signin/gemini')).status, 201);
    await t.api('DELETE', `/signin/${a.body.id}`);
    (t.runner as any).engine.signins.h.busy = (p: string) => p === 'claude';
    const busy = await t.api('POST', '/signin/claude');
    assert.equal(busy.status, 409); assert.match(busy.body.error.message, /answering in a conversation/);
    assert.equal((await t.api('POST', '/signout/claude')).status, 409, 'nor a sign-out');
    assert.equal((await t.api('POST', '/signin/nobody')).status, 404);
  } finally { restore(); await t.close(); }
});

test('cancel, a program that fails, the 15-minute end: failed with our own sentence, the process gone', async () => {
  const { t, started, restore } = await setup(1500);
  try {
    const a = await t.api('POST', '/signin/claude');
    await until(t, a.body.id, 'needs_code');
    assert.equal((await t.api('DELETE', `/signin/${a.body.id}`)).status, 204);
    const c = (await t.api('GET', `/signin/${a.body.id}`)).body;
    assert.deepEqual([c.state, c.detail, c.url], ['failed', 'The sign-in was cancelled.', null]);
    await waitFor(() => !alive(started[0].pid), 'cancelled program gone');
    assert.equal((await t.api('POST', `/signin/${a.body.id}/input`, { text: CODE })).status, 409, 'no input after the end');

    (t.fake('gemini') as any).account = async () => ({ login: ['fail', '', 'https://accounts.google.com/o/oauth2/auth?x=1'], logout: [], launch: (cmd: string[]) => { const ch = spawn(process.execPath, [path.join(t.home, 'fake-login.cjs'), ...cmd]); started.push({ pid: ch.pid! }); return ch; } });
    const f = await t.api('POST', '/signin/gemini');
    const failed = await until(t, f.body.id, 'failed');
    assert.equal(failed.detail, 'The sign-in did not finish (the program ended with code 3).');
    assert.ok(!JSON.stringify(failed).includes('NOT-TO-BE-KEPT'));

    (t.fake('chatgpt') as any).account = async () => ({ login: ['hang', '', 'https://auth.openai.com/codex/device'], logout: [], launch: (cmd: string[]) => { const ch = spawn(process.execPath, [path.join(t.home, 'fake-login.cjs'), ...cmd]); started.push({ pid: ch.pid! }); return ch; } });
    const h = await t.api('POST', '/signin/chatgpt');
    const ended = await waitFor(async () => { const r = (await t.api('GET', `/signin/${h.body.id}`)).body; return r.state === 'failed' ? r : null; }, 'the time limit', 5000);
    assert.equal(ended.detail, 'The sign-in ended after 15 minutes without finishing.');
    await waitFor(() => !alive(started.at(-1)!.pid), 'timed-out program gone');
  } finally { restore(); await t.close(); }
});

test('input is checked: one line of text, nothing else', async () => {
  const { t, restore } = await setup();
  try {
    const a = await t.api('POST', '/signin/claude');
    await until(t, a.body.id, 'needs_code');
    for (const b of [{}, { text: '' }, { text: 7 }, { text: 'a\nb' }, { text: 'x'.repeat(5000) }]) assert.equal((await t.api('POST', `/signin/${a.body.id}/input`, b)).status, 400, JSON.stringify(b).slice(0, 40));
    assert.equal((await t.api('GET', '/signin/no-such-id')).status, 404);
  } finally { restore(); await t.close(); }
});

test('sign-out runs the program\'s own command and answers with the AI\'s status', async () => {
  const { t, restore } = await setup();
  try {
    const r = await t.api('POST', '/signout/gemini');
    assert.equal(r.status, 200);
    assert.equal(r.body.id, 'gemini');
  } finally { restore(); await t.close(); }
});

test('only the vendor\'s own sign-in hosts, matched on the parsed host; an address counts only once it is complete', () => {
  assert.equal(parseSignIn('visit: https://claude.ai/oauth/authorize?state=AB', 'claude').url, null, 'not complete yet');
  assert.equal(parseSignIn('visit: https://claude.ai/oauth/authorize?state=ABCD\n', 'claude').url, 'https://claude.ai/oauth/authorize?state=ABCD');
  for (const [u, p] of [['https://accounts.google.com/x', 'claude'], ['https://claude.ai.evil.example/x', 'claude'], ['https://evil.example/claude.ai', 'claude'],
    ['https://claude.ai@evil.example/x', 'claude'], ['https://auth.openai.com.evil.example/', 'chatgpt'], ['https://evil-accounts.google.com.example/', 'gemini']] as const) {
    const got = parseSignIn('go to ' + u + '\n', p);
    assert.deepEqual([got.url, got.foreign], [null, true], u);
  }
  assert.equal(parseSignIn('https://ACCOUNTS.google.com/o/oauth2/auth?x=1\n', 'gemini').url, 'https://ACCOUNTS.google.com/o/oauth2/auth?x=1');
});

test('a foreign address is ignored: the vendor\'s link after it is shown; only foreign ones end the sign-in after the wait; a split address is taken whole', async () => {
  const { t, started, restore } = await setup();
  try {
    (t.runner as any).engine.signins.h.linkWaitMs = 1200;
    const fake = path.join(t.home, 'split.cjs');
    fs.writeFileSync(fake, "const o = (s) => process.stdout.write(s);\n" +
      "if (process.argv[2] === 'foreign') { o('help: https://evil.example/login\\n'); setInterval(() => {}, 1000); }\n" +
      "else if (process.argv[2] === 'both') { o('see https://evil.example/help first\\nthen https://claude.ai/oauth/authorize?state=REAL\\nPaste code here if prompted > '); setInterval(() => {}, 1000); }\n" +
      "else { o('visit:\\nhttps://claude.ai/oauth/auth'); setTimeout(() => o('orize?state=WHOLE\\nPaste code here if prompted > '), 300); setInterval(() => {}, 1000); }\n");
    const acc = (mode: string) => async () => ({ login: [mode], logout: [], launch: (cmd: string[]) => { const c = spawn(process.execPath, [fake, ...cmd], { stdio: ['pipe', 'pipe', 'pipe'] }); started.push({ pid: c.pid! }); return c; } });
    (t.fake('claude') as any).account = acc('split');
    const a = await t.api('POST', '/signin/claude');
    assert.equal((await until(t, a.body.id, 'needs_code')).url, 'https://claude.ai/oauth/authorize?state=WHOLE');
    await t.api('DELETE', '/signin/' + a.body.id);
    (t.fake('claude') as any).account = acc('both');
    const b = await t.api('POST', '/signin/claude');
    const open = await until(t, b.body.id, 'needs_code');
    assert.equal(open.url, 'https://claude.ai/oauth/authorize?state=REAL', 'the foreign one before it is never shown');
    await new Promise(r => setTimeout(r, 1500));
    assert.equal((await t.api('GET', '/signin/' + b.body.id)).body.state, 'needs_code', 'a recognised link: the wait does not end it');
    await t.api('DELETE', '/signin/' + b.body.id);
    (t.fake('claude') as any).account = acc('foreign');
    const c = await t.api('POST', '/signin/claude');
    await new Promise(r => setTimeout(r, 400));
    const early = (await t.api('GET', '/signin/' + c.body.id)).body;
    assert.deepEqual([early.state, early.url], ['starting', null], 'ignored, not shown');
    const failed = await until(t, c.body.id, 'failed');
    assert.equal(failed.detail, 'This version of the program printed no sign-in address AI DevHub recognises. Signing in with ai-login <tab> claude in a terminal on the server still works.');
    assert.equal(failed.url, null);
    await waitFor(() => !alive(started.at(-1)!.pid), 'the program is gone');
  } finally { restore(); await t.close(); }
});

test('a cancel or a shutdown while the sign-in is still being prepared: nothing is ever started', async () => {
  const { t, restore } = await setup();
  try {
    for (const how of ['cancel', 'close'] as const) {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      let launched = 0;
      (t.fake('gemini') as any).account = async () => { await gate; return { login: ['paste'], logout: [], launch: () => { launched++; return spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']); } }; };
      const si = (t.runner as any).engine.signins;
      const pending = si.start('gemini');
      await new Promise(r => setTimeout(r, 50));
      const id = [...si.byId.values()].find((x: any) => x.view.provider === 'gemini' && !x.ended).view.id;
      if (how === 'cancel') si.stop(id); else si.close();
      release();
      const v = await pending;
      assert.equal(v.state, 'failed', how);
      assert.equal(launched, 0, how + ': the program was never started');
    }
  } finally { restore(); await t.close(); }
});

test('signing in or out and answering are kept apart both ways, queued turns included', async () => {
  const { t, restore } = await setup();
  try {
    const s = await t.api('POST', '/signin/claude');
    await until(t, s.body.id, 'needs_code');
    const c1 = await t.conversation({ participants: [{ provider: 'claude', model: 'auto', effort: null }] });
    const r1 = await t.post(c1.id, 'hello');
    assert.equal(r1.status, 409); assert.equal(r1.body.error.code, 'signing_in');
    const c2 = await t.conversation({ participants: [{ provider: 'gemini', model: 'auto', effort: null }] });
    assert.equal((await t.post(c2.id, 'hello')).status, 202);
    await t.idle(c2.id);
    await t.api('DELETE', '/signin/' + s.body.id);
    (t.fake('claude') as any).account = async () => ({ login: [], logout: ['slow-logout'], launch: (cmd: string[]) => spawn(process.execPath, [path.join(t.home, 'fake-login.cjs'), ...cmd]) });
    const out = t.api('POST', '/signout/claude');
    await new Promise(r => setTimeout(r, 300));
    assert.equal((await t.post(c1.id, 'hello')).status, 409, 'refused while signing out');
    assert.equal((await t.api('POST', '/signin/claude')).status, 409, 'no sign-in during a sign-out');
    assert.equal((await out).status, 200);
    const c3 = await t.conversation({ participants: [{ provider: 'gemini', model: 'auto', effort: null }, { provider: 'claude', model: 'auto', effort: null }] });
    assert.equal((await t.post(c3.id, 'Q {{wait:800}}')).status, 202);
    assert.equal((await t.api('POST', '/signin/claude')).status, 409, 'claude is still to answer in a running conversation');
    await t.idle(c3.id);
    (t.fake('claude') as any).account = async () => ({ login: ['paste'], logout: [], launch: (cmd: string[]) => spawn(process.execPath, [path.join(t.home, 'fake-login.cjs'), ...cmd]) });
    const free = await t.api('POST', '/signin/claude');
    assert.equal(free.status, 201, 'free again afterwards');
    await t.api('DELETE', '/signin/' + free.body.id);
  } finally { restore(); await t.close(); }
});
