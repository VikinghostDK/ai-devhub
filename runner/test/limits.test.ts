// The plans' limits: their age, retries when empty, background reads when stale, never wiped.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { firstRefreshDelay } from '../src/main.ts';
import { createFakeAdapters } from './fake-adapter.ts';
import type { FakeAdapter } from './fake-adapter.ts';
import { makeRunner, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
after(() => { for (const h of homes) removeHome(h); });

async function runner(setup: (f: FakeAdapter[]) => void = () => {}, cfg: Record<string, unknown> = {}) {
  const home = tempHome();
  homes.push(home);
  const fakes = createFakeAdapters({ stateDir: home });
  setup(fakes);
  const t = await makeRunner({ adapters: fakes, limitsRetryMs: [80, 160, 300], limitsStaleMs: 400, ...cfg } as any, home);
  const claude = () => t.fake('claude');
  const state = async () => (await t.api('GET', '/state')).body.providers.find((p: any) => p.id === 'claude');
  return { t, claude, state };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('limitsAt: when the numbers were read; null while there are none', async () => {
  const { t, state } = await runner((f) => { f[0].limitsMode = 'empty'; });
  try {
    const s = await state();
    assert.deepEqual([s.limits, s.limitsAt], [[], null]);
    const other = (await t.api('GET', '/state')).body.providers.find((p: any) => p.id === 'gemini');
    assert.ok(other.limits.length && typeof other.limitsAt === 'number');
  } finally { await t.close(); }
});

test('empty: asked again after the first delay, the next, and so on, until there are numbers', async () => {
  const { t, claude, state } = await runner((f) => { f[0].limitsMode = 'empty'; });
  try {
    await state();
    await waitFor(() => claude().limitsCalls >= 2, 'two retries');
    assert.deepEqual((await state()).limits, [], 'still empty');
    claude().limitsMode = 'normal';
    claude().limitsValue = [{ label: 'Session', usedPercent: 52, resetsAt: 1800000000 }];
    await waitFor(async () => (await state()).limits.length > 0, 'filled by a retry', 3000);
    const s = await state();
    assert.equal(s.limits[0].usedPercent, 52);
    assert.equal(typeof s.limitsAt, 'number');
    const calls = claude().limitsCalls;
    await sleep(700);
    assert.ok(claude().limitsCalls <= calls + 1, 'no more retries once it has numbers');
  } finally { await t.close(); }
});

test('a failed or empty ask never wipes numbers or flips signedIn; nor does a refresh that returns none', async () => {
  const { t, claude, state } = await runner();
  try {
    const before = await state();
    assert.equal(before.limits[0].usedPercent, 10);
    claude().limitsMode = 'fail';
    await t.runner.engine.askLimits('claude', true);
    claude().limitsMode = 'empty';
    await t.runner.engine.askLimits('claude', true);
    // Without limits(), the engine falls back to status(), and takes only the limits from it.
    delete (claude() as any).limits;
    claude().signedIn = false;
    await t.runner.engine.askLimits('claude', true);
    let s = await state();
    assert.deepEqual([s.limits, s.limitsAt, s.signedIn], [before.limits, before.limitsAt, true]);
    claude().signedIn = true;
    claude().limitsMode = 'empty';
    s = (await t.api('POST', '/state/refresh')).body.providers.find((p: any) => p.id === 'claude');
    assert.deepEqual([s.limits, s.limitsAt], [before.limits, before.limitsAt], 'a refresh without numbers keeps the old ones');
    claude().limitsMode = 'normal';
    claude().limitsValue = [{ label: '5h', usedPercent: 77, resetsAt: null }];
    const calls = claude().statusCalls;
    await t.runner.engine.askLimits('claude', true);
    s = await state();
    assert.equal(s.limits[0].usedPercent, 77, 'the fallback through status() works');
    assert.ok(claude().statusCalls > calls);
  } finally { await t.close(); }
});

test('stale: GET /state answers at once and starts one background ask, not two', async () => {
  const { t, claude, state } = await runner();
  try {
    await state();
    await sleep(450); // older than limitsStaleMs
    claude().limitsDelayMs = 300;
    claude().limitsValue = [{ label: 'Session', usedPercent: 52, resetsAt: null }];
    const calls = claude().limitsCalls;
    const t0 = Date.now();
    const [a, b] = await Promise.all([state(), state()]);
    assert.ok(Date.now() - t0 < 250, 'not held up by the ask');
    assert.equal(a.limits[0].usedPercent, 10, 'answered as it was');
    assert.equal(b.limits[0].usedPercent, 10);
    await t.runner.engine.askLimits('claude', true); // a retry while the background ask is still out
    await waitFor(async () => (await state()).limits[0].usedPercent === 52, 'the new numbers');
    assert.equal(claude().limitsCalls, calls + 1, 'one ask');
    await state();
    await sleep(100);
    assert.equal(claude().limitsCalls, calls + 1, 'fresh again: no ask');
  } finally { await t.close(); }
});

test('nothing is asked during that AI\'s turn; after a turn without numbers, one ask', async () => {
  const { t, claude, state } = await runner();
  try {
    await state();
    await sleep(450);
    const c = await t.conversation();
    await t.post(c.id, '{{hang}}');
    await waitFor(() => claude().running === 1, 'the turn');
    const calls = claude().limitsCalls;
    await state();
    await sleep(100);
    assert.equal(claude().limitsCalls, calls, 'not during its turn');
    assert.ok(t.fake('gemini').limitsCalls > 0, 'the others are read');
    await t.api('POST', `/conversations/${c.id}/stop`);
    await t.idle(c.id);
    await waitFor(() => claude().limitsCalls === calls + 1, 'one ask after the turn');
  } finally { await t.close(); }
});

test('a turn\'s limits event moves limitsAt and needs no ask afterwards', async () => {
  const { t, claude, state } = await runner();
  try {
    const before = await state();
    await sleep(30);
    const c = await t.conversation();
    const calls = claude().limitsCalls;
    await t.post(c.id, '{{limits}}');
    await t.idle(c.id);
    const s = await state();
    assert.equal(s.limits[0].usedPercent, 42);
    assert.ok(s.limitsAt > before.limitsAt);
    await sleep(100);
    assert.equal(claude().limitsCalls, calls, 'the turn brought its own numbers');
  } finally { await t.close(); }
});

test('runners starting together: the first refresh is spread out by the tab\'s number in the registry', () => {
  const home = tempHome();
  homes.push(home);
  const reg = join(home, 'tabs.json');
  const tabs = [['alpha', 1], ['beta', 2], ['gamma', 3], ['delta', 4], ['far', 14]].map(([id, n], order) => ({ id, title: id, icon: 'user', n, order, created: 1 }));
  writeFileSync(reg, JSON.stringify({ version: 1, tabs }));
  assert.deepEqual(['alpha', 'beta', 'gamma', 'delta'].map((c) => firstRefreshDelay(c, reg)), [0, 4000, 8000, 12000]);
  assert.equal(firstRefreshDelay('far', reg), 4000, 'n 14 wraps round the 12 slots');
  // Not in the registry, no registry, or a broken one: a stable slot from the name, never a crash.
  const slots = Array.from({ length: 12 }, (_, i) => i * 4000);
  const other = firstRefreshDelay('other', reg);
  assert.ok(slots.includes(other));
  assert.equal(firstRefreshDelay('other', join(home, 'missing.json')), other);
  writeFileSync(reg, '{not json');
  assert.equal(firstRefreshDelay('alpha', reg), firstRefreshDelay('alpha', join(home, 'missing.json')));
  assert.ok(slots.includes(firstRefreshDelay('alpha', reg)));
});
