// A stand-in for the root helper aiws-opsd, for the site's tests and the development server: one JSON line
// in, one JSON line out.   node mock-opsd.mjs <socket> <tabs.json> <requests.jsonl> <control.json>
// It logs every request and reads control.json on each: {"state": "ok" | "attention" | "problem" | "new"} picks
// the answer, {"raw": ...} answers exactly that. A backup or an install "runs" for {"workMs": n} ms (8 s).
import net from 'node:net';
import fs from 'node:fs';

const [socket, tabsFile, logFile, controlFile] = process.argv.slice(2);
const json = (file, otherwise) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return otherwise; } };
const GB = 1024 ** 3, HOUR = 3600;
let backupFrom = 0, backupDone = 0, toolFrom = {};

function status(control) {
  const state = control.state || 'ok', now = Math.floor(Date.now() / 1000), work = (control.workMs ?? 8000) / 1000;
  const bad = state === 'problem', so = state === 'attention', fresh = state === 'new';
  const running = Date.now() / 1000 - backupFrom < work;
  if (backupFrom && !running) backupDone = Math.floor(backupFrom + work);
  const listed = json(tabsFile, { tabs: [] }).tabs.sort((a, b) => a.order - b.order);
  const tabs = listed.map((t, i) => {
    const down = bad && i === 1, old = so && i === 0;
    return { id: t.id, state: down ? 'failed' : 'running', version: down ? null : old ? '1.7.0' : '1.8.0', current: !old && !down, schema: down ? null : 14,
      since: down ? null : now - 3 * 24 * HOUR, memory: down ? null : (0.4 + i * 0.3) * GB, memoryMax: 4 * GB, tasks: down ? null : 13 + i, busy: i === 2, home: null };
  });
  const name = (i) => '“' + (listed[i]?.title || 'Work') + '”', id = (i) => listed[i]?.id || 'work';
  const notes = bad ? [
    { level: 'problem', code: 'tab_down', text: `${name(1)} is not running. Start it on the server: systemctl restart aiws@${id(1)}` },
    { level: 'problem', code: 'backup_old', text: 'The last good backup is more than two days old. The last one said: There was too little space.' },
    { level: 'attention', code: 'disk_low', text: 'The disk is getting full: 9.1 GB of 80.0 GB is free.' },
  ] : so ? [
    { level: 'attention', code: 'tab_version', text: `${name(0)} still runs an older version. Restart it when no AI is working: systemctl restart aiws@${id(0)}` },
    { level: 'attention', code: 'program_failed', text: 'The last update of Codex did not work. The version you had stays in use.' },
  ] : [];
  const lastGood = backupDone || (bad ? now - 60 * HOUR : now - 5 * HOUR), day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const last = bad && !backupDone
    ? { day: day(now), started: now - 5 * HOUR, finished: now - 5 * HOUR, ok: false, verified: false, bytes: 0, tabs: [], message: 'There was too little space.' }
    : { day: day(lastGood), started: lastGood - 240, finished: lastGood, ok: true, verified: true, bytes: Math.round(5.02 * GB), tabs: listed.map((t) => ({ id: t.id, ok: true, bytes: GB, message: null })), message: null };
  const working = (tool) => Date.now() / 1000 - (toolFrom[tool] || 0) < work, done = (tool) => toolFrom[tool] && !working(tool);
  const tool = (t) => (working(t.id) ? { ...t, state: 'working', message: null, installable: false } : done(t.id) ? { ...t, state: 'ok', message: null, installable: false } : t);
  return {
    ok: true, at: now, installed: '1.8.0', level: bad ? 'problem' : so ? 'attention' : 'ok', notes,
    server: { uptime: 12 * 24 * HOUR + 3 * HOUR, cpus: 4, load1: 0.42, memTotal: 8 * GB, memUsed: 3.1 * GB, diskTotal: 80 * GB, diskFree: (bad ? 9.1 : 41.3) * GB },
    tabs,
    services: [['nginx', 'Web server'], ['site', 'Site'], ['firewall', 'Firewall'], ['tabs', 'Adding and removing tabs'], ['openings', 'Openings to your own network'], ['backup', 'Nightly backup'],
      ['updates', 'Nightly update of the AI programs'], ['craft-updates', 'Nightly update of the Craft apps'], ['sessions', 'Check of open sign-ins']]
      .map(([sid, title]) => ({ id: sid, title, state: sid === 'craft-updates' ? 'off' : 'running' })),
    tools: [
      { id: 'programs', title: 'AI programs', state: so ? 'failed' : 'ok', version: null, message: 'Claude Code 2.1.357, Codex 0.180.0, Antigravity 1.6.2.' + (so ? ' The last update of Codex did not work.' : ''), installable: so },
      { id: 'blender', title: 'Blender', state: fresh ? 'off' : 'ok', version: fresh ? null : '5.3.1', message: null, installable: fresh },
      { id: 'craft', title: 'Craft apps', state: 'off', version: null, message: null, installable: true },
      { id: 'documents', title: 'Document and image tools', state: 'ok', version: null, message: null, installable: false },
    ].map(tool),
    backup: fresh && !backupDone && !running ? null : { version: 1, last: fresh && !backupDone ? null : last, lastGood: fresh && !backupDone ? null : { day: day(lastGood), finished: lastGood }, days: fresh ? 1 : 7, freeBytes: 41 * GB, running },
    offsite: so || bad ? { version: 1, configured: true, to: 'backup.example', last: { day: day(now), started: now - 4 * HOUR, finished: now - 4 * HOUR, ok: true, sentBytes: 210 * 1024 ** 2, message: null }, lastGood: { day: day(now), finished: now - 4 * HOUR }, running: false } : null,
    upgrade: fresh ? null : { version: 1, from: '1.7.0', to: '1.8.0', at: now - 3 * 24 * HOUR, ok: true, message: null },
  };
}

function handle(req, control) {
  if (control.raw !== undefined) return control.raw;
  if (req?.op === 'status') return status(control);
  if (req?.op === 'backup') { backupFrom = Date.now() / 1000; return { ok: true }; }
  if (req?.op === 'tool') { toolFrom[req.id] = Date.now() / 1000; return { ok: true }; }
  return { ok: false, code: 'bad_request', message: 'Unknown operation: use status, backup or tool.' };
}

try { fs.unlinkSync(socket); } catch { /* none */ }
net.createServer((c) => {
  let buf = '';
  c.on('error', () => {});
  c.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    const req = (() => { try { return JSON.parse(buf.slice(0, i)); } catch { return null; } })();
    fs.appendFileSync(logFile, JSON.stringify(req) + '\n');
    c.end(JSON.stringify(handle(req, json(controlFile, {}))) + '\n');
  });
}).listen(socket, () => { fs.chmodSync(socket, 0o666); console.log('ready'); });
process.on('SIGTERM', () => process.exit(0));
