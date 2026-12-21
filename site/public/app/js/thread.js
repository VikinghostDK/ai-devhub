// The conversation: messages as the design's speaker blocks, model answers through client.js's safe
// markdown renderer dressed in the design's styles (code blocks with a copy button), tool runs,
// approvals as the design's command cards, generated images, and the notes on a message.
// Drawing is incremental: unchanged messages keep their nodes, a streaming answer is redrawn at most a
// few times a second, and the reader's scroll position is kept unless they were at the bottom.

const { h: element, fill } = await import('./dom.js' + new URL(import.meta.url).search);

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
    const member = ctx.team.memberName(a.member, conv) || speaker;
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
      if (m.thinking) copy.append(h('details', { 'data-run': 'thinking' }, h('summary', { text: 'Thinking' }),
        h('pre', { class: 'remoteOutput', tabindex: '0', 'aria-label': 'Thinking', text: m.thinking })));
      for (const t of m.tools) if (!asked.has(t.id) && !asked.has('title:' + t.title)) copy.append(toolRun(t));
      if (m.text) copy.append(markdownCopy(m.text));
      for (const f of m.files) append(copy, [fileView(f, conv)]);
      // Pending decisions in a folded reply stay outside its disclosure.
      const inline = approvals.filter((a) => a.state !== 'pending' || !['separate', 'advice', 'work'].includes(m.part));
      if (inline.length) copy.append(h('div', { class: 'approval' }, inline.map(a => commandCard(a, conv, speaker))));
    }
    const status = m.part === 'work' && m.status === 'limit' ? 'Limit reached' : STATUS_NOTE[m.status];
    const symbol = { queued: 'clock', stopped: 'stop', signed_out: 'lock', failed: 'alert', interrupted: 'alert', limit: 'alert' }[m.status];
    if ((status && m.part !== 'work') || m.note) copy.append(h('div', { class: 'messageNote', role: 'status', 'data-state': m.status },
      icon(symbol || 'info', 16), h('span', {}, status && h('strong', { text: status }),
        m.note && m.note !== status ? h('span', { text: m.note }) : null)));
    if (m.part === 'work') {
      const from = ctx.team.memberName(m.assignedBy, conv) || 'Lead';
      const job = ctx.team.roleOf(m.role);
      const state = active === 'waiting' ? 'Needs approval' : active ? 'Working' : status || 'Done';
      const indicator = active ? astra(active) : icon(m.status === 'queued' ? 'clock' : status ? 'alert' : 'check', 15);
      const label = h('summary', {},
        h('span', { class: 'handoff' }, from, icon('arrow', 15), mark(i), h('strong', { text: speaker || NAMES[i] }),
          h('span', { class: 'replyState', role: 'status' }, indicator, state), icon('down', 15)),
        h('span', { class: 'assignmentTask', text: m.task }),
        h('span', { class: 'workMeta' }, [role !== speaker && role, NAMES[i], ctx.modelName(m.author, m.model),
          job && (job.writes ? 'Can write' : 'Read only'), clock(m.createdAt)].filter(Boolean).join(' · ')));
      if (!copy.childNodes.length) copy.append(h('p', { class: 'notice', text: m.status === 'queued' ?
        'Waiting for an available slot. Only one member can write at a time.' : active ? 'Waiting for output…' : 'No text returned.' }));
      if (m.changed?.length) copy.append(h('div', { class: 'workMeta' },
        h('strong', { text: 'Changed files' }), m.changed.map(path => h('div', { text: path }))));
      return h('article', { class: 'assignment', 'data-id': m.id, 'data-part': 'work' },
        h('details', { 'data-run': 'assignment', open: m.status === 'running' }, label, copy),
        approvals.filter(a => a.state === 'pending').map(a => commandCard(a, conv, speaker)));
    }
    const attrs = { class: 'speaker s' + i, 'data-id': m.id, 'data-part': m.part };
    if (i === 3) {
      const photos = m.files.filter(isInlineImage);
      return h('article', attrs,
        photos.length > 0 && h('div', { class: 'sentPictures' }, photos.map(f => picture(f))),
        h('div', { class: 'userBubble' }, by, copy));
    }
    return h('article', attrs, by, copy);
  }

  const keyOf = (m, approvals, servers) => [m.part, m.group, m.author, m.status, m.text.length, m.thinking.length, m.model, m.note, JSON.stringify(m.files),
    m.member, m.role, m.task, m.assignedBy, m.changed?.length, m.tools.map((t) => t.id + t.status + (t.output || '').length).join(','), approvals.map((a) => a.id + a.state + a.member).join(','), servers].join('|');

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
      pending.push(...approvals);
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
    const seen = new Set();
    for (const m of messages) {
      const group = groupOf(m);
      if (m.author !== 'user' && groups.has(group) && !seen.has(group)) {
        seen.add(group);
        list.push(fold(group, groups.get(group), byMessage, conv));
      }
      if (m.author === 'user' || !['separate', 'advice'].includes(m.part)) list.push(drawn.get(m.id).node);
    }
    return list;
  }

  function atBottom() { return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 12; }

  // Keep concurrent work reachable even when a long answer pushes it off screen.
  const liveWork = h('div', { class: 'liveWork', role: 'group', 'aria-label': 'Work this turn', hidden: true });
  $('#chat footer').prepend(liveWork);
  let liveKey = '';
  function drawWork(cur) {
    if (cur?.conversation.mode !== 'team' || !cur.conversation.busy) {
      liveWork.hidden = true;
      liveKey = '';
      return;
    }
    const start = cur.messages.findLastIndex(m => m.author === 'user');
    const work = cur.messages.slice(start + 1).filter(m => m.part === 'work');
    const waiting = new Set(cur.approvals.filter(a => a.state === 'pending').map(a => a.messageId));
    const active = work.filter(m => waiting.has(m.id) || ['running', 'queued'].includes(m.status))
      .sort((a, b) => Number(waiting.has(b.id)) - Number(waiting.has(a.id)));
    const key = JSON.stringify([cur.conversation.id, work.length, active.map(m => [m.id, m.status, waiting.has(m.id)])]);
    if (key === liveKey) return;
    liveKey = key;
    liveWork.hidden = !active.length;
    const focused = liveWork.contains(document.activeElement) && document.activeElement.dataset.work;
    fill(liveWork, active.map(m => {
      const needs = waiting.has(m.id);
      const queued = m.status === 'queued';
      const state = needs ? 'Needs approval' : queued ? 'Queued' : 'Working';
      const name = ctx.team.speaker(m) || m.author;
      return h('button', { 'data-work': m.id, title: name + ' · ' + state + ' · ' + m.task,
        'aria-label': name + ', ' + state + ', ' + m.task, onclick: () => {
          stuck = false;
          const node = drawn.get(m.id)?.node;
          const target = node?.querySelector('[data-vote=refuse]') || node?.querySelector('summary');
          target?.focus({ preventScroll: true });
          (target?.closest('.request') || target)?.scrollIntoView({ block: 'center' });
        } }, needs ? astra('waiting') : queued ? icon('clock', 15) : astra(),
        h('span', { class: 'cut', text: name }), (queued || needs) && h('small', { text: state }));
    }), h('small', { text: work.length + ' / 16 assigned', title: 'Up to 30 minutes per assignment' }));
    if (focused) ([...liveWork.querySelectorAll('button')].find(b => b.dataset.work === focused) || $('#chat textarea')).focus();
  }

  function draw(force = false) {
    const cur = client.state.current;
    drawWork(cur);
    const convId = cur ? JSON.stringify([client.state.category, cur.conversation.id]) : null;
    const fresh = convId !== shownFor;
    if (fresh) { drawn.clear(); rounds.clear(); shownFor = convId; }
    if (fresh) { stuck = true; seenApprovals.clear(); }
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
      const approvals = byMessage.get(m.id) || [];
      const lead = m.part === 'lead' || (m.author !== 'user' && m.part !== 'advice' && groups.get(groupOf(m))?.[0].part === 'advice');
      const old = drawn.get(m.id);
      // Keep attribution stable when the next turn uses a different roster.
      const speaker = old?.speaker ?? ctx.team.speaker(m, cur.conversation);
      const job = ctx.team.roleOf(m.role);
      let role = m.part === 'merged' ? 'Merged answer' : lead ? 'Lead' : '';
      if (m.part === 'work') role = job?.title || m.role;
      else if (speaker) {
        const leads = !m.member || m.member === cur.conversation.members?.[0]?.id;
        const title = leads ? 'Lead' : job?.title;
        role = old?.role ?? (title && title !== speaker ? title : '');
      }
      const key = keyOf(m, approvals, servers) + '|' + role + '|' + job?.writes;
      if (old && old.key === key) return;
      // A streaming answer is redrawn at most every 60 to 400 ms, more rarely the longer it is.
      if (old && !force && m.status === 'running' && old.status === 'running') {
        const wait = Math.min(400, Math.max(60, m.text.length / 1000));
        if (now - old.at < wait) { pending = true; return; }
      }
      const node = messageNode(m, cur.conversation, approvals, role, speaker);
      if (old && old.node.isConnected) {
        const runs = [...node.querySelectorAll('[data-run]')];
        const restore = [];
        const vote = old.node.contains(document.activeElement) && document.activeElement.dataset.vote && document.activeElement.dataset;
        if (vote) restore.push(() => [...node.querySelectorAll('[data-vote]')].find(b =>
          b.dataset.id === vote.id && b.dataset.vote === vote.vote)?.focus({ preventScroll: true }));
        for (const before of old.node.querySelectorAll('[data-run]')) {
          const after = runs.find((r) => r.dataset.run === before.dataset.run);
          if (!after) continue;
          if (before.dataset.run === 'assignment' && old.status === 'queued' && m.status === 'running') continue;
          after.open = before.open;
          const top = before.lastElementChild.scrollTop;
          const focused = before.contains(document.activeElement) && document.activeElement.tagName;
          restore.push(() => {
            after.lastElementChild.scrollTop = top;
            if (focused) after.querySelector(focused)?.focus({ preventScroll: true });
          });
        }
        old.node.replaceWith(node);
        restore.forEach((f) => f());
      }
      drawn.set(m.id, { key, node, at: now, status: m.status, speaker, role });
    });
    const nodes = grouped(cur.messages, byMessage, cur.conversation, groups);
    const known = new Set(cur.messages.map((m) => m.id));
    const orphans = cur.approvals.filter((a) => !known.has(a.messageId) && a.state === 'pending');
    const list = orphans.length ? [...nodes, ...orphans.map((a) => h('div', { class: 'approval' }, [commandCard(a, cur.conversation)].flat()))] : nodes;
    reconcile(el, list);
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

  function reviewPending() {
    $('#thread [data-vote=refuse]')?.focus({ preventScroll: true });
    $('#thread .request')?.scrollIntoView({ block: 'center' });
  }

  return { draw, reviewPending, atBottom, picture, viewImage };
}
