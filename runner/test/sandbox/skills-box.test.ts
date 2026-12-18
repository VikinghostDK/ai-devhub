// Skills in the real box (server, signed out, no model calls): each CLI lists exactly the enabled
// skills of the library besides the project's own, and no turn can change the library.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxArgs, type SandboxOptions, type Launcher } from '../../src/sandbox.ts';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import type { Adapter, TurnRequest } from '../../src/contract.ts';
import type { AdapterDeps } from '../../src/adapters/common.ts';

const on = process.platform === 'linux' && process.env.AIWS_SANDBOX_TEST === '1';
const skip = on ? false : 'needs Linux, bubblewrap and AIWS_SANDBOX_TEST=1';
const HOME = os.homedir();
const STATE = path.join(HOME, 'state');
const LIB = path.join(HOME, 'state', 'skills-turn');          // what the runner prepares: only enabled skills
const PROJECT = path.join(HOME, 'projects', 'proj-p');
const skill = (dir: string, n: string) => { fs.mkdirSync(path.join(dir, n), { recursive: true }); fs.writeFileSync(path.join(dir, n, 'SKILL.md'), `---\nname: ${n}\ndescription: Probe ${n}.\n---\nSay ${n}.\n`); };

function setup() {
  fs.rmSync(LIB, { recursive: true, force: true });
  for (const n of ['lib-alpha', 'lib-beta']) skill(LIB, n);       // enabled; lib-gamma is in the library but switched off, so not here
  skill(path.join(PROJECT, '.claude', 'skills'), 'proj-claude');
  skill(path.join(PROJECT, '.agents', 'skills'), 'proj-agents');
}

// The box an adapter would use for a turn, captured without starting the CLI.
async function boxOf(make: (d: AdapterDeps) => Adapter, skillsDir: string | null): Promise<{ cmd: string[]; o: SandboxOptions }> {
  let got: { cmd: string[]; o: SandboxOptions } | null = null;
  const launcher: Launcher = (cmd, o) => { got = { cmd, o }; return spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  const req: TurnRequest = { turnId: 'sk1', cwd: PROJECT, writable: true, model: 'x', effort: null, nativeSessionId: null, instructions: '', prompt: 'p', attachments: [], mcp: [], bypass: false, skillsDir, servers: [] };
  const end = await make({ category: 't', home: HOME, stateDir: STATE, launcher, boxed: true }).run(req, () => {}).done;
  if (!got) throw new Error(`the turn never started: ${JSON.stringify(end)}`);
  const g = got as unknown as { cmd: string[]; o: SandboxOptions };
  return { cmd: g.cmd, o: { ...g.o, binds: g.o.binds.filter(b => !String(b.dest).startsWith('/run/aiws/gate') && b.dest !== '/run/aiws/mcp-config.json') } }; // the gate's socket and the MCP file ended with the captured turn
}

function inBox(o: SandboxOptions, cmd: string[], input: string, ms = 30000): string {
  return spawnSync('bwrap', sandboxArgs(cmd, o), { input, encoding: 'utf8', timeout: ms }).stdout;
}
const names = (text: string, re: RegExp) => [...new Set(text.match(re) ?? [])].sort();

test('claude lists the enabled library skills and not the project\'s own; the library is read-only', { skip }, async () => {
  setup();
  const { cmd, o } = await boxOf(d => createClaudeAdapter(d), LIB);
  assert.ok(!cmd.includes('--add-dir'));
  const sources = cmd.slice(cmd.indexOf('--setting-sources'), cmd.indexOf('--setting-sources') + 2);
  assert.deepEqual(sources, ['--setting-sources', 'user']);
  const out = await new Promise<string>(resolve => {
    const p = spawn('bwrap', sandboxArgs(['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...sources], o), { stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '', err = '';
    p.stdout.on('data', d => { text += d; if (text.includes('control_response')) { p.kill(); resolve(text); } });
    p.stderr.on('data', d => { err += d; });
    p.on('exit', () => resolve(text + err));
    p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'r', request: { subtype: 'initialize' } }) + '\n');
    setTimeout(() => { p.kill(); resolve(text + err); }, 30000);
  });
  // A project's own .claude/skills is hidden for Claude (its skills can pre-approve tools and carry hooks).
  assert.deepEqual(names(out, /"name":"(?:lib|proj)-[a-z]+"/g), ['"name":"lib-alpha"', '"name":"lib-beta"'], out.slice(0, 600));
  const w = inBox(o, ['sh', '-c', 'touch ~/.claude/skills/lib-alpha/x 2>&1; { echo hacked >> ~/.claude/skills/lib-alpha/SKILL.md; } 2>&1; ls ~/.claude/skills 2>&1'], '');
  assert.match(w, /Read-only file system[\s\S]*Read-only file system/);
  assert.ok(!fs.readdirSync(path.join(HOME, '.claude', 'skills')).some(n => n.startsWith('lib-')), 'the library is not copied into the real ~/.claude/skills');
  assert.ok(!fs.readFileSync(path.join(LIB, 'lib-alpha', 'SKILL.md'), 'utf8').includes('hacked'));
});

test('codex lists the enabled library skills as user skills, the project\'s as repo skills; read-only', { skip: skip || (spawnSync('codex', ['--version']).status !== 0 && 'no codex') }, async () => {
  setup();
  const { o } = await boxOf(d => createCodexAdapter(d), LIB);
  const script = `const p=require('child_process').spawn('codex',['app-server'],{stdio:['pipe','pipe','ignore']});let b='';p.stdout.on('data',d=>{b+=d;for(const l of b.split('\\n')){try{const m=JSON.parse(l);if(m.id===1){p.stdin.write(JSON.stringify({method:'initialized'})+'\\n');p.stdin.write(JSON.stringify({id:2,method:'skills/list',params:{cwds:[process.cwd()]}})+'\\n')}if(m.id===2){console.log(JSON.stringify(m.result.data[0].skills.map(s=>s.scope+':'+s.name)));p.kill();process.exit(0)}}catch{}}});p.stdin.write(JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name:'t',title:'t',version:'0'}}})+'\\n');setTimeout(()=>process.exit(1),20000)`;
  const out = inBox(o, ['node', '-e', script], '');
  const list: string[] = JSON.parse(out.trim().split('\n').pop()!);
  assert.deepEqual(list.filter(s => /^user:/.test(s)).sort(), ['user:lib-alpha', 'user:lib-beta']);
  assert.ok(list.includes('repo:proj-agents'));
  const w = inBox(o, ['sh', '-c', 'touch ~/.agents/skills/lib-beta/x 2>&1; rm -rf ~/.agents/skills/lib-beta 2>&1 | head -1'], '');
  assert.match(w, /Read-only file system/);
  assert.ok(fs.existsSync(path.join(LIB, 'lib-beta', 'SKILL.md')));
});

test('without a library the box is exactly as before', { skip }, async () => {
  setup();
  for (const make of [(d: AdapterDeps) => createClaudeAdapter(d), (d: AdapterDeps) => createCodexAdapter(d)]) {
    const { cmd, o } = await boxOf(make, null);
    const args = sandboxArgs(cmd, o).join(' ');
    const a = sandboxArgs(cmd, o);
    const lib = a.some((x, k) => x === '--ro-bind' && /\/\.(claude|agents)\/skills$/.test(a[k + 2]) && a[k + 1] !== a[k + 2]);
    assert.ok(!lib && !a.includes('--add-dir'), args); // no library mount; the CLI's own skills folder is only its own
  }
});
