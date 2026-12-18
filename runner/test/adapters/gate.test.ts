import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { openGate, type GateAsk } from '../../src/gate.ts';
import { unsafeCwd, createAdapters } from '../../src/adapters/index.ts';

const sockPath = () => process.platform === 'win32' ? `\\\\.\\pipe\\aiws-test-${randomBytes(6).toString('hex')}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')), 'g.sock');

function client(p: string) {
  const c = net.createConnection(p);
  c.setEncoding('utf8');
  const lines: any[] = [];
  let buf = '';
  c.on('data', (d: string) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const wait = (n: number) => new Promise<any[]>(r => { const t = setInterval(() => { if (lines.length >= n) { clearInterval(t); r(lines); } }, 10); });
  return { c, lines, wait, send: (m: unknown) => c.write(JSON.stringify(m) + '\n') };
}

test('the gate asks the runner and returns its answer', async () => {
  const asks: GateAsk[] = [];
  const g = await openGate(sockPath(), async a => { asks.push(a); return a.toolName === 'Bash' ? { allow: true } : { allow: false, message: 'no' }; });
  const k = client(g.socketPath);
  k.send({ id: 1, tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' });
  k.send({ id: 2, tool_name: 'Write', input: { file_path: '/x' } });
  const got = await k.wait(2);
  assert.deepEqual(got.sort((a, b) => a.id - b.id), [{ id: 1, behavior: 'allow' }, { id: 2, behavior: 'deny', message: 'no' }]);
  assert.deepEqual(asks[0], { toolName: 'Bash', input: { command: 'ls' }, toolUseId: 'toolu_1' });
  k.c.destroy(); g.close();
});

test('the gate can be asked but never answered: an "answer" sent in is not an approval', async () => {
  let asked = 0;
  const g = await openGate(sockPath(), async () => { asked++; return { allow: false }; });
  const k = client(g.socketPath);
  k.send({ id: 1, behavior: 'allow' });                  // pretending to be the runner's answer
  k.send({ id: 2, result: { behavior: 'allow' } });
  k.c.write('not json\n');
  k.send({ id: 3, tool_name: 'Bash', input: 'not an object' });
  const got = await k.wait(3);
  assert.equal(asked, 1, 'only the well-formed question reached the runner');
  assert.deepEqual(got.find(m => m.id === 1), { id: 1, behavior: 'deny', message: 'Malformed approval request.' });
  assert.deepEqual(got.find(m => m.id === 3), { id: 3, behavior: 'deny', message: 'The user declined this action.' });
  k.c.destroy(); g.close();
});

test('a failing runner side denies instead of hanging', async () => {
  const g = await openGate(sockPath(), async () => { throw new Error('boom'); });
  const k = client(g.socketPath);
  k.send({ id: 1, tool_name: 'Bash', input: {} });
  assert.deepEqual((await k.wait(1))[0], { id: 1, behavior: 'deny', message: 'The approval could not be asked.' });
  k.c.destroy(); g.close();
});

test('a turn folder may not overlap the runner\'s own folders', () => {
  const home = path.resolve('/home/ai-x');
  const cfg = { category: 'x', home, dataDir: path.join(home, 'data'), stateDir: path.join(home, 'state'), runDir: '/run/aiws/x' };
  assert.match(unsafeCwd(path.join(home, 'data'), cfg)!, /overlaps/);
  assert.match(unsafeCwd(path.join(home, 'data', 'sub'), cfg)!, /overlaps/);
  assert.match(unsafeCwd(home, cfg)!, /overlaps|contains/);
  assert.match(unsafeCwd(path.parse(home).root, cfg)!, /overlaps/);
  assert.match(unsafeCwd(path.join(home, '.codex', 'x'), cfg)!, /~\/\.codex/);
  assert.match(unsafeCwd('relative/dir', cfg)!, /absolute/);
});

test('createAdapters refuses a turn in an unsafe folder without starting anything', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-idx-'));
  const cfg = { category: 'x', home: root, dataDir: path.join(root, 'data'), stateDir: path.join(root, 'state'), runDir: path.join(root, 'run') };
  const prev = process.env.AIWS_SANDBOX; process.env.AIWS_SANDBOX = 'off';
  try {
    const list = createAdapters(cfg);
    assert.deepEqual(list.map(a => a.id), ['claude', 'chatgpt', 'gemini']);
    const h = list[0].run({ turnId: 't', cwd: cfg.dataDir, writable: true, model: 'm', effort: null, nativeSessionId: null, instructions: '', prompt: 'x', attachments: [], mcp: [] }, () => assert.fail('no events'));
    const end = await h.done;
    assert.equal(end.status, 'failed');
    assert.match((end as any).message, /Refused to start/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); if (prev === undefined) delete process.env.AIWS_SANDBOX; else process.env.AIWS_SANDBOX = prev; }
});

test('the nightly program update is shown when it failed, waits or was rolled back', async () => {
  const { programNote } = await import('../../src/adapters/index.ts');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-cli-')), 'cli-status.json');
  fs.writeFileSync(f, JSON.stringify({ claude: { result: 'failed', current: '2.1.351', candidate: '2.1.352', message: 'the new version did not pass its check, the old one stays: flags: claude --help lacks --effort' }, codex: { result: 'switched', current: '0.179.0' } }));
  assert.equal(programNote('claude', f), 'Program claude 2.1.351: the new version did not pass its check, the old one stays: flags: claude --help lacks --effort');
  assert.equal(programNote('chatgpt', f), null);
  assert.equal(programNote('gemini', f), null);
  assert.equal(programNote('claude', path.join(path.dirname(f), 'missing.json')), null);
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
});
