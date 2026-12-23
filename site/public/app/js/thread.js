// The conversation: messages as the design's speaker blocks, model answers through client.js's safe
// markdown renderer dressed in the design's styles (code blocks with a copy button), tool runs,
// approvals as the design's command cards, generated images, and the notes on a message.
// Drawing is incremental: unchanged messages keep their nodes, a streaming answer is redrawn at most a
// few times a second, and the reader's scroll position is kept unless they were at the bottom.

const query = new URL(import.meta.url).search;
const [{ h: element, fill }, { default: tasksView }, { localTimes }] = await Promise.all([import('./dom.js' + query), import('./tasksview.js' + query), import('../../js/teamwork.js' + query)]);

export const SPEAKER = { claude: 0, chatgpt: 1, gemini: 2, user: 3 };
export const NAMES = ['Claude', 'ChatGPT', 'Gemini', 'You'];
const KIND = { command: 'Command', edit: 'Edit', read: 'Read', search: 'Search', web: 'Web', mcp: 'MCP', image: 'Image', other: '' };
const VERB = { command: 'run', edit: 'edit', read: 'read', search: 'search', web: 'open', mcp: 'use', image: 'make', other: 'use' };
const LANG = {
  js: 'JavaScript', javascript: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TypeScript',
  py: 'Python', python: 'Python', sh: 'Shell', bash: 'Shell', zsh: 'Shell', shell: 'Shell', console: 'Shell', ps1: 'PowerShell', powershell: 'PowerShell',
  php: 'PHP', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI', html: 'HTML', xml: 'XML', svg: 'SVG', css: 'CSS', scss: 'SCSS',
  sql: 'SQL', go: 'Go', rust: 'Rust', rs: 'Rust', java: 'Java', kotlin: 'Kotlin', c: 'C', cpp: 'C++', 'c++': 'C++', cs: 'C#', csharp: 'C#',
  rb: 'Ruby', ruby: 'Ruby', lua: 'Lua', diff: 'Diff', patch: 'Diff', md: 'Markdown', markdown: 'Markdown', dockerfile: 'Dockerfile', nginx: 'nginx', text: 'Text', txt: 'Text',
};
const STATUS_NOTE = { stopped: 'Stopped', interrupted: 'Interrupted', limit: 'Plan limit reached', signed_out: 'Signed out', failed: 'Failed', queued: 'Queued', timeout: 'Timed out', timed_out: 'Timed out' };
const DECIDED = { allowed: 'Allowed', refused: 'Refused', expired: 'Stopped' };

// The design's syntax colouring: keywords in <strong>, strings in <em>, as text nodes only.
const WORDS = /("[^"\n]*"|'[^'\n]*')|\b(function|return|const|new|await|if|let|import|from|export|true|false)\b/g;
export function highlight(el, text) {
  if (text.length > 400000) { el.textContent = text; return el; }   // very long code stays plain
  const out = [];
  let last = 0;
  for (const m of text.matchAll(WORDS)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(element(m[1] ? 'em' : 'strong', { text: m[0] }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  fill(el, out);
  return el;
}

export default function thread(ctx) {
  const { h, icon, $, clock, append, mark, astra } = ctx.dom;
  const { client, renderMarkdown, isInlineImage } = ctx;
  const el = $('#thread'), scroll = $('#scroll');
  const drawn = new Map();       // message id -> { key, node, at, status }
  const rounds = new Map();      // stable controls and scroll containers for each round
  let shownFor = null;           // conversation id on screen
  let later = null;

  // ---- One message ---------------------------------------------------------------------------
  function codeBlock(pre) {
    const code = pre.querySelector('code');
    const text = code ? code.textContent : pre.textContent;
    const lang = code && code.dataset.lang ? code.dataset.lang : '';
    const label = LANG[lang.toLowerCase()] || lang || 'Code';
    const body = h('pre', { tabindex: '0' }, highlight(h('code'), text));
    const copy = h('button', { class: 'copyCode', 'aria-label': 'Copy code', title: 'Copy code' }, icon('copy', 16));
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); copy.replaceChildren(icon('check', 16)); }
      catch {
        const r = document.createRange();
        r.selectNodeContents(body);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        copy.textContent = 'Press Ctrl+C';
      }
    });
    return h('div', { class: 'code' }, h('div', {}, label, copy), body);
  }

  function markdownCopy(text) {
    const frag = renderMarkdown(text);
    for (const pre of [...frag.querySelectorAll('pre')]) pre.replaceWith(codeBlock(pre));
    return frag;
  }

  // Where a command runs is read from its text, so it is only a hint: the command itself,
  // shown whole below, is what the owner decides on.
  function target(a, conv) {
    const names = (conv && conv.servers) || [];
    const t = String(a.title || '') + ' ' + String(a.detail || '');
    if (!/\b(ssh|scp|rsync|sftp)\b/.test(t)) return { label: 'Workspace sandbox', server: false };
    const sv = names.find((n) => t.split(/[\s@:/]+/).includes(n));
    const server = sv && client.state.servers.find((s) => s.name === sv);
    return server ? { label: server.name + ' · ' + ctx.address(server) + ctx.via(server), server: true } : { label: 'Unknown destination', server: true };
  }
  const HINT = 'Estimated from the command. Check where it runs before allowing it.';

  function commandCard(a, conv, speaker) {
    const where = target(a, conv);
    const whole = String(a.detail || a.title || '');
    const summary = String(a.title || whole);
    const member = (teamView && members.get(a.member)?.name) || ctx.team.memberName(a.member, conv) || speaker;
    const who = member || NAMES[SPEAKER[a.provider]] || a.provider;
    if (a.state !== 'pending') {
      const line = h('div', { role: 'status', class: 'decided', text: (member ? member + ' · ' : '') + `${DECIDED[a.state] || 'Stopped'} · Likely target · ${where.label} · ${summary}` });
      return whole !== summary ? [line, h('details', {}, h('summary', { text: 'Command' }), h('pre', { class: 'remoteOutput', tabindex: '0', text: whole }))] : line;
    }
    // A short one-line command stays inline as in the design; anything else is shown whole, word for word,
    // in a block that keeps line breaks and scrolls. Nothing is ever cut.
    const inline = whole === summary && !/[\r\n]/.test(whole) && whole.length <= 60;
    return h('div', { class: 'request' },
      h('div', { class: 'requestInfo' }, icon(where.server ? 'server' : 'tool', 19),
        h('span', {}, h('strong', { text: inline ? `${who} wants to ${VERB[a.kind] || 'run'}` : `${who} requests approval` }),
          inline ? [' ', h('code', { text: whole })] : whole !== summary ? [' · ', summary] : null,
          h('small', { title: HINT }, 'Likely target · ', where.label))),
      inline ? null : h('pre', { class: 'remoteOutput', tabindex: '0', 'aria-label': 'The whole command', text: whole }),
      h('div', {}, h('button', { 'data-vote': 'refuse', 'data-id': a.id, text: 'Refuse' }), h('button', { 'data-vote': 'allow', 'data-id': a.id, text: 'Allow' })));
  }

  function toolRun(t) {
    const kind = KIND[t.kind] ?? '';
    const state = t.status === 'running' ? 'Running' : t.status === 'failed' ? 'Failed' : t.status === 'refused' ? 'Refused' : '';
    const title = t.title || kind || 'Tool';
    const line = [title, kind && kind !== title ? ' · ' + kind : null,
      state && h('b', { class: state === 'Running' ? 'accent' : 'bad', text: ' · ' + state })];
    if (!t.output) return h('div', { class: 'activity muted' }, icon('tool', 15), h('span', {}, line));
    return h('details', { 'data-run': 'tool-' + t.id }, h('summary', {}, line),
      h('pre', { class: 'remoteOutput', tabindex: '0', 'aria-label': 'Output for ' + title, text: t.output }));
  }

  // Only authenticated file URLs for raster files, never a URL from a message.
  function picture(f, draft = false) {
    const url = client.fileUrl(f.id);
    const img = h('img', { alt: '', decoding: 'async', loading: draft ? 'eager' : 'lazy',
      width: f.width, height: f.height, onerror() {
        button.replaceWith(h('a', { class: 'missingPicture', href: url, download: f.name,
          title: 'Preview unavailable. Download ' + f.name }, icon('download', 16), f.name));
      } });
    const button = h('button', { type: 'button', class: 'chatPicture', 'aria-label': 'View ' + f.name,
      'aria-haspopup': 'dialog', title: f.name, 'data-image': url, 'data-name': f.name }, img,
      !draft && h('span', {}, icon('zoom', 16)));
    img.src = url;
    return button;
  }

  function fileView(f, conv) {
    const url = client.fileUrl(f.id);
    if (isInlineImage(f)) {
      // The space is reserved before the image arrives: from the file's own size, else from the last view.
      const size = f.width && f.height ? [f.width, f.height] : ctx.imageSize(url) || [null, null];
      return [h('figure', { class: 'generated' }, h('button', { class: 'art', 'aria-label': 'View ' + f.name, 'data-image': url, 'data-name': f.name },
        h('img', { src: url, alt: f.name, decoding: 'async', width: size[0], height: size[1] }), h('span', {}, icon('zoom', 16)))),
        h('p', { class: 'notice', text: 'Saved ' + f.name + ' in ' + ctx.folderName(conv) })];
    }
    return h('p', { class: 'notice' }, h('a', { href: url, download: f.name, text: f.name }), ' · ' + ctx.dom.bytes(f.size));
  }

  function userCopy(m) {
    const parts = [];
    const called = m.text.match(/^\/([^\s/]+)(?:\s|$)/);
    const sk = called && ctx.skillsState().skills.find((s) => s.name.toLowerCase() === called[1].toLowerCase());
    if (sk) parts.push(h('div', { class: 'skillUsed' }, icon('skill', 16), 'Called /' + sk.name));
    m.text.split('\n').forEach((line, i) => { if (i) parts.push(h('br')); parts.push(line); });
    const files = m.files.filter(f => !isInlineImage(f));
    if (files.length) parts.push(' ' + files.map(f => f.name).join(', '));
    return parts;
  }

  // An answer's text, with the person's messages at the places where the AI read them.
  const addedTo = (m) => client.state.current.messages.filter((x) => x.into?.messageId === m.id);
  function answerText(m, conv) {
    const parts = [];
    let from = 0;
    for (const x of addedTo(m)) {
      if (m.text.slice(from, x.into.at).trim()) parts.push(markdownCopy(m.text.slice(from, x.into.at)));
      parts.push(messageNode(x, conv, []));
      from = x.into.at;
    }
    if (m.text.slice(from).trim()) parts.push(markdownCopy(m.text.slice(from)));
    return parts;
  }

  function messageNode(m, conv, approvals, role, speaker) {
    const i = SPEAKER[m.author] ?? 0;
    const active = approvals.some((a) => a.state === 'pending') ? 'waiting' : m.status === 'running' ? 'working' : null;
    const by = h('div', { class: 'by' }, h('b', { text: speaker || NAMES[i] || m.author }),
      role && h('span', { class: 'messageRole', text: role }),
      active && h('span', { class: 'writing', role: 'img', 'aria-label': active === 'waiting' ? 'Needs approval' : 'Working' }, astra(active)),
      h('small', { text: i === 3 ? '' : [speaker && NAMES[i], ctx.modelName(m.author, m.model)].filter(Boolean).join(' · ') }),
      h('time', { datetime: new Date(m.createdAt).toISOString(), text: clock(m.createdAt) }));
    const copy = h('div', { class: 'copy' });
    if (i === 3) append(copy, userCopy(m));
    else {
      // A tool that went through an approval is shown by its card, not twice.
      const asked = new Set(approvals.flatMap((a) => [a.id, 'title:' + a.title]));
      const log = teamView && m.member ? h('div', { class: 'memberLog' }) : copy;
      if (m.thinking) log.append(h('details', { 'data-run': 'thinking' }, h('summary', { text: 'Thinking' }),
        h('pre', { class: 'remoteOutput', tabindex: '0', 'aria-label': 'Thinking', text: m.thinking })));
      for (const t of m.tools) if (!asked.has(t.id) && !asked.has('title:' + t.title)) log.append(toolRun(t));
      const inline = approvals.filter(a => a.state !== 'pending' || (!teamView && !['separate', 'advice', 'work'].includes(m.part)));
      if (log !== copy) {
        if (inline.length) log.append(h('div', { class: 'approval' }, inline.map(a => commandCard(a, conv, speaker))));
        if (log.childNodes.length) {
          const ongoing = m.tools.findLast(t => t.status === 'running');
          const failed = m.tools.filter(t => t.status === 'failed' || t.status === 'refused').length;
          const count = m.tools.length;
          copy.append(h('details', { class: 'memberActivity', 'data-run': 'activity' },
            h('summary', {}, icon('tool', 14), 'Activity', count > 0 && h('span', { text: count + (count === 1 ? ' tool' : ' tools') }),
              failed > 0 && h('span', { class: 'bad', text: failed + ' failed or refused' }),
              ongoing && h('span', { class: 'cut', text: ongoing.title }), icon('down', 14)), log));
        }
      }
      copy.append(...answerText(m, conv));
      for (const f of m.files) append(copy, [fileView(f, conv)]);
      // Pending decisions in a folded reply stay outside its disclosure.
      if (log === copy && inline.length) copy.append(h('div', { class: 'approval' }, inline.map(a => commandCard(a, conv, speaker))));
    }
    const status = m.part === 'work' && m.status === 'limit' ? 'Limit reached' : STATUS_NOTE[m.status];
    const symbol = { queued: 'clock', stopped: 'stop', signed_out: 'lock', failed: 'alert', interrupted: 'alert', limit: 'alert' }[m.status];
    if ((status && m.part !== 'work') || m.note) copy.append(h('div', { class: 'messageNote', role: 'status', 'data-state': m.status },
      icon(symbol || 'info', 16), h('span', {}, status && h('strong', { text: status }),
        m.note && m.note !== status ? h('span', { text: localTimes(m.note) }) : null)));
    if (m.part === 'work') {
      const from = (teamView && members.get(m.assignedBy)?.name) || ctx.team.memberName(m.assignedBy, conv) || 'Lead';
      const job = ctx.team.roleOf(m.role);
      const lengthy = teamView && (m.task?.length > 220 || m.task?.split('\n').length > 3);
      const state = active === 'waiting' ? 'Needs approval' : active ? 'Working' : status || 'Done';
      const indicator = active ? astra(active) : icon(m.status === 'queued' ? 'clock' : status ? 'alert' : 'check', 15);
      const label = h('summary', {},
        h('span', { class: 'handoff' }, from, icon('arrow', 15), mark(i), h('strong', { text: speaker || NAMES[i] }),
          h('span', { class: 'replyState', role: 'status' }, indicator, state), icon('down', 15)),
        h('span', { class: 'assignmentTask', text: lengthy ? short(m.task).slice(0, 170) + '…' : m.task }),
        h('span', { class: 'workMeta' }, [role !== speaker && role, NAMES[i], ctx.modelName(m.author, m.model),
          job && (job.writes ? 'Can write' : 'Read only'), clock(m.createdAt)].filter(Boolean).join(' · ')));
      if (!copy.childNodes.length) copy.append(h('p', { class: 'notice', text: m.status === 'queued' ?
        'Waiting for an available slot. Only one member can write at a time.' : active ? 'Waiting for output…' : 'No text returned.' }));
      if (lengthy) copy.prepend(h('details', { 'data-run': 'instructions', class: 'fullTask' },
        h('summary', { text: 'Full instructions' }), h('div', { text: m.task })));
      if (m.changed?.length) copy.append(h('div', { class: 'workMeta' },
        h('strong', { text: 'Changed files' }), m.changed.map(path => h('div', { text: path }))));
      return h('article', { class: 'assignment', 'data-id': m.id, 'data-part': 'work' },
        h('details', { 'data-run': 'assignment', open: teamView || m.status === 'running' }, label, copy),
        !teamView && approvals.filter(a => a.state === 'pending').map(a => commandCard(a, conv, speaker)),
        ctx.changes?.row(m.id));
    }
    const attrs = { class: 'speaker s' + i, 'data-id': m.id, 'data-part': m.part };
    if (i === 3) {
      const photos = m.files.filter(isInlineImage);
      return h('article', attrs,
        photos.length > 0 && h('div', { class: 'sentPictures' }, photos.map(f => picture(f))),
        h('div', { class: 'userBubble' }, by, copy));
    }
    return h('article', attrs, by, copy, ctx.changes?.row(m.id));
  }

  const keyOf = (m, approvals, servers) => [m.part, m.group, m.author, m.status, m.text.length, m.thinking.length, m.model, m.note, JSON.stringify(m.files),
    m.member, m.role, m.task, m.assignedBy, m.changed?.length, m.tools.map((t) => t.id + t.status + (t.output || '').length).join(','), addedTo(m).map((x) => x.id).join(','), approvals.map((a) => a.id + a.state + a.member).join(','), servers].join('|');

  // ---- The whole thread --------------------------------------------------------------------------
  // Insert only what changed. Replacing the whole list would dismiss keyboard focus
  // and reset scroll positions when a new adviser or the merged answer arrives.
  function reconcile(parent, nodes) {
    nodes.forEach((node, i) => {
      if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
    });
    while (parent.children.length > nodes.length) parent.lastElementChild.remove();
  }

  let serial = 0;
  function fold(group, messages, byMessage, conv) {
    const compare = messages[0].part === 'separate';
    if (!rounds.has(group)) {
      const choices = h('div', { class: 'replyChoices' });
      const panels = h('div');
      const requests = h('div');
      const heading = h('h2', {}, icon(compare ? 'compare' : 'advice', 17), compare ? 'Independent answers' : 'Advice',
        !compare && h('small', {}, icon('lock', 13), 'Read only'));
      const root = h('section', { class: compare ? 'originals' : 'consults', 'aria-label': compare ? 'Independent answers' : 'Advice' },
        heading, choices, panels, requests);
      rounds.set(group, { root, choices, panels, requests, entries: new Map() });
    }
    const round = rounds.get(group);
    const pending = [];
    const entries = messages.map((m) => {
      const name = NAMES[SPEAKER[m.author]] || m.author;
      const approvals = (byMessage.get(m.id) || []).filter((a) => a.state === 'pending');
      if (!teamView) pending.push(...approvals);
      if (!round.entries.has(m.id)) {
        const id = 'reply-' + ++serial;
        const toggle = h('button', { type: 'button', 'aria-expanded': 'false', 'aria-controls': id });
        const panel = h('div', { class: 'replyPane', id, role: 'region', 'aria-label': name + (compare ? ' answer' : ' advice'), tabIndex: 0, hidden: true });
        const wrap = h('div', { class: 'consult' });
        if (!compare) wrap.append(toggle, panel);
        toggle.onclick = () => {
          stuck = false;
          const expand = panel.hidden;
          if (compare) for (const other of round.entries.values()) {
            other.panel.hidden = true;
            other.toggle.setAttribute('aria-expanded', 'false');
          }
          panel.hidden = !expand;
          toggle.setAttribute('aria-expanded', String(expand));
          if (expand) {
            const bounds = scroll.getBoundingClientRect();
            const overflow = panel.getBoundingClientRect().bottom - bounds.bottom;
            if (overflow > 0) scroll.scrollTop += Math.max(0, Math.min(overflow + 12, toggle.getBoundingClientRect().top - bounds.top - 10));
          }
        };
        round.entries.set(m.id, { toggle, panel, wrap });
      }
      const entry = round.entries.get(m.id);
      const { toggle, panel } = entry;
      const status = approvals.length ? 'Needs approval' : m.status === 'running' ? 'Working' : STATUS_NOTE[m.status] || 'Answered';
      const key = JSON.stringify([name, status, m.askedBy, m.question]);
      if (entry.key !== key) {
        entry.key = key;
        const from = NAMES[SPEAKER[m.askedBy]] || m.askedBy || 'Lead';
        const state = h('small', { class: 'replyState' },
          approvals.length ? astra('waiting') : m.status === 'running' ? astra() :
            icon(m.status === 'queued' ? 'clock' : STATUS_NOTE[m.status] ? 'alert' : 'check', 14), status);
        fill(toggle, mark(SPEAKER[m.author]), h('strong', { text: compare ? name : from + ' asked ' + name }),
          state, icon('down', 15), !compare && m.question && h('span', { class: 'question', text: m.question }));
      }
      reconcile(panel, [drawn.get(m.id).node]);
      return entry;
    });
    reconcile(round.choices, entries.map((e) => compare ? e.toggle : e.wrap));
    if (compare) reconcile(round.panels, entries.map((e) => e.panel));
    const key = JSON.stringify([pending, conv.servers]);
    if (round.pending !== key) {
      round.pending = key;
      fill(round.requests, pending.map((a) => commandCard(a, conv)));
    }
    return round.root;
  }

  // Classify by historical message metadata, even after the composer changes mode.
  function groupOf(m) { return m.group ?? m.id; }
  function grouped(messages, byMessage, conv, groups) {
    const list = [];
    const seen = new Set(), tasks = new Set();
    // A plan stands in the lead's newest answer of its group: after a resume it moves to where the work goes on.
    const plans = teamView ? tasksPart.groups(client.state.current) : new Map();
    const places = new Map(), order = new Set();
    for (const m of messages) {
      const group = groupOf(m);
      if (m.author === 'user' || !(plans.has(group) || batches.has(group))) continue;
      order.add(group);
      if (plans.has(group) && (m.part !== 'work' || !places.has(group))) places.set(group, m);
    }
    const latest = [...order].at(-1);
    for (const m of messages) {
      const group = groupOf(m);
      if (!selected && places.get(group) === m) { tasks.add(group); list.push(tasksPart.list(group, plans.get(group), group === latest)); }
      if (plans.has(group)) tasks.add(group);      // its work messages need no list of their own
      if (teamView && !selected && batches.has(group) && !tasks.has(group)) {
        tasks.add(group);
        list.push(batchNode(group, batches.get(group), group === latest));
      }
      if (!visible(m)) continue;
      if (m.author !== 'user' && groups.has(group) && !seen.has(group)) {
        seen.add(group);
        list.push(fold(group, groups.get(group), byMessage, conv));
      }
      if (m.author === 'user' || !['separate', 'advice'].includes(m.part)) list.push(drawn.get(m.id).node);
    }
    return list;
  }

  function atBottom() { return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 12; }

  // Team conversations keep one transcript. These views are projections by member id,
  // so two people sharing a provider, model or role still have separate histories.
  const chat = $('#chat');
  const chatButton = h('button', { type: 'button', class: 'teamHome', onclick: () => selectMember(null) },
    icon('chat', 17), h('span', {}, 'Chat', h('span', { class: 'homeExtra', text: ' overview' })));
  const roster = h('div', { class: 'teamRoster' });
  const count = h('span');
  const rail = h('section', { class: 'teamRail', hidden: true, 'aria-label': 'Team activity' },
    h('div', { class: 'railTitle' }, icon('people', 19), 'Team activity', count), chatButton, roster);
  rail.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const buttons = [...rail.querySelectorAll('button')];
    const index = buttons.indexOf(e.target);
    if (index < 0) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
      index + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1);
    buttons[(next + buttons.length) % buttons.length].focus();
  });
  scroll.before(rail);
  const focusLine = h('div', { class: 'teamFocus', hidden: true });
  el.before(focusLine);
  const summaries = new Map(), cards = new Map(), positions = new Map(), decisions = new Map();
  let selected = null, teamView = false, focusKey = '', lastPrompt = null;
  let members = new Map(), batches = new Map(), waiting = new Set(), context = new Set();
  const statusOf = m => !m ? 'idle' : waiting.has(m.id) ? 'waiting' : m.status;
  const labelOf = state => ({ idle: 'Idle', running: 'Working', waiting: 'Approval', done: 'Done' })[state] || STATUS_NOTE[state] || state;
  const badge = state => h('span', { class: 'teamStatus', 'data-state': state },
    state === 'done' ? icon('check', 13) : state === 'queued' ? icon('clock', 13)
      : state === 'running' || state === 'idle' ? h('i') : icon('alert', 13), labelOf(state));
  const short = text => (text || '').slice(0, 250).trim().replace(/\s+/g, ' ');
  const taskTitle = m => short(m.task) || 'Assignment';
  const currentWork = (person) => {
    const ms = person.messages;
    return ms.find(m => waiting.has(m.id)) || ms.findLast(m => m.status === 'running') ||
      ms.findLast(m => m.status === 'queued') || (person.prompt === lastPrompt ? ms.at(-1) : null);
  };

  // Stored tasks (a runner that knows none sends none, and the lists come from the messages as before).
  const ownWork = (task) => client.state.current.messages.filter((m) => task.messageIds.includes(m.id) && members.has(m.member));
  const tasksPart = tasksView(ctx, { reconcile,
    waiting: () => waiting,
    canOpen: (task) => members.has(task.member) || ownWork(task).length > 0,
    memberOf: (task) => { const m = members.get(task.member); return { name: m?.name || 'Former member', provider: m?.provider }; },
    openTask(task) {
      const work = ownWork(task), own = work.findLast((m) => m.member === task.member);
      if (own || !members.has(task.member)) selectMember((own || work.at(-1)).member, (own || work.at(-1)).id);
      else selectMember(task.member);
    } });

  function selectMember(id, task) {
    if (!teamView || (id && !members.has(id))) return;
    if (selected === id && !task) return;
    if (selected !== id) positions.set(selected, { top: scroll.scrollTop, stuck });
    selected = id;
    const pos = positions.get(id);
    stuck = pos?.stuck ?? true;
    draw(true);
    if (!stuck && pos) scroll.scrollTop = pos.top;
    const button = id ? cards.get(id)?.node : chatButton;
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!pos && id && !task) {
      const current = currentWork(members.get(id)) || members.get(id).messages.at(-1);
      if (current && !['running', 'queued'].includes(current.status)) {
        const node = drawn.get(current.id)?.node;
        if (node) {
          stuck = false;
          node.scrollIntoView({ block: 'start' });
          stuck = atBottom();
        }
      }
    }
    if (task) {
      const row = drawn.get(task)?.node;
      const body = row?.querySelector('[data-run=assignment]');
      if (body) {
        body.open = true;
        stuck = false;
        row.scrollIntoView({ block: 'start' });
        body.querySelector('summary')?.focus({ preventScroll: true });
        stuck = atBottom();
      }
    }
    if (id && members.get(id)?.messages.some(m => waiting.has(m.id))) reviewPending(id);
  }

  function rosterButton(person, lead) {
    const { id, name, role, provider, messages } = person;
    if (!cards.has(id)) cards.set(id, { node: h('button', { type: 'button', class: 'teamCard',
      'aria-controls': 'thread', onclick: () => selectMember(id) }) });
    const card = cards.get(id);
    const m = currentWork(person);
    const state = statusOf(m);
    const job = ctx.team.roleOf(role)?.title || role;
    const sub = [lead && name !== 'Lead' ? 'Lead' : job !== name && job, NAMES[SPEAKER[provider]]].filter(Boolean).join(' · ');
    const tool = m?.tools.findLast(t => t.status === 'running');
    const activity = state === 'waiting' ? 'Review the pending request' : short(tool?.title) || short(m?.task) ||
      (state === 'running' ? 'Preparing a response' : !m && messages.length ?
        messages.length + (messages.length === 1 ? ' earlier response' : ' earlier responses') : '');
    const key = JSON.stringify([name, provider, sub, state, activity, messages.length]);
    if (card.key !== key) {
      card.key = key;
      card.node.title = [name, sub, labelOf(state), activity].filter(Boolean).join(' · ');
      fill(card.node, h('span', { class: 'railMark' }, mark(SPEAKER[provider])),
        h('strong', { class: 'cut', text: name }), badge(state),
        h('small', { class: 'cut', text: sub }),
        activity && h('span', { class: 'railTask', text: activity }));
    }
    card.node.setAttribute('aria-pressed', String(selected === id));
    return card.node;
  }

  function prepareTeam(cur, fresh) {
    const c = cur?.conversation;
    const enabled = c?.mode === 'team' && !!cur.messages.length;
    if (fresh || teamView !== enabled) {
      selected = lastPrompt = null;
      summaries.clear(); tasksPart.reset(); cards.clear(); positions.clear(); decisions.clear();
      members.clear(); batches.clear(); context.clear(); focusKey = '';
      rail.hidden = focusLine.hidden = true;
      roster.replaceChildren();
      chat.classList.remove('hasTeamRail');
      scroll.setAttribute('aria-label', 'Conversation');
      stuck = true;
    }
    teamView = enabled;
    if (!enabled) return;
    rail.hidden = false;
    chat.classList.add('hasTeamRail');
    waiting = new Set(cur.approvals.filter(a => a.state === 'pending').map(a => a.messageId));
    members = new Map((c.members || []).map(p => [p.id, { ...p, messages: [] }]));
    batches = new Map();
    context = new Set();
    let prompt = null;
    for (const m of cur.messages) {
      if (m.author === 'user') { if (!m.into) prompt = m.id; continue; }
      if (!m.member) continue;
      if (!members.has(m.member)) members.set(m.member, { id: m.member, role: m.role, provider: m.author,
        name: drawn.get(m.id)?.speaker || ctx.team.roleOf(m.role)?.title || m.role || m.author, messages: [] });
      const person = members.get(m.member);
      person.messages.push(m);
      person.prompt = prompt;
      if (prompt && m.member === selected) context.add(prompt);
      if (m.part === 'work') {
        const batch = groupOf(m);
        if (!batches.has(batch)) batches.set(batch, []);
        batches.get(batch).push(m);
      }
    }
    // A new prompt returns to the shared conversation. Viewing a role never changes routing.
    if ((lastPrompt && prompt !== lastPrompt) || (selected && !members.has(selected))) {
      selected = null; stuck = true; positions.clear();
    }
    lastPrompt = prompt;
    const people = [...members.values()];
    const lead = c.members?.[0]?.id;
    const active = people.filter(p => statusOf(currentWork(p)) === 'running').length;
    const caption = active ? active + ' active' : people.length + (people.length === 1 ? ' member' : ' members');
    if (count.textContent !== caption) count.textContent = caption;
    chatButton.setAttribute('aria-pressed', String(!selected));
    reconcile(roster, people.map(person => rosterButton(person, person.id === lead)));
    const who = members.get(selected);
    focusLine.hidden = !who;
    if (who) {
      const key = JSON.stringify([who.id, who.name, who.messages.length, who.role, who.provider]);
      if (focusKey !== key) {
        focusKey = key;
        const job = ctx.team.roleOf(who.role)?.title;
        const info = [job && who.name !== job && job, NAMES[SPEAKER[who.provider]],
          who.messages.length + (who.messages.length === 1 ? ' response' : ' responses')].filter(Boolean).join(' · ');
        fill(focusLine, h('button', { type: 'button', onclick: () => selectMember(null), 'aria-label': 'Back to chat' },
          icon('back', 16), 'Chat'), mark(SPEAKER[who.provider]), h('strong', { class: 'cut', text: who.name }),
          h('span', { class: 'cut', text: info, title: info }));
      }
    }
    scroll.setAttribute('aria-label', who ? 'Activity for ' + who.name : 'Conversation');
  }

  function visible(m) {
    if (m.into && client.state.current.messages.some((x) => x.id === m.into.messageId)) return false;    // it stands in that answer
    if (!teamView) return true;
    if (!selected) return m.part !== 'work' || !m.member;
    return m.member === selected || context.has(m.id);
  }

  function batchNode(id, jobs, latest) {
    if (!summaries.has(id)) {
      const head = h('summary');
      const list = h('div');
      const root = h('details', { class: 'taskSummary', open: latest }, head, list);
      summaries.set(id, { root, head, list, buttons: new Map() });
    }
    const block = summaries.get(id);
    if (block.latest && !latest && !block.root.contains(document.activeElement)) block.root.open = false;
    block.latest = latest;
    const done = jobs.filter(m => m.status === 'done').length;
    const issues = jobs.some(m => !['running','queued','done'].includes(m.status));
    const key = [jobs.length, done, issues].join('/');
    if (block.key !== key) {
      block.key = key;
      fill(block.head, icon('people', 17), h('strong', { text: 'Team tasks' }),
        issues && h('span', { class: 'bad', text: 'Check results' }),
        h('span', { class: 'taskCount', text: done + ' of ' + jobs.length + ' done' }), icon('down', 15));
    }
    reconcile(block.list, jobs.map(m => {
      if (!block.buttons.has(m.id)) block.buttons.set(m.id, { node: h('button', { type: 'button',
        onclick: () => selectMember(m.member, m.id) }) });
      const row = block.buttons.get(m.id);
      const name = members.get(m.member).name, state = statusOf(m);
      const key = JSON.stringify([name, state, taskTitle(m)]);
      if (row.key !== key) {
        row.key = key;
        row.node.title = name + ' · ' + taskTitle(m);
        fill(row.node, mark(SPEAKER[m.author]), h('strong', { class: 'cut', text: name }),
          h('span', { class: 'cut taskTitle', text: taskTitle(m) }), badge(state), icon('right', 14));
      }
      return row.node;
    }));
    return block.root;
  }

  function appendTeamNotices(cur, nodes) {
    if (selected && !nodes.length) {
      nodes.push(h('p', { class: 'emptyMember', text: 'No work yet for ' + members.get(selected).name + '.' }));
    }
    // Every pending decision stays visible even when another member is selected.
    const pending = cur.approvals.filter(a => a.state === 'pending');
    const keep = new Set();
    for (const a of pending) {
      const key = JSON.stringify([a.id, a.title, a.detail, a.member, cur.conversation.servers]);
      keep.add(key);
      if (!decisions.has(key)) decisions.set(key, commandCard(a, cur.conversation, members.get(a.member)?.name));
      nodes.push(decisions.get(key));
    }
    for (const key of decisions.keys()) if (!keep.has(key)) decisions.delete(key);
  }

  function draw(force = false) {
    const cur = client.state.current;
    const convId = cur ? JSON.stringify([client.state.category, cur.conversation.id]) : null;
    const fresh = convId !== shownFor;
    if (fresh) { drawn.clear(); rounds.clear(); shownFor = convId; }
    if (fresh) { stuck = true; seenApprovals.clear(); }
    prepareTeam(cur, fresh);
    tasksPart.refresh();
    const stick = fresh || stuck || !!el.firstElementChild?.classList.contains('teamWelcome');
    if (!cur || (!cur.messages.length && !cur.approvals.some((a) => a.state === 'pending'))) {
      const s = client.state;
      const loading = s.busy.conversation || (!cur && !s.search && !s.archived && (s.busy.state || s.busy.list));
      const connect = !loading && s.providers.length && !s.providers.some(p => p.signedIn);
      const label = loading ? 'Loading conversation…' : connect ? 'Sign in to an AI' : 'What’s on your mind?';
      if (!loading && !connect && ctx.team.enabled()) {
        const key = JSON.stringify([ctx.team.members(), s.roles, s.providers.map(p => p.models)]);
        if (el.firstElementChild?.dataset.team !== key) {
          const intro = ctx.team.welcome();
          intro.dataset.team = key;
          el.replaceChildren(intro);
          scroll.scrollTop = 0;
          stuck = false;
        }
        return;
      }
      if (el.firstElementChild?.dataset.empty !== label) {
        drawn.clear();
        rounds.clear();
        el.replaceChildren(h('div', { class: loading ? 'empty loading' : 'empty', 'data-empty': label, role: 'status' },
          !loading && !connect && h('div', { class: 'voices' }, [0, 1, 2].map(ctx.dom.mark)), label,
          connect && h('p', { class: 'intro', text: 'Choose an account for this tab. Each tab has its own AI connections.' }),
          connect && h('div', { class: 'connectChoices' }, s.providers.map(p =>
            h('button', { class: 'secondary', 'aria-haspopup': 'dialog', onclick: () => ctx.connections.open(p.id) },
              mark(SPEAKER[p.id]), NAMES[SPEAKER[p.id]])))));
      }
      if (fresh) arrive();
      return;
    }
    const byMessage = new Map();
    for (const a of cur.approvals) { if (!byMessage.has(a.messageId)) byMessage.set(a.messageId, []); byMessage.get(a.messageId).push(a); }
    const servers = (cur.conversation.servers || []).join(',');
    const now = performance.now();
    let pending = false;
    const groups = new Map();
    for (const m of cur.messages) {
      if (m.author === 'user' || !['separate', 'advice'].includes(m.part)) continue;
      const group = groupOf(m);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(m);
    }
    cur.messages.forEach((m) => {
      if (!visible(m)) return;
      const approvals = byMessage.get(m.id) || [];
      const lead = m.part === 'lead' || (m.author !== 'user' && m.part !== 'advice' && groups.get(groupOf(m))?.[0].part === 'advice');
      const old = drawn.get(m.id);
      // Keep attribution stable when the next turn uses a different roster.
      const speaker = old?.speaker ?? (teamView && members.get(m.member)?.name || ctx.team.speaker(m, cur.conversation));
      const job = ctx.team.roleOf(m.role);
      let role = m.part === 'merged' ? 'Merged answer' : lead ? 'Lead' : '';
      if (m.part === 'work') role = job?.title || m.role;
      else if (speaker) {
        const leads = !m.member || m.member === cur.conversation.members?.[0]?.id;
        const title = leads ? 'Lead' : job?.title;
        role = old?.role ?? (title && title !== speaker ? title : '');
      }
      const key = keyOf(m, approvals, servers) + '|' + teamView + '|' + role + '|' + job?.writes + '|' + (ctx.changes?.key(m.id) || '');
      if (old && old.key === key) return;
      // A streaming answer is redrawn at most every 60 to 400 ms, more rarely the longer it is.
      if (old && !force && m.status === 'running' && old.status === 'running') {
        const wait = Math.min(400, Math.max(60, m.text.length / 1000));
        if (now - old.at < wait) { pending = true; return; }
      }
      const node = messageNode(m, cur.conversation, approvals, role, speaker);
      if (old) {
        const runs = [...node.querySelectorAll('[data-run]')];
        const restore = [];
        const vote = old.node.contains(document.activeElement) && document.activeElement.dataset.vote && document.activeElement.dataset;
        if (vote) restore.push(() => [...node.querySelectorAll('[data-vote]')].find(b =>
          b.dataset.id === vote.id && b.dataset.vote === vote.vote)?.focus({ preventScroll: true }));
        if (old.node.contains(document.activeElement) && document.activeElement.dataset.review) {
          restore.push(() => node.querySelector('[data-review]')?.focus({ preventScroll: true }));
        }
        for (const before of old.node.querySelectorAll('[data-run]')) {
          const after = runs.find((r) => r.dataset.run === before.dataset.run);
          if (!after) continue;
          if (!teamView && before.dataset.run === 'assignment' && old.status === 'queued' && m.status === 'running') continue;
          after.open = before.open;
          const top = before.lastElementChild.scrollTop;
          const focused = document.activeElement?.closest('[data-run]') === before && document.activeElement.tagName;
          restore.push(() => {
            after.lastElementChild.scrollTop = top;
            if (focused) after.querySelector(focused)?.focus({ preventScroll: true });
          });
        }
        if (old.node.isConnected) old.node.replaceWith(node);
        restore.forEach((f) => f());
      }
      drawn.set(m.id, { key, node, at: now, status: m.status, speaker, role });
    });
    const nodes = grouped(cur.messages, byMessage, cur.conversation, groups);
    const resume = !selected && tasksPart.bar();
    if (resume) nodes.push(resume);
    if (teamView) appendTeamNotices(cur, nodes);
    else if (cur.approvals.length) {
      const known = new Set(cur.messages.map(m => m.id));
      for (const a of cur.approvals) if (!known.has(a.messageId) && a.state === 'pending')
        nodes.push(h('div', { class: 'approval' }, commandCard(a, cur.conversation)));
    }
    reconcile(el, nodes);
    if (stick) { scroll.scrollTop = scroll.scrollHeight; stuck = true; }
    if (fresh) arrive();
    showApprovals(fresh);
    if (pending && !later) later = setTimeout(() => { later = null; draw(); }, 120);
  }

  function arrive() {
    el.classList.remove('arrive');
    void el.offsetWidth;
    el.classList.add('arrive');
  }

  // Votes, images and the lightbox.
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.vote) { b.disabled = true; client.respond(b.dataset.id, b.dataset.vote === 'allow').then(() => ctx.focusComposer()); }
    if (b.dataset.image) viewImage(b);
  });
  const box = $('#lightbox');
  function viewImage(button) {
    const { image, name } = button.dataset;
    box.setAttribute('aria-label', name);
    box.querySelector('div').replaceChildren(
      h('img', { src: image, alt: name }),
      h('a', { href: image, download: name, 'aria-label': 'Download ' + name }, icon('download', 16), name));
    box.showModal();
  }
  box.addEventListener('close', () => box.querySelector('div').replaceChildren());
  box.addEventListener('click', e => { if (e.target === box) box.close(); });

  // Pinned to the bottom: while the reader has not scrolled up themselves, the thread stays at the
  // bottom whatever changes size above or below (images, code, fonts, the composer growing, streaming).
  // Only the reader's own scrolling (wheel, touch, keys, the scrollbar) unpins it; scrolling back to the
  // bottom pins it again. Layout shifts (scroll anchoring, an image above loading) never unpin it.
  let stuck = true, userAt = -Infinity;
  const pin = () => { if (stuck && !ctx.inFiles()) scroll.scrollTop = scroll.scrollHeight; };
  const byUser = () => { userAt = performance.now(); };
  scroll.addEventListener('focusin', (e) => { if (e.target !== scroll) byUser(); });
  el.addEventListener('click', (e) => { if (e.target.closest('summary')) stuck = false; });
  for (const ev of ['wheel', 'touchmove']) scroll.addEventListener(ev, byUser, { passive: true });
  scroll.addEventListener('pointerdown', (e) => { if (e.target === scroll && e.offsetX >= scroll.clientWidth) byUser(); }, { passive: true });   // the scrollbar
  scroll.addEventListener('keydown', (e) => { if (/^(Arrow|Page|Home|End| )/.test(e.key)) byUser(); });
  scroll.addEventListener('scroll', () => {
    if (atBottom()) stuck = true;
    else if (performance.now() - userAt < 800) stuck = false;
    else pin();
  }, { passive: true });
  const ro = new ResizeObserver(pin);
  ro.observe(el);
  ro.observe(scroll);
  if (document.fonts) document.fonts.ready.then(pin);

  // A pending approval must be in view: when a conversation opens with one, and when one arrives.
  const seenApprovals = new Set();
  function showApprovals(fresh) {
    const cards = [...el.querySelectorAll('.request [data-vote=allow]')];
    let newest = null;
    for (const b of cards) { if (!seenApprovals.has(b.dataset.id)) { seenApprovals.add(b.dataset.id); newest = b.closest('.request'); } }
    if (!newest && !fresh) return;
    const card = newest || (cards.length ? cards[cards.length - 1].closest('.request') : null);
    if (!card) return;
    const b = card.getBoundingClientRect(), v = scroll.getBoundingClientRect();
    if (b.top >= v.top && b.bottom <= v.bottom) return;
    card.scrollIntoView({ block: 'nearest' });
    stuck = atBottom();
  }

  // Images whose size was seen once keep their place from the start (the size is remembered).
  const sizes = (() => { try { return JSON.parse(sessionStorage.getItem('aiws:img') || '{}'); } catch { return {}; } })();
  el.addEventListener('load', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG' || !img.naturalWidth) return;
    const key = img.getAttribute('src');
    if (!sizes[key]) { sizes[key] = [img.naturalWidth, img.naturalHeight]; try { sessionStorage.setItem('aiws:img', JSON.stringify(sizes)); } catch { /* full */ } }
    pin();
  }, true);
  ctx.imageSize = (url) => sizes[url] || null;

  function reviewPending(member) {
    const id = member && client.state.current?.approvals.find(a => a.state === 'pending' && a.member === member)?.id;
    const buttons = [...el.querySelectorAll('[data-vote=refuse]')];
    const b = buttons.find(btn => btn.dataset.id === id) || buttons[0];
    b?.focus({ preventScroll: true });
    b?.closest('.request')?.scrollIntoView({ block: 'center' });
  }

  return { draw, reviewPending, atBottom, picture, viewImage };
}
