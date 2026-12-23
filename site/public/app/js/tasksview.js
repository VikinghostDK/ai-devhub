// The team's tasks in the conversation: the list in the lead's answer, the bar that offers to go on with
// what is unfinished, and the dialog to hand a task to somebody else. Rules and sentences: /js/teamwork.js.

const query = new URL(import.meta.url).search;
const rules = await import('../../js/teamwork.js' + query);
const PROVIDERS = ['claude', 'chatgpt', 'gemini'];
const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
// How a state looks; its words always say the same.
const LOOK = { waiting: 'queued', queued: 'queued', running: 'running', reviewing: 'running', done: 'done', blocked: 'blocked' };
const SYMBOL = { waiting: 'clock', queued: 'clock', reviewing: 'search', done: 'check', blocked: 'blocked', signed_out: 'lock', stopped: 'stop' };

/** page: openTask(task), canOpen(task), waiting() (ids of messages with a pending decision), memberOf(id) */
export default function tasksView(ctx, page) {
  const { h, icon, fill, mark } = ctx.dom;
  const { client } = ctx;
  const lists = new Map();       // group -> { root, head, list, rows }

  function badge(task, tasks) {
    const asking = task.messageIds.some((id) => page.waiting().has(id));
    const words = rules.stateText(task, tasks, { asking });
    const withheld = task.state === 'done' && !rules.approved(task);
    const look = asking ? 'waiting' : withheld ? 'withheld' : LOOK[task.state] || 'trouble';
    const symbol = asking || withheld ? 'alert' : SYMBOL[task.state] || 'alert';
    return { words, look, node: () => h('span', { class: 'teamStatus', 'data-state': look },
      task.state === 'running' && !asking ? h('i') : icon(symbol, 13), h('span', { text: words })) };
  }

  function row(block, task, tasks, number) {
    if (!block.rows.has(task.id)) {
      const button = h('button', { type: 'button', onclick: () => { if (page.canOpen(row.task)) page.openTask(row.task); } });
      const row = { button, node: h('li', {}, button) };
      block.rows.set(task.id, row);
    }
    const r = block.rows.get(task.id);
    r.task = task;
    const { name, provider } = page.memberOf(task);
    const state = badge(task, tasks), open = page.canOpen(task);
    const back = rules.returned(task), reason = rules.reasonText(task);
    const key = JSON.stringify([number, task.title, name, provider, state.words, state.look, back, reason, open]);
    if (r.key === key) return r.node;
    r.key = key;
    r.button.setAttribute('aria-disabled', String(!open));
    r.button.title = open ? 'Open the work of ' + name : '';
    fill(r.button, h('span', { class: 'taskNumber', text: number }), h('strong', { class: 'taskName', text: task.title }),
      h('span', { class: 'taskWho' }, provider && mark(PROVIDERS.indexOf(provider)), h('span', { class: 'cut', text: name }),
        back && h('span', { class: 'taskBack' }, icon('restore', 12), back)),
      state.node(), reason && h('span', { class: 'taskReason', text: reason }), open && icon('right', 14));
    return r.node;
  }

  /** The list of one group. The button of a task stays the same node, so focus survives every change. */
  function list(group, tasks, latest) {
    if (!lists.has(group)) {
      const head = h('summary'), body = h('ol', { class: 'taskList' });
      lists.set(group, { root: h('details', { class: 'taskSummary plan', open: latest }, head, body), head, body, rows: new Map() });
    }
    const block = lists.get(group);
    if (block.latest && !latest && !block.root.contains(document.activeElement)) block.root.open = false;
    block.latest = latest;
    const done = tasks.filter((t) => !rules.isOpen(t)).length, look = tasks.some(rules.needsAttention);
    const key = [tasks.length, done, look].join('/');
    if (block.key !== key) {
      block.key = key;
      fill(block.head, icon('people', 17), h('strong', { text: 'Team tasks' }),
        look && h('span', { class: 'bad', text: 'Check results' }),
        h('span', { class: 'taskCount', text: done + ' of ' + tasks.length + ' done' }), icon('down', 15));
    }
    page.reconcile(block.body, tasks.map((t, i) => row(block, t, tasks, i + 1)));
    return block.root;
  }

  // ---- Resume ---------------------------------------------------------------------------------
  let bar = null, editor = null;
  const kept = new Map();        // conversation and group -> the choices of a refused request

  function offer() {
    const cur = client.state.current, resume = rules.resumeOffer(cur);
    if (!resume) return null;
    const conv = cur.conversation, tasks = cur.team.tasks.filter((t) => t.group === resume.group);
    return { id: [client.state.category, conv.id, resume.group].join(':'), resume, tasks, open: tasks.filter(rules.isOpen),
      context: { members: conv.members || [], messages: cur.messages, tasks: cur.team.tasks, providers: client.state.providers || [], roleOf: ctx.team.roleOf } };
  }

  function drawBar(o) {
    if (!bar) {
      const text = h('strong'), why = h('p', { id: 'resumeWhy' }), error = h('p', { class: 'resumeError', role: 'alert' });
      const go = h('button', { type: 'button', class: 'primary', onclick: async () => {
        const now = offer();
        if (!now || client.resuming() || rules.blockedReason(now.resume, now.open, now.context)) return;
        error.textContent = '';
        const focused = document.activeElement === go;
        const r = await client.resume(now.resume.group);
        if (r?.error) error.textContent = rules.refusalText(r.error);
        else if (r && focused) ctx.focusComposer();
      } });
      const change = h('button', { type: 'button', class: 'secondary', 'aria-haspopup': 'dialog', onclick: () => handOver() },
        icon('people', 16), 'Change who does it');
      bar = { text, why, error, go, change, root: h('section', { class: 'resumeBar', 'aria-label': 'Unfinished team tasks' },
        icon('restore', 18), h('div', { class: 'resumeText' }, text, why, error), h('div', { class: 'resumeActions' }, change, go)) };
    }
    if (bar.id !== o.id) { bar.id = o.id; bar.key = ''; bar.error.textContent = ''; }
    const reason = rules.blockedReason(o.resume, o.open, o.context), sending = client.resuming();
    const count = o.open.length || o.resume.open;
    const key = JSON.stringify([count, o.tasks.length, reason, sending]);
    if (bar.key !== key) {
      bar.key = key;
      bar.text.textContent = rules.openText(count, o.tasks.length);
      bar.why.textContent = reason;
      bar.why.hidden = !reason;
      bar.go.textContent = sending ? 'Resuming…' : 'Resume team';
      bar.go.disabled = !!reason;
      // While a request runs both buttons keep their focus, but do nothing.
      bar.go.setAttribute('aria-disabled', String(sending));
      bar.change.setAttribute('aria-disabled', String(sending));
      if (reason) bar.go.setAttribute('aria-describedby', 'resumeWhy'); else bar.go.removeAttribute('aria-describedby');
      bar.change.hidden = !o.open.length || !o.context.members.length;
    }
    return bar.root;
  }

  function handOver() {
    const o = offer();
    if (!o || client.resuming()) return;
    const choices = { ...kept.get(o.id) };
    const why = h('p', { class: 'handWhy', role: 'status' });
    const rows = o.open.map((task) => {
      const id = 'hand-' + task.id, note = h('small', { id: id + '-note', class: 'handNote' });
      const options = rules.candidates(task, o.context), here = options.some((c) => c.member.id === task.member);
      const select = h('select', { id, 'aria-describedby': note.id, onchange: () => { choices[task.id] = select.value; paint(); } },
        !here && h('option', { value: '', text: 'Choose a member' }),
        options.map((c) => h('option', { value: c.member.id, disabled: !!c.refused,
          text: [c.member.name, NAMES[c.member.provider], c.note].filter(Boolean).join(' · ') })));
      if (options.find((c) => c.member.id === choices[task.id])?.refused) delete choices[task.id];
      select.value = choices[task.id] || (here ? task.member : '');
      const paint = () => {
        const c = options.find((x) => x.member.id === select.value);
        note.textContent = !c ? 'The member who had this task is no longer in the team.' : c.hint;
        editor?.refresh();
      };
      return { paint, node: h('div', { class: 'handRow' }, h('label', { for: id }, h('span', { class: 'taskNumber', text: o.tasks.indexOf(task) + 1 }), h('span', { text: task.title })),
        select, note) };
    });
    ctx.ui.form('Change who does it', h('div', { class: 'handOver' },
      h('p', { text: 'Choose who goes on with each task. Nothing starts before you choose Resume team.' }), rows.map((r) => r.node), why),
    'Resume team', async () => {
      const now = offer();
      if (!now || now.id !== o.id) return 'There is nothing left to resume here.';
      kept.set(o.id, { ...choices });
      const r = await client.resume(now.resume.group, rules.handovers(now.open, choices));
      if (r?.error) return rules.refusalText(r.error);
      if (r) { kept.delete(o.id); setTimeout(() => ctx.focusComposer()); }
    });
    const root = ctx.ui.promptBox.querySelector('.handOver');
    const submit = ctx.ui.promptBox.querySelector('[type=submit]');
    editor = { id: o.id, root, refresh() {
      const now = offer();
      if (!now || client.resuming()) return;
      const reason = rules.blockedReason(now.resume, now.open, now.context, choices);
      if (why.textContent !== reason) why.textContent = reason;
      submit.disabled = !!reason;
    } };
    rows.forEach((r) => r.paint());
  }

  /** Called with every draw: a dialog whose offer is gone (resumed elsewhere, another conversation) closes. */
  function refresh() {
    if (!editor) return;
    if (!editor.root.isConnected || !ctx.ui.promptBox.open) { editor = null; return; }
    if (client.resuming()) return;
    if (offer()?.id === editor.id) editor.refresh();
    else { editor = null; ctx.ui.promptBox.close(); }
  }

  return { list, refresh, reset() { lists.clear(); },
    groups: (cur) => rules.byGroup(cur?.team?.tasks),
    /** The bar for the end of the conversation, or null. */
    bar() { const o = offer(); return o ? drawBar(o) : null; } };
}
