import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mcpCacheFor, pruneMcpCachesByName } from '../src/mcp-catalog.ts';

test('a removed server takes its downloads along; others keep theirs, also when a name starts alike', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiws-prune-'));
  try {
    const of = (name: string) => mcpCacheFor(dir, { name, command: 'npx', args: ['x'] });
    for (const n of ['x', 'x--y', 'gone']) mkdirSync(of(n), { recursive: true });
    pruneMcpCachesByName(dir, ['x', 'x--y']);
    assert.deepEqual(readdirSync(dirname(of('x'))).length, 2);
    pruneMcpCachesByName(dir, ['x--y']);
    assert.deepEqual(readdirSync(dirname(of('x'))), [of('x--y').split(/[\\/]/).pop()]);
    pruneMcpCachesByName(dir, []);
    assert.equal(readdirSync(dirname(of('x'))).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
