// Bypass removes the questions, not the walls: every adapter must hand the launcher exactly the
// same command and box with bypass on as with it off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Adapter } from '../../src/contract.ts';
import { sandboxArgs, type SandboxOptions, type Launcher } from '../../src/sandbox.ts';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { createAgyAdapter } from '../../src/adapters/agy.ts';
import type { AdapterDeps } from '../../src/adapters/common.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-bypass-'));
const home = path.join(root, 'home'), stateDir = path.join(root, 'state'), cwd = path.join(root, 'projects', 'p1');
for (const d of [home, stateDir, cwd]) fs.mkdirSync(d, { recursive: true });
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

async function captured(make: (d: AdapterDeps) => Adapter, bypass: boolean, writable: boolean) {
  const seen: { cmd: string[]; o: SandboxOptions }[] = [];
  const launcher: Launcher = (cmd, o) => { seen.push({ cmd, o: structuredClone(o) }); return spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] }); };
  const a = make({ category: 't', home, stateDir, launcher, boxed: true });
  const h = a.run({ turnId: 'same-turn', cwd, writable, model: 'm', effort: 'high', nativeSessionId: 's1', instructions: 'i', prompt: 'p', attachments: [], mcp: [{ name: 'x', command: 'x' }], bypass, servers: [] }, () => {});
  await h.done;
  return seen.map(s => {
    const text = JSON.stringify(s).replace(/aiws-gate-[0-9a-f]+/g, 'PIPE').replace(/aiws-mcp-[0-9a-z-]+/g, 'MCPPIPE');
    let args: string[] | null = null;
    try { args = sandboxArgs(s.cmd, s.o); } catch { /* Windows paths: bwrap is Linux-only, compare the options */ }
    return { text, args };
  });
}

const makers: [string, (d: AdapterDeps) => Adapter][] = [
  ['claude', d => createClaudeAdapter(d)],
  ['codex', d => createCodexAdapter(d)],
  ['agy', d => createAgyAdapter({ ...d, keyring: null })],
];

for (const [name, make] of makers) {
  for (const writable of [true, false]) {
    test(`${name}: the same box and command with and without bypass (${writable ? 'writable' : 'read-only'})`, async () => {
      const on = await captured(make, true, writable);
      const off = await captured(make, false, writable);
      assert.equal(on.length, 1);
      assert.deepEqual(on, off);
      assert.ok(!/ssh-agent|SSH_AUTH_SOCK|\.ssh\//.test(on[0].text), 'a turn without servers gets no ssh pieces');
      if (process.platform === 'linux') assert.ok(on[0].args && on[0].args.includes('--unshare-all'));
    });
  }
}
