// node --test site/tests/js/team.test.mjs — team tasks and resume: the rules (teamwork.js) and the
// requests and events (client.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../../public/js/client.js';
import * as team from '../../public/js/teamwork.js';

const task = (id, state = 'done', extra = {}) => ({ id, conversationId: 'c1', group: 'g', title: 'Task ' + id, task: 'Do ' + id, member: 'coder', after: [], state,
  reason: null, resetsAt: null, review: null, messageIds: ['w-' + id], createdAt: 1, finishedAt: null, ...extra });
const review = (round, verdict) => ({ by: 'reviewer', round, max: 2, verdict });
const NOW = new Date(2026, 11, 23, 12, 0).getTime(), TWO = new Date(2026, 11, 23, 14, 0).getTime();
const words = (t, tasks) => team.stateText(t, tasks, { now: NOW });

// ---- Words -------------------------------------------------------------------------------------------
test('states: numbers of what is still needed, the reset time, and nothing unapproved is called done', () => {
  const list = [task('a', 'running'), task('b', 'failed'), task('c', 'waiting', { after: ['b', 'a'] }), task('d', 'blocked', { after: ['b'] })];
  assert.deepEqual(list.map((t) => words(t, list)), ['Working', 'Failed', 'Waiting for 1, 2', 'Blocked by 2']);
  assert.equal(words(task('c', 'waiting', { after: ['a', 'gone'] }), [task('a')]), 'Waiting', 'what is done or unknown is not waited for');
  assert.deepEqual(['queued', 'reviewing', 'signed_out', 'stopped', 'interrupted'].map((s) => words(task('x', s))), ['Queued', 'In review', 'Signed out', 'Stopped', 'Interrupted']);
  assert.equal(words(task('x', 'limit', { resetsAt: TWO })), 'Limit reached, resets 14:00');
  assert.equal(words(task('x', 'limit', { resetsAt: TWO + 86400_000 })), 'Limit reached, resets 24 Dec, 14:00');
  assert.equal(words(task('x', 'limit', { resetsAt: NOW - 1 })), 'Limit reached');
  assert.equal(words(task('x', 'limit')), 'Limit reached');
  assert.equal(words(task('x')), 'Done');
  assert.equal(words(task('x', 'done', { review: review(1, 'approved') })), 'Done');
  assert.equal(words(task('x', 'done', { review: review(2, 'changes') })), 'Done, not approved');
  assert.equal(words(task('x', 'done', { review: review(0, null) })), 'Done, not approved');
  assert.equal(team.stateText(task('x', 'running'), undefined, { asking: true }), 'Needs approval');
});

test('returns and reasons: only a task that needs a look gives a reason', () => {
  assert.equal(team.returned(task('a', 'running', { review: review(1, 'changes') })), 'Returned 1 of 2');
  assert.equal(team.returned(task('a', 'reviewing', { review: review(0, null) })), '');
  assert.equal(team.returned(task('a')), '');
  assert.equal(team.reasonText(task('a', 'running', { reason: 'old news' })), '');
  assert.equal(team.reasonText(task('a', 'failed', { reason: 'It broke.' })), 'It broke.');
  const at = new Date(2027, 0, 15, 9, 5);
  assert.equal(team.localTimes(`Resets at ${at.toISOString()}. Then go on.`, new Date(2027, 0, 14).getTime()), 'Resets at 15 Jan, 09:05. Then go on.');
  assert.equal(team.localTimes(`Reset at ${at.toISOString()}.`, new Date(2027, 1, 1).getTime()), 'Reset at 15 Jan, 09:05.');
  assert.match(team.reasonText(task('a', 'blocked')), /never started/);
  assert.match(team.reasonText(task('a', 'done', { review: review(2, 'changes') })), /still asks for changes/);
  assert.match(team.reasonText(task('a', 'done', { review: review(0, null) })), /no clear approval/);
  assert.equal(team.reasonText(task('a', 'done', { review: review(1, 'approved') })), '');
});

test('the sentence of the resume bar', () => {
  assert.equal(team.openText(3, 7), '3 of 7 tasks are not finished.');
  assert.equal(team.openText(1, 7), '1 of 7 tasks is not finished.');
  assert.equal(team.openText(1, 1), 'The task is not finished.');
  assert.equal(team.openText(2, 0), '2 tasks are not finished.');
});

test('the offer waits until nothing runs, whatever order the events came in', () => {
  const resume = { group: 'g', open: 1, reason: null };
  const cur = (busy, status, r = resume) => ({ conversation: { busy }, messages: [{ status }], team: { tasks: [], resume: r } });
  assert.equal(team.resumeOffer(cur(false, 'interrupted')), resume);
  for (const c of [cur(true, 'done'), cur(false, 'running'), cur(false, 'queued'), cur(false, 'done', null), null, { conversation: {}, messages: [] }]) assert.equal(team.resumeOffer(c), null);
});

// ---- Who does it ----------------------------------------------------------------------------------------
const members = [['lead', 'claude'], ['coder', 'chatgpt'], ['sam', 'claude'], ['reviewer', 'gemini']].map(([id, provider]) => ({ id, name: id, role: id === 'sam' ? 'coder' : id, provider }));
const roleOf = (id) => ({ lead: { writes: true }, coder: { writes: true }, reviewer: { writes: false } })[id];
const context = (extra = {}) => ({ members, roleOf, now: NOW, providers: [], tasks: [], messages: [], ...extra });

test('candidates: never the lead, a reader for a writer or the reviewer of the task; a limit is marked, not refused', () => {
  const limited = task('a', 'limit', { resetsAt: TWO });
  const list = team.candidates(limited, context({ tasks: [limited] }));
  assert.deepEqual(list.map((c) => [c.member.id, c.refused, c.note]), [['lead', 'Leads the team', 'Leads the team'], ['coder', '', 'Limit reached, resets 14:00'], ['sam', '', ''], ['reviewer', 'Read only', 'Read only']]);
  assert.equal(list[1].hint, 'coder cannot work before 14:00.');
  const reading = task('b', 'failed', { member: 'other', messageIds: ['m'], review: { ...review(0, null), by: 'sam' } });
  assert.deepEqual(team.candidates(reading, context({ messages: [{ id: 'm', member: 'other', role: 'reviewer' }] })).map((c) => c.refused), ['Leads the team', '', 'Reviews this task', '']);
});

test('limits also come from the vendor numbers, in seconds; a sign-out counts', () => {
  const providers = [{ id: 'chatgpt', signedIn: true, limits: [{ usedPercent: 100, resetsAt: TWO / 1000 }] }, { id: 'gemini', signedIn: false, limits: [] }, { id: 'claude', signedIn: true, limits: [{ usedPercent: 100, resetsAt: NOW / 1000 - 5 }] }];
  assert.deepEqual(members.map((m) => team.memberTrouble(m, context({ providers }))?.text || ''), ['', 'Limit reached, resets 14:00', '', 'Signed out']);
});

test('only changes to open tasks are sent', () => {
  assert.deepEqual(team.handovers([task('a', 'failed'), task('b', 'failed')], { a: 'sam', b: 'coder', old: 'sam' }), { a: 'sam' });
});

test('a reason blocks, except that somebody new for a missing member opens the way; the lead must be able to work', () => {
  const open = [task('a', 'interrupted', { member: 'left' })], gone = { group: 'g', open: 1, reason: 'The member is gone.' };
  assert.equal(team.blockedReason({ reason: null }, open, context()), '');
  assert.equal(team.blockedReason(gone, open, context()), 'The member is gone.');
  assert.equal(team.blockedReason(gone, open, context(), { a: 'sam' }), '');
  assert.equal(team.blockedReason({ reason: 'The lead is at its limit.' }, [task('a', 'failed')], context(), { a: 'sam' }), 'The lead is at its limit.');
  assert.equal(team.blockedReason(gone, open, context({ providers: [{ id: 'claude', signedIn: false }] }), { a: 'sam' }), 'The member is gone.');
});

test('refusals are plain words', () => {
  assert.equal(team.refusalText({ status: 409, code: 'busy', message: 'Wait for this answer.' }), 'Wait for this answer.');
  assert.match(team.refusalText({ status: 409, code: 'stale', message: 'stale' }), /moved on/);
  assert.match(team.refusalText({ status: 0, code: 'network' }), /not certain/);
});

// ---- Snapshot, events and the request ---------------------------------------------------------------------
const message = (id, extra = {}) => ({ id, conversationId: 'c1', author: 'claude', part: 'answer', status: 'done', text: '', thinking: '', tools: [], files: [], createdAt: 1, ...extra });
async function opened(routes = {}) {
  const calls = [], streams = [];
  class Stream { constructor(url) { this.url = url; this.on = {}; streams.push(this); } addEventListener(n, f) { this.on[n] = f; } close() {}
    send(name, data, id) { this.on[name]?.({ data: JSON.stringify(data), lastEventId: String(id) }); } }
  const snap = (id, extra) => ({ conversation: { id, title: id, mode: 'team', members, busy: false }, messages: [], approvals: [], cursor: 1, ...extra });
  const all = {
    'GET /api/session': [200, { user: {}, csrf: 'tok', categories: [{ id: 'work', title: 'Work', icon: 'case', order: 0 }] }],
    'GET /api/work/conversations/c1': [200, snap('c1', { team: { tasks: [task('a'), task('b', 'failed')], resume: { group: 'g', open: 1, reason: null } } })],
    'GET /api/work/conversations/c2': [200, snap('c2')], ...routes };
  const fetch = async (url, init = {}) => {
    const key = (init.method || 'GET') + ' ' + url.split('?')[0];
    calls.push([key, init.body && JSON.parse(init.body)]);
    const r = all[key] || [200, {}];
    const [status, body] = typeof r === 'function' ? await r() : r;
    return { ok: status < 300, status, json: async () => body };
  };
  const c = createClient({ fetch, EventSource: Stream, storage: null, onSignedOut() {}, timers: { setTimeout: () => 1, clearTimeout() {} } });
  await c.start({ category: 'work', conversationId: 'c1' });
  return { c, streams, all, posts: () => calls.filter(([k]) => k.endsWith('/resume')) };
}

test('tasks: from the snapshot, whole and in place by events, new ones last, none for another conversation', async () => {
  const { c, streams } = await opened();
  const s = streams.at(-1), states = () => c.state.current.team.tasks.map((t) => t.id + ':' + t.state);
  s.send('task', task('a', 'running'), 2);
  s.send('task', task('c', 'waiting'), 3);
  s.send('task', { ...task('z'), conversationId: 'c2' }, 4);
  s.send('task', task('a', 'failed'), 2);
  assert.deepEqual(states(), ['a:running', 'b:failed', 'c:waiting'], 'an event seen before is not applied again');
  s.send('resume', { resume: null }, 5);
  assert.equal(c.state.current.team.resume, null);
  await c.openConversation('c2');
  assert.deepEqual(c.state.current.team, { tasks: [], resume: null }, 'a runner without tasks');
  s.send('task', task('a'), 9);
  assert.deepEqual(states(), []);
});

test('resume: one request per click, the new answer once, a refusal is given back and not repeated', async () => {
  const wait = Promise.withResolvers();
  const { c, streams, all, posts } = await opened({ 'POST /api/work/conversations/c1/resume': () => wait.promise });
  const first = c.resume('g', { b: 'sam' });
  assert.equal(c.resuming(), true);
  assert.equal(await c.resume('g'), null, 'a second click while one is under way');
  streams.at(-1).send('message', message('new', { status: 'running', text: 'Going on' }), 2);
  wait.resolve([202, message('new', { status: 'running' })]);
  assert.deepEqual(await first, { ok: true });
  assert.equal(c.state.current.messages.length, 1);
  assert.equal(c.state.current.messages[0].text, 'Going on', 'the stream was ahead of the answer');
  assert.deepEqual(posts().map((p) => p[1]), [{ group: 'g', members: { b: 'sam' } }]);
  all['POST /api/work/conversations/c1/resume'] = [409, { error: { code: 'stale', message: 'The conversation has moved on.' } }];
  const r = await c.resume('g');
  assert.equal(r.ok, false);
  assert.equal(r.error.message, 'The conversation has moved on.');
  assert.equal(c.state.error, null, 'shown where it was asked, not as a general error');
  assert.equal(c.resuming(), false);
  assert.equal(posts().length, 2);
  assert.deepEqual(posts()[1][1], { group: 'g' });
});

test('resume: an answer for a conversation that is no longer open is dropped', async () => {
  const wait = Promise.withResolvers();
  const { c } = await opened({ 'POST /api/work/conversations/c1/resume': () => wait.promise });
  const late = c.resume('g');
  await c.openConversation('c2');
  assert.equal(c.resuming(), false);
  wait.resolve([202, message('new')]);
  assert.equal(await late, null);
  assert.deepEqual(c.state.current.messages, []);
});
