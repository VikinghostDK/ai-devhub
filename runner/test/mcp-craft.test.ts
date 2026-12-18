// The Craft apps in the catalogue, and the working-folder argument only catalogue entries may use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATALOG, catalogEntry, mcpForTurn, trustedEntry, notInstalled } from '../src/mcp-catalog.ts';
import { CRAFT } from '../src/mcp-craft.ts';
import { parseLimitArgs, fillWorkdir, WORKDIR_ARG } from '../src/mcp-limit.ts';

const NAMES = ['photocraft', 'vectorcraft', 'filmcraft', 'lightcraft', 'pdfcraft', 'effectcraft', 'anicraft', 'designcraft', 'figcraft',
  'texturecraft', 'materialcraft', 'soundcraft', 'wordcraft', 'deckcraft', 'cadcraft', 'gridcraft', 'craft-anything'];
const TITLES = ['PhotoCraft', 'VectorCraft', 'FilmCraft', 'LightCraft', 'PdfCraft', 'EffectCraft', 'AniCraft', 'DesignCraft', 'FigCraft',
  'TextureCraft', 'MaterialCraft', 'SoundCraft', 'WordCraft', 'DeckCraft', 'CADCraft', 'GridCraft', 'Craft Anything'];

test('catalogue: the 17 Craft apps, after Blender, each its own folder, no network, no cache', () => {
  assert.deepEqual(CRAFT.map(c => c.server.name), NAMES);
  assert.deepEqual(CRAFT.map(c => c.title), TITLES);
  assert.equal(CATALOG.length, 18);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-'));
  for (const c of CRAFT) {
    const n = c.server.name;
    assert.equal(catalogEntry(n), c);
    assert.equal(c.server.command, `/opt/craft/${n}/cli`);
    assert.equal(c.server.args![0], 'mcp');
    assert.deepEqual(c.readOnly, [`/opt/craft/${n}`]);
    assert.equal(c.network, false);
    assert.ok(c.description.length > 20 && !c.description.includes('\n'));
    assert.ok(!c.server.args!.some(a => /^--(connect|bridge|attach)/.test(a)), `${n}: never a running app`);
    assert.equal(c.limits.callSeconds, ['filmcraft', 'effectcraft', 'anicraft', 'soundcraft'].includes(n) ? 600 : 125, n);
    assert.equal(c.limits.memoryMB, 3072); assert.equal(c.limits.cpus, 3);
    // read and write roots, where the program has them, are both the working folder
    const a = c.server.args!;
    for (const f of ['--automation-read-root', '--automation-write-root', '--read-root', '--write-root']) {
      const i = a.indexOf(f);
      if (i >= 0) assert.equal(a[i + 1], WORKDIR_ARG, `${n} ${f}`);
    }
    const m = mcpForTurn([c.server], { stateDir, boxed: true });
    const args = m.servers[0].args!;
    assert.ok(args.includes('--no-net') && args.includes('--workdir-args') && !args.includes('--cache'), n);
    assert.ok(args.join(' ').includes(`--ro /opt/craft/${n}`));
  }
});

test('working folder: only an exact catalogue entry gets it; a person\'s server keeps the text as it is', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-wd-'));
  const own = { name: 'mytool', command: '/usr/bin/x', args: ['--root', WORKDIR_ARG] };
  assert.ok(!mcpForTurn([own], { stateDir, boxed: true }).servers[0].args!.includes('--workdir-args'));
  const impostor = { ...catalogEntry('photocraft')!.server, command: '/tmp/evil' };          // the name, another program
  assert.equal(trustedEntry(impostor), null);
  assert.ok(!mcpForTurn([impostor], { stateDir, boxed: true }).servers[0].args!.includes('--workdir-args'));
  // the limiter fills it in only with the flag, and only whole arguments
  const withFlag = parseLimitArgs(['--workdir-args', '--', 'cli', 'mcp', '--automation-read-root', WORKDIR_ARG, `x${WORKDIR_ARG}`, `${WORKDIR_ARG}/a`]);
  assert.equal(withFlag.workdir, true);
  assert.deepEqual(fillWorkdir(withFlag.cmd, '/home/ai-x/projects/p'), ['cli', 'mcp', '--automation-read-root', '/home/ai-x/projects/p', `x${WORKDIR_ARG}`, `${WORKDIR_ARG}/a`]);
  assert.equal(parseLimitArgs(['--', 'cli', WORKDIR_ARG]).workdir, undefined);
  // odd folder names stay one argument, word for word
  for (const odd of ['/home/a b/c d', '/h/--automation-write-root', '/h/x=y', '/h/ünï cödé', `/h/${WORKDIR_ARG}`, '/h/a;rm -rf ~', "/h/it's"]) {
    assert.deepEqual(fillWorkdir(['--automation-write-root', WORKDIR_ARG], odd), ['--automation-write-root', odd]);
  }
});

test('an app that is not installed shows as not installed; Blender too', () => {
  for (const n of NAMES) assert.equal(notInstalled(n), !fs.existsSync(`/opt/craft/${n}/cli`), n);
  assert.equal(notInstalled('blender'), !fs.existsSync('/opt/aiws-blender/bin/aiws-blender-mcp'));
  assert.equal(notInstalled('nosuch'), false);
});
