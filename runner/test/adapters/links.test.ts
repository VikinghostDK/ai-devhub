import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkRewriter } from '../../src/adapters/output.ts';

const cwd = '/home/ai-x/work/c1', state = ['/home/ai-x/.codex'];
const whole = (t: string) => { const w = linkRewriter(cwd, state); return w.push(t) + w.flush(); };
const pieces = (t: string, n: number) => { const w = linkRewriter(cwd, state); let o = ''; for (let i = 0; i < t.length; i += n) o += w.push(t.slice(i, i + n)); return o + w.flush(); };

test('links to files in the folder become plain names, as file:// or as a path, whole or in pieces', () => {
  for (const [from, to] of [
    ['Saved [stool.blend](/home/ai-x/work/c1/stool.blend) and [a](file:///home/ai-x/work/c1/sub/a.txt).', 'Saved stool.blend and sub/a.txt.'],
    ['[code](/home/ai-x/work/c1/src/a.ts:12)', 'src/a.ts:12'],
    ['an image [picture](/home/ai-x/.codex/generated_images/t/x.png) here', 'an image picture here'],
  ]) { assert.equal(whole(from), to); for (const n of [1, 3, 7]) assert.equal(pieces(from, n), to); }
});

test('everything else stays as it is', () => {
  for (const t of ['[docs](https://example.com/a)', '[other](/home/ai-y/work/c1/x)', '[near](/home/ai-x/work/c10/x)', '[up](/home/ai-x/work/c1/../c2/x)', '[about](/about)', 'run /home/ai-x/work/c1/run.sh now', '[x] done'])
    { assert.equal(whole(t), t); assert.equal(pieces(t, 2), t); }
});
