// image attachments are read only through one checked descriptor inside the turn's folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeAdapter } from '../../src/adapters/claude.ts';
import { openImageChecked } from '../../src/adapters/output.ts';
import { env, request, start, timeout, PNG } from './harness.ts';

const canLink = (() => { try { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'l-')); fs.symlinkSync(d, path.join(d, 'x')); fs.rmSync(d, { recursive: true }); return true; } catch { return false; } })();

test('the checked opener: inside and raster only, never through a link', { skip: !canLink && 'no symlinks here' }, () => {
  const e = env();
  const outside = path.join(e.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
  fs.writeFileSync(path.join(e.cwd, 'ok.png'), PNG);
  fs.writeFileSync(path.join(e.cwd, 'text.png'), 'just text, named like an image');
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(e.cwd, 'link.png'));
  fs.symlinkSync(outside, path.join(e.cwd, 'dirlink'), 'junction');
  assert.ok(openImageChecked(path.join(e.cwd, 'ok.png'), e.cwd)?.bytes.equals(PNG));
  assert.equal(openImageChecked(path.join(e.cwd, 'ok.png'), e.cwd)?.mime, 'image/png');
  assert.equal(openImageChecked(path.join(e.cwd, 'text.png'), e.cwd), null, 'not an image by its bytes');
  assert.equal(openImageChecked(path.join(e.cwd, 'link.png'), e.cwd), null, 'a link as the last part');
  assert.equal(openImageChecked(path.join(e.cwd, 'dirlink', 'secret.png'), e.cwd), null, 'a link in a parent folder');
  assert.equal(openImageChecked(path.join(outside, 'secret.png'), e.cwd), null, 'outside the folder');
});

test('Claude gets only the checked image; a swapped-in link is named, not read', { skip: !canLink && 'no symlinks here' }, async () => {
  const e = env();
  const outside = path.join(e.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'other-project.png'), PNG);
  fs.writeFileSync(path.join(e.cwd, 'good.png'), PNG);
  fs.symlinkSync(path.join(outside, 'other-project.png'), path.join(e.cwd, 'swapped.png'));
  const s = e.scenario([{ dir: '>', type: 'user' }, { dir: '<', m: { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } }]);
  await timeout(start(createClaudeAdapter(e.deps('fake-claude.ts', s)), request(e.cwd, { attachments: [path.join(e.cwd, 'good.png'), path.join(e.cwd, 'swapped.png')] })).handle.done);
  const content = e.clientLog().find(m => m.type === 'user').message.content;
  assert.equal(content.filter((c: any) => c.type === 'image').length, 1);
  assert.equal(content[1].source.data, PNG.toString('base64'));
  assert.match(content[0].text, /Attached files: .*swapped\.png/);
});
