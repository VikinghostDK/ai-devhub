// node --test site/tests/js/serverstatus.test.mjs — the Server page's sentences, and how client.js asks for the state.
process.env.TZ = 'Europe/Copenhagen';   // the browser's own time zone counts, not UTC
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as say from '../../public/js/serverstatus.js';
import { createClient } from '../../public/js/client.js';

const GB = 1024 ** 3;
const now = Date.parse('2026-12-23T12:00:00Z'), sec = (iso) => Date.parse(iso) / 1000;

test('times are in the browser\'s time zone, near ones by name', () => {
  assert.equal(say.when(sec('2026-12-23T02:46:00Z'), now), 'today 03:46');
  assert.equal(say.when(sec('2026-12-22T23:30:00Z'), now), 'today 00:30', 'already today here, still yesterday in UTC');
  assert.equal(say.when(sec('2026-12-22T02:46:00Z'), now), 'yesterday 03:46');
  assert.equal(say.when(sec('2026-12-20T02:46:00Z'), now), '20 Dec 03:46');
  assert.equal(say.when(sec('2025-12-20T02:46:00Z'), now), '20 Dec 2025');
  assert.equal(say.when(null, now), '');
});

test('spans and sizes', () => {
  assert.deepEqual([30, 3600, 7300, 86400, 86400 * 3.9].map(say.span), ['1 minute', '1 hour', '2 hours', '1 day', '3 days']);
  assert.deepEqual([500, 5 * 1024 ** 2, 5 * GB, null].map(say.size), ['1 KB', '5 MB', '5.0 GB', '']);
});

test('a tab: only what is known', () => {
  const t = { version: '1.8.0', current: true, since: 1000, memory: GB, memoryMax: 4 * GB, busy: true };
  assert.equal(say.tabLine(t, 1000 + 7200), 'Version 1.8.0 · up 2 hours · 1.0 GB of 4.0 GB memory · an AI is working');
  assert.equal(say.tabLine({ ...t, version: '1.7.0', current: false, busy: false, since: null }, 1), 'Version 1.7.0, older than installed · 1.0 GB of 4.0 GB memory');
  assert.equal(say.tabLine({ version: null, current: false, since: null, memory: null, busy: false }, 1), '');
});

test('backups: none yet, a good one, a failed one after it, one running', () => {
  const good = { day: '2026-12-23', finished: sec('2026-12-23T02:46:00Z') };
  assert.deepEqual(say.backupLines(null, now), { text: 'No backup yet. The first one is made during the night.', more: '' });
  assert.equal(say.backupLines({ last: null, lastGood: null, running: true }, now).text, 'The first backup is being made.');
  assert.deepEqual(say.backupLines({ last: { ...good, ok: true, bytes: 5 * GB }, lastGood: good, days: 7, freeBytes: 40 * GB }, now),
    { text: 'Last checked backup: today 03:46, 5.0 GB', more: '7 days kept · 40.0 GB free' });
  const failed = { day: '2026-12-24', ok: false, bytes: 9, message: 'Too little space.' };
  assert.deepEqual(say.backupLines({ last: failed, lastGood: good, days: 1 }, now), { text: 'Last checked backup: today 03:46', more: '1 day kept · The one after it did not work: Too little space.' });
  assert.deepEqual(say.backupLines({ last: { ...failed, message: null }, lastGood: null, days: 0 }, now), { text: 'No good backup yet.', more: 'The last one did not work.' });
  assert.equal(say.backupLines({ last: failed, lastGood: good, running: true, days: 0 }, now).more, 'A backup is being made now.');
  assert.equal(say.backupLines({ last: null, lastGood: { day: '2026-12-20', finished: null }, days: 0 }, now).text, 'Last checked backup: 2026-12-20');
});

test('the copy on another machine: not set up is a calm hint', () => {
  assert.match(say.offsiteLines(null, now).text, /^Not set up\./);
  assert.match(say.offsiteLines({ configured: false }, now).text, /^Not set up\./);
  assert.deepEqual(say.offsiteLines({ configured: true, to: 'nas', lastGood: { finished: sec('2026-12-23T03:00:00Z') }, last: { ok: false, message: 'No answer.' } }, now),
    { text: 'Last copy to nas: today 04:00', more: 'The last try did not work: No answer.' });
});

test('the machine: only the facts there are', () => {
  const d = { installed: '1.8.0', server: { uptime: 90000, cpus: 2, load1: 0.3, memTotal: 8 * GB, memUsed: 2 * GB, diskTotal: 80 * GB, diskFree: 40 * GB }, upgrade: { to: '1.8.0', at: sec('2026-12-22T11:00:00Z'), ok: true } };
  assert.deepEqual(say.machineFacts(d, now), [['AI DevHub', 'Version 1.8.0 · updated yesterday 12:00'], ['Disk', '40.0 GB free of 80.0 GB'], ['Memory', '2.0 GB in use of 8.0 GB'], ['Processor', '2 cores · calm'], ['Running for', '1 day']]);
  assert.deepEqual(say.machineFacts({ server: { uptime: null, cpus: null, load1: null, memUsed: null, diskFree: null } }, now), []);
  assert.match(say.machineFacts({ ...d, upgrade: { to: '1.9.0', at: 1, ok: false } }, now)[0][1], /the update to 1\.9\.0 did not work/);
});

test('it looks again only while something runs', () => {
  const d = (x) => ({ tools: [], backup: null, offsite: null, ...x });
  assert.deepEqual([null, d(), d({ backup: { running: false } }), d({ backup: { running: true } }), d({ offsite: { running: true } }), d({ tools: [{ state: 'working' }] })].map(say.working), [false, false, false, true, true, true]);
});

// ---- client.js ----------------------------------------------------------------------------------------------
function setup(answers) {
  const calls = [], waits = [];
  const c = createClient({
    fetch: async (url, o) => { calls.push(o.method + ' ' + url); const a = answers[url] || { status: 200, body: {} }; const r = typeof a === 'function' ? a() : a;
      if (!r) throw new TypeError('offline'); return { status: r.status, ok: r.status < 300, json: async () => r.body }; },
    storage: null, document: null, locks: null, onSignedOut() {}, hidden: () => false,
    pollTimers: { setTimeout: (f, ms) => { waits.push({ f, ms }); return waits.length; }, clearTimeout() {} },
  });
  return { c, calls, waits };
}
const URL_ = '/api/account/server';

test('serverStatus never throws, keeps the last state through a short failure, and forgets it when the helper is gone', async () => {
  let answer = { status: 200, body: { level: 'ok' } };
  const { c, calls } = setup({ [URL_]: () => answer });
  const [a, b] = await Promise.all([c.serverStatus(), c.serverStatus()]);
  assert.equal(a, b);
  assert.equal(calls.length, 1, 'asked once for two readers');
  assert.deepEqual(c.state.server, { status: { level: 'ok' }, error: null });
  answer = null;
  await c.serverStatus();
  assert.deepEqual([c.state.server.status, c.state.server.error.code], [{ level: 'ok' }, 'network']);
  answer = { status: 503, body: { error: { code: 'ops_unavailable', message: 'Not running.' } } };
  await c.serverStatus();
  assert.deepEqual(c.state.server, { status: null, error: { code: 'ops_unavailable', message: 'Not running.' } });
  assert.equal(c.state.error, null, 'no message on the page');
});

test('the server is checked after signing in and then every hour; without polling, never', async () => {
  const { c, calls, waits } = setup({ '/api/session': { status: 200, body: { user: {}, csrf: 'x', categories: [{ id: 'work', title: 'Work', order: 0 }] } }, [URL_]: { status: 200, body: { level: 'ok' } } });
  await c.start({});
  assert.ok(!calls.includes('GET ' + URL_), 'not in the way of the first page');
  await waits.find((w) => w.ms === 1500).f();
  assert.equal(calls.filter((x) => x === 'GET ' + URL_).length, 1);
  assert.equal(waits.at(-1).ms, 3600_000);
});

test('a backup and an install are plain posts; a refused install throws with its code', async () => {
  const { c, calls } = setup({ [URL_ + '/tools/blender']: { status: 403, body: { error: { code: 'reauth_required', message: 'Again.' } } } });
  await c.serverBackup();
  await assert.rejects(c.serverTool('blender'), (e) => e.code === 'reauth_required');
  assert.deepEqual(calls, ['POST /api/account/server/backup', 'POST /api/account/server/tools/blender']);
});
