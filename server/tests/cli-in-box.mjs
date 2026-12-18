// Run as ai-<tab id>: each CLI answers --version from inside the box a turn gets
// (the runner's own bwrapLauncher, its default mounts, self-update off). Prints one line per CLI.
import fs from 'node:fs';
import path from 'node:path';
import { bwrapLauncher } from '/opt/aiws/runner/src/sandbox.ts';

const home = process.env.HOME;
fs.mkdirSync(path.join(home, 'state'), { recursive: true, mode: 0o700 });
const cwd = fs.mkdtempSync(path.join(home, 'state', 'cli-'));
let failed = 0;
for (const cli of ['claude', 'codex', 'agy']) {
  const p = bwrapLauncher([cli, '--version'], { cwd, writable: false, home, binds: [],
    env: { DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
  p.stdin.end();
  let out = '', err = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => p.on('exit', r));
  const v = (out.match(/\d+\.\d+\.\d+/) || [])[0];
  if (code === 0 && v) console.log(`${cli} ${v}`); else { failed++; console.log(`${cli} FAILED (${code}): ${(err || out).trim().split('\n')[0]}`); }
}
fs.rmSync(cwd, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
