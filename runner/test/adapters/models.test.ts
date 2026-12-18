import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelBook, chooseModel, NEW_FOR_MS } from '../../src/adapters/models.ts';
import { createCodexAdapter } from '../../src/adapters/codex.ts';
import { createAgyAdapter } from '../../src/adapters/agy.ts';
import type { ModelInfo } from '../../src/contract.ts';
import { env, probe, request, start, timeout } from './harness.ts';

const m = (id: string, resolves: string | null = null): ModelInfo => ({ id, label: id.toUpperCase(), efforts: [], defaultEffort: null, resolves, isNew: false });

test('first listing marks nothing new; later arrivals are new for 14 days; kept on disk', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aiws-models-')), 'models.json');
  let t = 1_000_000;
  const b = modelBook(file, () => t);
  let l = b.record('claude', [m('auto', 'A'), m('a')], 'auto', { auto: 'a' })!;
  assert.deepEqual(l.models.map(x => x.isNew), [false, false]);
  t += 1000;
  l = b.record('claude', [m('auto', 'B'), m('a'), m('b')], 'auto', { auto: 'b' })!;
  assert.deepEqual(l.models.map(x => [x.id, x.isNew]), [['auto', false], ['a', false], ['b', true]]);
  const again = modelBook(file, () => t + NEW_FOR_MS + 1);  // a restart, 14 days later
  assert.equal(again.last('claude')!.aliases.auto, 'b');
  assert.equal(again.record('claude', [m('a'), m('b')], 'a', {})!.models.find(x => x.id === 'b')!.isNew, false);
  // the program could not be asked: the last good list stays
  assert.deepEqual(again.record('claude', [], null, {})!.models.map(x => x.id), ['a', 'b']);
  assert.equal(again.record('gemini', [], null, {}), null);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test('choosing: auto and families to the exact model at the start, a retired id moves to the recommended one', () => {
  const list = { models: [m('auto', 'Opus 5.5'), m('opus', 'Opus 5.5'), m('claude-opus-5-5')], defaultModel: 'auto', aliases: { auto: 'claude-opus-5-5', opus: 'claude-opus-5-5' }, at: 0 };
  assert.deepEqual(chooseModel(list, 'auto', 'Claude'), { model: 'claude-opus-5-5', exact: 'claude-opus-5-5', note: null });
  assert.deepEqual(chooseModel(list, 'opus', 'Claude'), { model: 'claude-opus-5-5', exact: 'claude-opus-5-5', note: null });
  assert.deepEqual(chooseModel(list, 'claude-opus-5-5', 'Claude'), { model: 'claude-opus-5-5', exact: 'claude-opus-5-5', note: null });
  const gone = chooseModel(list, 'claude-opus-4-1', 'Claude');
  assert.equal(gone.model, 'claude-opus-5-5');
  assert.equal(gone.note, 'claude-opus-4-1 is no longer offered by Claude. This conversation now uses Claude\'s recommended model, CLAUDE-OPUS-5-5.');
  assert.deepEqual(chooseModel(null, 'anything', 'Claude'), { model: 'anything', exact: null, note: null });
});

test('codex and agy report the exact model that answered', async () => {
  const e = env();
  const r = start(createCodexAdapter(e.deps('fake-rpc.ts', e.scenario(probe('codex.ndjson')))), request(e.cwd), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  await timeout(r.handle.done);
  assert.deepEqual(r.events.find(x => x.type === 'model'), { type: 'model', model: 'gpt-6.2-sol', note: null });
  const e2 = env();
  const r2 = start(createAgyAdapter({ ...e2.deps('fake-rpc.ts', e2.scenario(probe('agy.ndjson'))), keyring: null }), request(e2.cwd, { model: 'gemini-4-hydrogen' }), (ev, h) => { if (ev.type === 'approval') h.respond(ev.id, true); });
  await timeout(r2.handle.done);
  assert.deepEqual(r2.events.find(x => x.type === 'model'), { type: 'model', model: 'gemini-4-hydrogen', note: null });
});
