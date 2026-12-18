// the adapters read image attachments only through readImageAttachment().
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { TINY_PNG } from '../src/fake-adapter.ts';
import { readImageAttachment } from '../src/files.ts';
import { removeHome } from './helpers.ts';

const LINUX = process.platform === 'linux';
const dirs: string[] = [];
after(() => { for (const d of dirs) removeHome(d); });
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'aiws-test-'));
  dirs.push(home);
  const cwd = join(home, 'projects', 'site');
  mkdirSync(join(cwd, 'sub'), { recursive: true });
  mkdirSync(join(home, 'data'));
  writeFileSync(join(home, 'data', 'aiws.db'), 'SQLite format 3\0 secret rows');
  writeFileSync(join(home, 'data', 'real.png'), TINY_PNG);
  return { home, cwd };
}

test('a real image inside the folder is read; anything else gives null', () => {
  const { home, cwd } = setup();
  writeFileSync(join(cwd, 'cat.png'), TINY_PNG);
  writeFileSync(join(cwd, 'sub', 'dog.png'), TINY_PNG);
  writeFileSync(join(cwd, 'page.png'), '<html><script>x</script>');
  writeFileSync(join(cwd, 'empty.png'), '');
  const ok = readImageAttachment(cwd, join(cwd, 'cat.png'));
  assert.deepEqual([ok?.mime, ok?.bytes.equals(TINY_PNG)], ['image/png', true]);
  assert.equal(readImageAttachment(cwd, join(cwd, 'sub', 'dog.png'))?.mime, 'image/png');
  for (const p of [join(cwd, 'page.png'), join(cwd, 'empty.png'), join(cwd, 'missing.png'), join(cwd, '..', '..', 'data', 'real.png'),
    join(home, 'data', 'real.png'), join(home, 'data', 'aiws.db'), cwd, join(cwd, 'sub')]) {
    assert.equal(readImageAttachment(cwd, p), null, p);
  }
  assert.equal(readImageAttachment(cwd, join(cwd, 'cat.png'), 10), null, 'larger than allowed');
});

test('links: the file or a folder on the way swapped for a link is refused', { skip: !LINUX && 'file links need Linux here' }, () => {
  const { home, cwd } = setup();
  symlinkSync(join(home, 'data', 'real.png'), join(cwd, 'swapped.png'));
  symlinkSync(join(home, 'data', 'aiws.db'), join(cwd, 'db.png'));
  symlinkSync(join(home, 'data'), join(cwd, 'datadir'));
  writeFileSync(join(cwd, 'inside.png'), TINY_PNG);
  symlinkSync('inside.png', join(cwd, 'alias.png'));
  for (const p of ['swapped.png', 'db.png', 'datadir/real.png', 'alias.png']) assert.equal(readImageAttachment(cwd, join(cwd, p)), null, p);
  // The attachment replaced after it was sent: renamed away and a link put in its place.
  writeFileSync(join(cwd, 'sent.png'), TINY_PNG);
  renameSync(join(cwd, 'sent.png'), join(cwd, 'moved.png'));
  symlinkSync(join(home, 'data', 'real.png'), join(cwd, 'sent.png'));
  assert.equal(readImageAttachment(cwd, join(cwd, 'sent.png')), null);
  // A FIFO named like an image does not hang the runner.
  assert.equal(spawnSync('mkfifo', [join(cwd, 'pipe.png')]).status, 0);
  assert.equal(readImageAttachment(cwd, join(cwd, 'pipe.png')), null);
});
