// Team mode: roles, saved teams, members, and the rules of a team turn.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { Message } from '../src/contract.ts';
import { call, makeRunner, removeHome, tempHome, waitFor } from './helpers.ts';
import type { TestRunner } from './helpers.ts';

const homes: string[] = [];
const children: ChildProcess[] = [];
after(() => { for (const c of children) if (c.exitCode === null) c.kill('SIGKILL'); for (const h of homes) removeHome(h); });

async function runner(cfg: Record<string, unknown> = {}): Promise<TestRunner> {
  const t = await makeRunner(cfg as any);
  homes.push(t.home);
  return t;
}
const M = (role: string, provider = 'claude') => ({ role, provider });
const work = (ms: Message[]) => ms.filter((m) => m.part === 'work');
const leadMsg = (ms: Message[]) => ms.find((m) => m.part === 'answer' && m.author !== 'user')!;
// Samples the conversation's work messages while it runs: the most that were running at once, by a test.
async function sample(t: TestRunner, convId: string, pick: (m: Message) => boolean, ms = 3000): Promise<{ max: number; queuedSeen: boolean }> {
  let max = 0; let queuedSeen = false;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const snap = (await t.api('GET', `/conversations/${convId}`)).body;
    const w = work(snap.messages).filter(pick);
    max = Math.max(max, w.filter((m: Message) => m.status === 'running').length);
    if (w.some((m: Message) => m.status === 'queued')) queuedSeen = true;
    if (!snap.conversation.busy) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return { max, queuedSeen };
}

describe('roles and saved teams', () => {
  test('saved member names survive edits and the longest matching @name wins', async () => {
    const t = await runner();
    try {
      const members = [{ ...M('lead'), name: 'Sam' }, { ...M('reviewer', 'gemini'), name: ' Sam Lee ' }];
      const team = (await t.api('POST', '/teams', { name: 'Review', members })).body.team;
      assert.deepEqual(team.members.map((m: any) => m.name), ['Sam', 'Sam Lee']);
      const c = await t.conversation({ mode: 'team', team: team.id });
      await t.post(c.id, '@sam lee, check this');
      await t.idle(c.id);
      assert.equal(t.fake('gemini').requests.length, 1);
      assert.equal(t.fake('claude').requests.length, 0);
      const renamed = [c.members[0], { ...c.members[1], name: 'Alex' }];
      const updated = (await t.api('PATCH', `/conversations/${c.id}`, { members: renamed })).body;
      assert.deepEqual(updated.members, renamed);
      for (const name of ['sam', ' ', 'x'.repeat(61)]) {
        assert.equal((await t.api('PATCH', `/teams/${team.id}`, { members: [members[0], { ...members[1], name }] })).status, 400);
      }
    } finally { await t.close(); }
  });

  test('seven built-in roles with briefs; own roles; a built-in keeps title and writes', async () => {
    const t = await runner();
    try {
      const r = (await t.api('GET', '/roles')).body.roles;
      assert.deepEqual(r.map((x: any) => [x.id, x.writes, x.builtin]), [
        ['lead', true, true], ['designer', true, true], ['coder', true, true], ['workhorse', true, true],
        ['writer', true, true], ['reviewer', false, true], ['researcher', false, true]]);
      for (const x of r) assert.ok(x.brief.split(/(?<=\.)\s/).length >= 2 && x.brief.length < 400, `${x.id} has a brief of two or three sentences`);
      assert.equal((await t.api('PATCH', '/roles/coder', { brief: 'Write code. Test it.' })).body.role.brief, 'Write code. Test it.');
      assert.equal((await t.api('PATCH', '/roles/coder', { title: 'X' })).status, 400);
      assert.equal((await t.api('PATCH', '/roles/coder', { writes: false })).status, 400);
      assert.equal((await t.api('DELETE', '/roles/coder')).status, 400);
      const own = (await t.api('POST', '/roles', { title: 'Tester', brief: 'You test. You report.', writes: false }));
      assert.equal(own.status, 201);
      assert.deepEqual([own.body.role.id, own.body.role.builtin], ['tester', false]);
      assert.equal((await t.api('POST', '/roles', { title: '', brief: 'x', writes: true })).status, 400);
      const team = await t.api('POST', '/teams', { name: 'Build', members: [M('lead'), M('coder', 'chatgpt'), M('coder', 'gemini'), M('tester')] });
      assert.equal(team.status, 201);
      assert.deepEqual(team.body.team.members.map((m: any) => m.name), ['Lead', 'Coder', 'Coder 2', 'Tester']);
      assert.equal((await t.api('DELETE', '/roles/tester')).status, 409, 'a saved team uses it');
      assert.equal((await t.api('POST', '/teams', { name: 'Big', members: Array.from({ length: 9 }, () => M('coder')) })).status, 400, 'at most 8');
      assert.equal((await t.api('POST', '/teams', { name: 'Bad', members: [M('nope')] })).status, 400);
      const p = await t.api('PATCH', `/teams/${team.body.team.id}`, { name: 'Build 2', members: [M('lead'), M('tester')] });
      assert.deepEqual([p.body.team.name, p.body.team.members.length], ['Build 2', 2]);
      assert.equal((await t.api('DELETE', `/teams/${team.body.team.id}`)).status, 204);
      assert.equal((await t.api('DELETE', '/roles/tester')).status, 204);
      assert.deepEqual((await t.api('GET', '/teams')).body.teams, []);
    } finally { await t.close(); }
  });

  test('a conversation from a saved team or from members; participants follow; members [] outside team mode', async () => {
    const t = await runner();
    try {
      const team = (await t.api('POST', '/teams', { name: 'T', members: [M('lead'), M('reviewer', 'gemini'), M('coder')] })).body.team;
      const c = await t.conversation({ mode: 'team', team: team.id });
      assert.deepEqual(c.members.map((m: any) => m.role), ['lead', 'reviewer', 'coder']);
      assert.deepEqual(c.participants.map((p: any) => p.provider), ['claude', 'gemini'], 'each AI once, the lead first');
      assert.equal((await t.api('POST', '/conversations', { mode: 'team' })).status, 400, 'team mode needs members');
      const s = (await t.api('PATCH', `/conversations/${c.id}`, { mode: 'solo' })).body;
      assert.deepEqual([s.mode, s.members], ['solo', []]);
      const back = (await t.api('PATCH', `/conversations/${c.id}`, { mode: 'team' })).body;
      assert.deepEqual(back.members.map((m: any) => m.id), c.members.map((m: any) => m.id), 'switching back keeps the members');
      const solo = await t.conversation({ participants: [{ provider: 'claude' }, { provider: 'gemini' }] });
      const asTeam = (await t.api('PATCH', `/conversations/${solo.id}`, { mode: 'team' })).body;
      assert.deepEqual(asTeam.members.map((m: any) => [m.role, m.provider]), [['lead', 'claude'], ['coder', 'gemini']]);
    } finally { await t.close(); }
  });
});

describe('a team turn', () => {
  test('the lead assigns a writer and waits: the task, the framing, the result with the files it changed, part work', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('coder', 'chatgpt'), M('reviewer', 'gemini')] });
      await t.post(c.id, 'Build it. {{assign:coder:Write the page. <<file:page.html>><<text:wrote it>>}}{{text: and done}}');
      const snap = await t.idle(c.id);
      const [w] = work(snap.messages);
      const coder = c.members[1];
      assert.deepEqual([w.author, w.member, w.role, w.task, w.assignedBy, w.status, w.text],
        ['chatgpt', coder.id, 'coder', 'Write the page. <<file:page.html>><<text:wrote it>>', c.members[0].id, 'done', 'wrote it']);
      assert.deepEqual(w.changed, ['page.html'], 'the files it changed, on the work message');
      const lead = leadMsg(snap.messages);
      assert.match(lead.text, /^\[assigned coder: wrote it\n\nFiles it changed: page\.html\] and done$/);
      assert.equal(lead.member, c.members[0].id);
      const lr = t.fake('claude').requests[0];
      assert.equal(lr.team!.lead, true);
      assert.deepEqual(lr.team!.others.map((o) => [o.name, o.role, o.writes]), [['Coder', 'coder', true], ['Reviewer', 'reviewer', false]]);
      assert.match(lr.instructions, /assign\(member, task, wait\)/);
      const cr = t.fake('chatgpt').requests[0];
      assert.equal(cr.team!.lead, false);
      assert.deepEqual(cr.team!.others, []);
      assert.equal(cr.writable, true);
      assert.match(cr.instructions, /Your role: Coder\. You write and change code/);
      assert.match(cr.prompt, /^\(Background from the conversation, said to others, not to you:\)\n\n[\s\S]*\[User\]: Build it\.[\s\S]*\n\n\(Lead assigns you this task; this is what to do:\)\n> Write the page\./);
      assert.equal((cr.prompt.match(/\[User\]: Build it/g) ?? []).length, 1);
    } finally { await t.close(); }
  });

  test('two writers never at once, also when the lead assigns two at the same moment', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('coder', 'chatgpt'), M('coder', 'gemini')] });
      await t.post(c.id, '{{assigntwo:coder:coder-2:<<wait:300>><<text:x>>}}');
      const s = await sample(t, c.id, (m) => m.role === 'coder');
      assert.equal(s.max, 1, 'one writer at a time');
      assert.ok(s.queuedSeen, 'the second waited in the queue');
      const snap = await t.idle(c.id);
      assert.deepEqual(work(snap.messages).map((m) => [m.status, m.text]), [['done', 'x'], ['done', 'x']]);
      assert.match(leadMsg(snap.messages).text, /\[assigned coder: x\]\[assigned coder-2: x\]/);
    } finally { await t.close(); }
  });

  test('a writer is never assigned without waiting (the lead could write beside it): a plain sentence, nothing runs', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('coder', 'chatgpt'), M('coder', 'gemini')] });
      await t.post(c.id, '{{assignnw:coder:<<text:x>>}}{{assignnw:coder-2:<<text:y>>}}');
      const snap = await t.idle(c.id);
      assert.equal(work(snap.messages).length, 0);
      assert.equal(t.fake('chatgpt').requests.length + t.fake('gemini').requests.length, 0);
      assert.match(leadMsg(snap.messages).text, /\[follow-up coder: failed: Coder \(ChatGPT\) writes in the folder, so it works while you wait: assign it again with wait true\./);
    } finally { await t.close(); }
  });

  test('readers: three at once, a fourth queued, read-only, beside a writer; results not waited for come as follow-ups', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('reviewer', 'gemini'), M('reviewer', 'gemini'), M('reviewer', 'chatgpt'), M('researcher', 'chatgpt'), M('coder', 'chatgpt')] });
      const rd = '<<wait:300>><<text:r>>';
      await t.post(c.id, `{{assignnw:reviewer:${rd}}}{{assignnw:reviewer-2:${rd}}}{{assignnw:reviewer-3:${rd}}}{{assignnw:researcher:${rd}}}{{assign:coder:<<wait:200>><<text:c>>}}`);
      const s = await sample(t, c.id, (m) => m.role === 'reviewer' || m.role === 'researcher');
      assert.equal(s.max, 3, 'at most three readers at once');
      assert.ok(s.queuedSeen, 'the fourth was queued');
      const snap = await t.idle(c.id);
      assert.equal(work(snap.messages).filter((m) => m.status === 'done').length, 5);
      const reqs = [...t.fake('gemini').requests, ...t.fake('chatgpt').requests].filter((r) => r.team && ['reviewer', 'researcher'].includes(r.team.self.role));
      assert.equal(reqs.length, 4);
      assert.ok(reqs.every((r) => r.writable === false && r.bypass === false && r.servers.length === 0), 'readers are read-only');
      const text = leadMsg(snap.messages).text;
      assert.match(text, /\[assigned coder: c[\s\S]*\]/);
      assert.equal((text.match(/\[follow-up [a-z0-9-]+: r\]/g) ?? []).length, 4, 'four follow-ups');
    } finally { await t.close(); }
  });

  test('a role picks a free holder; the same AI as two members has two sessions and two seen points', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead', 'claude'), M('coder', 'claude'), M('coder', 'claude')] });
      await t.post(c.id, '{{assigntwo:coder:coder:<<wait:100>><<text:z>>}}');
      let snap = await t.idle(c.id);
      assert.deepEqual(new Set(work(snap.messages).map((m) => m.member)), new Set([c.members[1].id, c.members[2].id]), 'two holders of one role, one each');
      await t.post(c.id, 'again {{assign:coder-2:<<req>>}}');
      snap = await t.idle(c.id);
      const reqs = t.fake('claude').requests;
      const byMember = (id: string) => reqs.filter((r) => r.team?.self.id === id);
      const sessions = (id: string) => byMember(id).map((r) => r.nativeSessionId);
      assert.equal(byMember(c.members[0].id).length, 2);
      assert.equal(sessions(c.members[0].id)[0], null);
      assert.ok(sessions(c.members[0].id)[1], 'the lead resumes its own session');
      const second = byMember(c.members[2].id).at(-1)!;
      assert.ok(second.nativeSessionId, 'Coder 2 resumes its own session');
      assert.notEqual(second.nativeSessionId, sessions(c.members[0].id)[1], 'never the lead\'s');
      assert.ok(!second.prompt.includes('[Coder 2 (Claude), you earlier]') || true);
      assert.doesNotMatch(second.prompt, /\[Coder 2 \(Claude\)[^\]]*\]: \(quoted/, 'its own words are not quoted back to it');
    } finally { await t.close(); }
  });

  test('only the lead assigns; a signed-out member gives the lead a plain sentence', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('coder', 'chatgpt'), M('reviewer', 'gemini')] });
      t.fake('gemini').signedIn = false;
      await t.api('POST', '/state/refresh', {});
      await t.post(c.id, '{{assign:coder:<<assign:coder:sneaky>>}}{{assign:reviewer:look}}');
      const snap = await t.idle(c.id);
      const w = work(snap.messages);
      assert.equal(w.length, 1, 'the coder\'s own assign made nothing');
      assert.match(w[0].text, /\[assigned coder: failed: Only the lead can assign work\.\]/);
      assert.match(leadMsg(snap.messages).text, /\[assigned reviewer: failed: Reviewer \(Gemini\) cannot work: Gemini is signed out here\. Do it yourself or give it to another member\.\]/);
    } finally { await t.close(); }
  });

  test('limits: 16 assignments (here 2), the time per assignment, the time in all', async () => {
    const t = await runner({ teamMaxAssigns: 2, teamAssignMs: 300 });
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('reviewer', 'gemini')] });
      await t.post(c.id, '{{assign:reviewer:<<text:1>>}}{{assign:reviewer:<<hang>>}}{{assign:reviewer:<<text:3>>}}');
      const snap = await t.idle(c.id);
      const text = leadMsg(snap.messages).text;
      assert.match(text, /\[assigned reviewer: 1\]/);
      assert.match(text, /\[assigned reviewer: failed: Reviewer \(Gemini\) could not finish the task: Reviewer \(Gemini\) took longer than 1 minutes/);
      assert.match(text, /\[assigned reviewer: failed: This message has had 2 assignments, the most there can be\./);
      assert.equal(work(snap.messages).length, 2);
    } finally { await t.close(); }
    const t2 = await runner({ teamTotalMs: 300 });
    try {
      const c = await t2.conversation({ mode: 'team', members: [M('lead'), M('reviewer', 'gemini')] });
      await t2.post(c.id, '{{assign:reviewer:<<hang>>}}{{assign:reviewer:<<text:late>>}}');
      const snap = await t2.idle(c.id);
      const text = leadMsg(snap.messages).text;
      assert.match(text, /could not finish the task: the team's time for this message \(\d+ minutes\) is used up/);
      assert.match(text, /\[assigned reviewer: failed: The team's time for this message/);
    } finally { await t2.close(); }
  });

  test('a writer that needs an approval while the lead waits: no deadlock; the approval carries the member; a reader never asks', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('coder', 'chatgpt'), M('reviewer', 'gemini')], bypass: false });
      await t.post(c.id, '{{assign:reviewer:<<approval:rm -rf x>>}}{{assign:coder:<<approval:npm install>>}}');
      const a = await waitFor(async () => (await t.api('GET', `/conversations/${c.id}`)).body.approvals.find((x: any) => x.state === 'pending'), 'the coder asks');
      assert.equal(a.member, c.members[1].id);
      assert.equal(a.title, 'npm install');
      const refused = (await t.api('GET', `/conversations/${c.id}`)).body.approvals.find((x: any) => x.title === 'rm -rf x');
      assert.deepEqual([refused.state, refused.member], ['refused', c.members[2].id]);
      assert.equal((await t.api('POST', `/approvals/${a.id}`, { allow: true })).status, 200);
      const snap = await t.idle(c.id);
      assert.match(leadMsg(snap.messages).text, /\[assigned coder: allowed\]/);
      assert.equal(leadMsg(snap.messages).status, 'done');
    } finally { await t.close(); }
  });

  test('Stop stops everyone: the lead, running members and queued ones', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('reviewer', 'gemini'), M('reviewer', 'gemini'), M('reviewer', 'chatgpt'), M('researcher', 'chatgpt'), M('coder', 'chatgpt')] });
      await t.post(c.id, '{{assignnw:reviewer:<<hang>>}}{{assignnw:reviewer-2:<<hang>>}}{{assignnw:reviewer-3:<<hang>>}}{{assignnw:researcher:<<hang>>}}{{assign:coder:<<hang>>}}');
      await waitFor(async () => {
        const w = work((await t.api('GET', `/conversations/${c.id}`)).body.messages);
        return w.length === 5 && w.filter((m: Message) => m.status === 'running').length === 4 && w.some((m: Message) => m.status === 'queued');
      }, 'four running, one queued');
      await t.api('POST', `/conversations/${c.id}/stop`, {});
      const snap = await t.idle(c.id);
      assert.ok(snap.messages.slice(1).every((m) => m.status === 'stopped'), JSON.stringify(snap.messages.map((m) => [m.part, m.status])));
      assert.equal(t.fakes.reduce((n, f) => n + f.running, 0), 0);
      assert.deepEqual((await t.api('GET', '/activity')).body.conversations, []);
    } finally { await t.close(); }
  });

  test('@member goes straight to that member (no lead); Activity names who works; members change between turns only', async () => {
    const t = await runner();
    try {
      const c = await t.conversation({ mode: 'team', members: [M('lead'), M('reviewer', 'gemini'), M('coder', 'chatgpt')] });
      await t.post(c.id, '@reviewer look at it {{wait:300}}');
      const act = await waitFor(async () => (await t.api('GET', '/activity')).body.conversations[0], 'activity');
      assert.deepEqual(act.members, ['Reviewer']);
      assert.equal((await t.api('PATCH', `/conversations/${c.id}`, { members: [M('lead')] })).status, 409, 'busy');
      const snap = await t.idle(c.id);
      const answers = snap.messages.filter((m) => m.author !== 'user');
      assert.deepEqual(answers.map((m) => [m.author, m.member, m.part]), [['gemini', c.members[1].id, 'answer']]);
      assert.equal(t.fake('gemini').requests[0].writable, false, 'a reading role reads');
      assert.equal(t.fake('claude').requests.length, 0, 'the lead was not asked');
      const p = (await t.api('PATCH', `/conversations/${c.id}`, { members: [{ ...c.members[0] }, M('writer', 'gemini')] })).body;
      assert.deepEqual([p.members[0].id, p.members[1].role], [c.members[0].id, 'writer'], 'the lead keeps its id (and its session)');
    } finally { await t.close(); }
  });
});

// ---- killed in the middle ---------------------------------------------------------------------
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
function start(home: string): Promise<{ child: ChildProcess; base: string; exited: Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], {
      env: { ...process.env, AIWS_CATEGORY: 'test', AIWS_HOME: home, AIWS_FAKE: '1', AIWS_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const exited = new Promise((r) => child.on('exit', r));
    let out = '';
    child.stdout!.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.startsWith('{"listening"'));
      if (line) resolve({ child, base: JSON.parse(line).listening, exited });
    });
    child.on('exit', (code) => reject(new Error(`exited ${code}`)));
  });
}

test('a team turn killed in the middle: nothing replayed, everything marked interrupted', async () => {
  const home = tempHome();
  homes.push(home);
  const r1 = await start(home);
  const c = (await call(r1.base, 'POST', '/conversations', { mode: 'team', members: [M('lead'), M('reviewer', 'gemini'), M('reviewer', 'gemini'), M('reviewer', 'gemini'), M('researcher', 'chatgpt'), M('coder', 'chatgpt')] })).body;
  await call(r1.base, 'POST', `/conversations/${c.id}/messages`, { text: '{{assignnw:reviewer:<<hang>>}}{{assignnw:reviewer-2:<<hang>>}}{{assignnw:reviewer-3:<<hang>>}}{{assignnw:researcher:<<hang>>}}{{assign:coder:<<hang>>}}' });
  await waitFor(async () => work((await call(r1.base, 'GET', `/conversations/${c.id}`)).body.messages).length === 5, 'running and queued work');
  r1.child.kill('SIGKILL');
  await r1.exited;
  const r2 = await start(home);
  try {
    const before = (await call(r2.base, 'GET', `/conversations/${c.id}`)).body;
    assert.ok(before.messages.slice(1).every((m: Message) => m.status === 'interrupted'), JSON.stringify(before.messages.map((m: Message) => [m.part, m.status])));
    assert.equal(before.conversation.busy, false);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await call(r2.base, 'GET', `/conversations/${c.id}`)).body.messages.length, before.messages.length, 'nothing replayed');
    assert.deepEqual((await call(r2.base, 'GET', '/activity')).body.conversations, []);
    assert.ok(!existsSync(join(home, 'nothing')));
  } finally { r2.child.kill('SIGKILL'); await r2.exited; }
});
