// Team tasks for the mock runner (contract.ts: TeamTask, TeamResume, the events "task" and "resume", POST …/resume).
// In a conversation with mode "team", a message with one of these words runs a scripted plan; any other message is answered as usual:
//   plan-ok     four tasks: done; done after one return; done, not approved; done
//   plan-limit  four tasks: done, limit (with a reset time), blocked by it, failed; then it can be resumed
//   plan-slow   two tasks: the first works until Stop, the second waits for it; then it can be resumed
//   plan-lead   as plan-limit, but the lead itself is at its limit: resume has a reason, and POST answers 409 cannot_resume
// Resuming finishes every open task (plan-slow: at once). "members" is checked as the runner does it.
const LIVE = ['waiting', 'queued', 'running', 'reviewing'];
const READS = ['reviewer', 'researcher'];

export function createTeam({ emit, message, id }) {
  const said = (e, m) => { const { finish, asked, ...rest } = m; emit(e.conv.id, 'message', rest); };
  const put = (e, t, f) => { Object.assign(t, f, { finishedAt: LIVE.includes(f.state) ? null : Date.now() }); emit(e.conv.id, 'task', { ...t }); };
  const newest = (e) => {
    const lead = e.messages.at(-1) && [...e.messages].reverse().find((m) => m.author === 'user' || m.part === 'answer');
    return lead && lead.author !== 'user' ? lead.group : null;
  };
  function resumeOf(e) {
    const group = newest(e);
    if (e.conv.busy || e.conv.mode !== 'team' || !group) return null;
    const open = (e.tasks ?? []).filter((t) => t.group === group && t.state !== 'done');
    if (!open.length) return null;
    const gone = open.find((t) => !e.conv.members.some((m) => m.id === t.member));
    return { group, open: open.length, reason: e.leadLimit ?? (gone ? `The member that had "${gone.title}" is not in the team any more. Choose who does it.` : null) };
  }
  function publish(e) {
    const now = JSON.stringify(resumeOf(e));
    if ((e.resumeShown ?? 'null') === now) return;
    e.resumeShown = now;
    emit(e.conv.id, 'resume', { resume: JSON.parse(now) });
  }
  const who = (e, role) => (e.conv.members.find((m, i) => i && m.role === role) ?? e.conv.members[1] ?? e.conv.members[0]);
  function lead(e, group) {
    const l = e.conv.members[0];
    const m = { ...message(e.conv.id, l.provider, '', 'running'), part: 'answer', group, member: l.id, role: l.role };
    e.messages.push(m);
    e.conv.busy = true;
    said(e, m);
    emit(e.conv.id, 'conversation', e.conv);
    publish(e);
    m.finish = (status, text = '') => {
      if (m.status !== 'running') return;
      for (const t of e.tasks) if (LIVE.includes(t.state)) put(e, t, { state: status === 'stopped' ? 'stopped' : 'interrupted', reason: status === 'stopped' ? 'Stopped.' : 'The lead\'s answer ended before this was finished.' });
      Object.assign(m, { status, text: m.text + text, note: status === 'stopped' ? 'Stopped.' : null, finishedAt: Math.floor(Date.now() / 1000) });
      e.conv.busy = false;
      said(e, m);
      emit(e.conv.id, 'conversation', e.conv);
      publish(e);
    };
    return m;
  }
  // A work message of a task, finished at once unless status says otherwise.
  function work(e, t, text, { by = t.member, status = 'done', note = null, task = t.task, changed = null } = {}) {
    const m = e.conv.members.find((x) => x.id === by);
    const w = { ...message(e.conv.id, m.provider, text, status), part: 'work', group: t.group, member: m.id, role: m.role, task, assignedBy: e.conv.members[0].id, changed, note };
    w.finish = (s) => { if (w.status === 'running') { Object.assign(w, { status: s, note: s === 'stopped' ? 'Stopped.' : null, finishedAt: Math.floor(Date.now() / 1000) }); said(e, w); } };
    e.messages.push(w);
    t.messageIds.push(w.id);
    said(e, w);
    return w;
  }
  function plan(e, group, titles) {
    e.tasks ??= [];
    const made = titles.map(([title, role, after = [], reviewed = false]) => ({
      id: id('task'), conversationId: e.conv.id, group, title, task: `${title}\nIn full.`, member: who(e, role).id, after, state: 'waiting', reason: null, resetsAt: null,
      review: reviewed ? { by: who(e, 'reviewer').id, round: 0, max: 2, verdict: null } : null, messageIds: [], createdAt: Date.now(), finishedAt: null,
    }));
    for (const t of made) { t.after = t.after.map((i) => made[i].id); e.tasks.push(t); put(e, t, { state: t.after.length ? 'waiting' : 'queued' }); }
    return made;
  }

  return {
    members(body, teams, roles) {
      const list = body.mode === 'team' ? body.members ?? teams.get(body.team)?.members ?? [] : [];
      return list.map((m) => ({ id: m.id ?? id('m'), role: m.role, provider: m.provider, model: m.model ?? '', effort: m.effort ?? null, name: m.name ?? roles.get(m.role)?.title ?? m.role }));
    },
    state: (e) => { publish(e); return { tasks: e.tasks ?? [], resume: resumeOf(e) }; },
    // True when the message was one of the scripts.
    start(e, text) {
      publish(e);
      const script = /plan-(ok|limit|slow|lead)/.exec(text)?.[1];
      if (!script || e.conv.mode !== 'team' || e.conv.members.length < 2) return false;
      const m = lead(e, id('g'));
      e.leadLimit = null;
      if (script === 'slow') {
        const [a] = plan(e, m.group, [['Build the page', 'coder'], ['Write the words', 'writer', [0]]]);
        put(e, a, { state: 'running' });
        work(e, a, 'Working on it', { status: 'running' });
        return true;
      }
      const ts = plan(e, m.group, [['Look around', 'researcher'], ['Build the page', 'coder', [], true], ['Write the words', 'writer', [1], script === 'ok'], ['Check the links', 'researcher']]);
      setTimeout(() => {
        if (m.status !== 'running') return;
        const done = (t, f = {}) => { work(e, t, `${t.title}: done.`, { changed: ['page.html'] }); put(e, t, { state: 'done', ...f }); };
        done(ts[0]);
        if (script === 'ok') {
          const review = (t, verdict) => work(e, t, `Looked at it.\nVERDICT: ${verdict}`, { by: t.review.by, task: `Review of "${t.title}"` });
          for (const [t, end] of [[ts[1], 'approved'], [ts[2], 'changes']]) {
            for (let round = 0; ; round++) {
              work(e, t, `${t.title}, take ${round + 1}.`, { changed: ['page.html'] });
              put(e, t, { state: 'reviewing', review: { ...t.review, round, verdict: null } });
              const ok = end === 'approved' && round === 1;
              review(t, ok ? 'APPROVED' : 'CHANGES NEEDED');
              if (ok || round === 2) { put(e, t, { state: 'done', review: { ...t.review, verdict: end }, reason: ok ? null : 'The reviewer did not approve this, also after 2 returns.' }); break; }
              put(e, t, { state: 'running', review: { ...t.review, round: round + 1, verdict: 'changes' } });
            }
          }
          done(ts[3]);
        } else {
          const at = Date.now() + 3600_000;
          const why = `ChatGPT has reached its plan limit. It resets at ${new Date(at).toISOString()}.`;
          work(e, ts[1], 'Half of it', { status: 'limit', note: why });
          put(e, ts[1], { state: 'limit', reason: why, resetsAt: at });
          put(e, ts[2], { state: 'blocked', reason: `It needs "${ts[1].title}", which did not finish.` });
          work(e, ts[3], '', { status: 'failed', note: 'Claude failed: the program ended.' });
          put(e, ts[3], { state: 'failed', reason: 'Claude failed: the program ended.' });
          if (script === 'lead') e.leadLimit = `${e.conv.members[0].name} leads the team. Claude has reached its plan limit. It resets at ${new Date(at).toISOString()}.`;
        }
        m.finish('done', 'The team has worked on it.');
      }, 60);
      return true;
    },
    resume(e, body) {
      const no = (status, error, text) => ({ status, error, text });
      if (typeof body.group !== 'string') return no(400, 'bad_request', 'group must be the group of the unfinished work.');
      if (e.conv.busy) return no(409, 'busy', 'An answer is still running in this conversation.');
      const now = resumeOf(e);
      if (!now || now.group !== body.group) return no(409, 'stale', 'There is nothing to resume here any more: it is finished, or something was said since.');
      const open = e.tasks.filter((t) => t.group === now.group && t.state !== 'done');
      const moves = [];
      for (const [tid, mid] of Object.entries(body.members ?? {})) {
        const t = open.find((x) => x.id === tid);
        const m = e.conv.members.find((x) => x.id === mid);
        const reader = (x) => READS.includes(x?.role);
        if (!t || !m || (m.id !== t.member && (m === e.conv.members[0] || m.id === t.review?.by || (reader(m) && !reader(e.conv.members.find((x) => x.id === t.member)))))) {
          return no(400, 'bad_member', 'That member cannot take this task.');
        }
        moves.push([t, m]);
      }
      const orphan = open.some((t) => !moves.some(([x]) => x === t) && !e.conv.members.some((m) => m.id === t.member));
      if (e.leadLimit || orphan) return no(409, 'cannot_resume', now.reason);
      for (const [t, m] of moves) if (t.member !== m.id) put(e, t, { member: m.id, state: 'interrupted', reason: `User gave this to ${m.name}.`, resetsAt: null });
      const l = lead(e, now.group);
      setTimeout(() => {
        for (const t of open) {
          if (l.status !== 'running') return;
          work(e, t, `${t.title}: done now.`, { changed: ['page.html'] });
          put(e, t, { state: 'done', reason: null, resetsAt: null, ...(t.review ? { review: { ...t.review, verdict: 'approved' } } : {}) });
        }
        l.finish('done', 'All of it is done now.');
      }, 60);
      return { message: l };
    },
  };
}
