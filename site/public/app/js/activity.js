// A snapshot for the whole workspace, with the open stream taking precedence over the poll.
const names = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
const waiting = (a) => a.state === 'waiting';
const people = (a) => a.members?.length ? a.members.join(', ') : a.providers.map((id) => names[id] || id).join(', ');
const label = (a) => (waiting(a) ? 'Needs approval' : 'Working') + (people(a) ? ' · ' + people(a) : '');

function snapshot(s, team) {
  const cur = s.current;
  const conv = cur?.conversation;
  const items = [];
  for (const category of s.categories) {
    const active = new Map((s.activity?.[category.id] || []).map((a) => [a.id, a]));
    if (category.id === s.category && conv) {
      const pending = cur.approvals.filter((a) => a.state === 'pending');
      const running = cur.messages.filter((m) => m.status === 'running' && names[m.author]);
      const poll = active.get(conv.id);
      if (pending.length || running.length || conv.busy) {
        const ids = pending.length ? pending.map((a) => a.provider) : running.map((m) => m.author);
        const members = pending.length ? pending.map(a => team.memberName(a.member, conv) ||
          team.speaker(cur.messages.find(m => m.id === a.messageId) || {}, conv)) : running.map(m => team.speaker(m, conv));
        active.set(conv.id, { id: conv.id, title: conv.title, state: pending.length ? 'waiting' : 'working',
          members: ids.length ? [...new Set(members.filter(Boolean))] : poll?.members || [],
          providers: ids.length ? [...new Set(ids.filter(Boolean))] : poll?.providers || [], since: poll?.since });
      } else active.delete(conv.id);
    }
    for (const a of active.values()) items.push({ ...a, category, here: category.id === s.category && conv?.id === a.id });
  }
  return items.sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || Number(b.here) - Number(a.here));
}

export default function activity(ctx, openActivity) {
  const { h, $, all, fill, astra, clock, icon } = ctx.dom;
  const favicon = h('link', { rel: 'icon', type: 'image/svg+xml' });
  const urls = {};
  let lastState = '';
  function tab(s, items = snapshot(s, ctx.team)) {
    const first = items[0];
    const state = first?.state || '';
    const base = (ctx.inFiles() ? ctx.filesTitle || 'Files' : ctx.current()?.title || 'New conversation') + ' — ' + ctx.categoryName() + ' — AI DevHub';
    const prefix = first ? (waiting(first) ? 'Approval' : '✦') + (first.members?.length ? ' ' + people(first) : '') + (first.here ? '' : ' ' + first.category.title) +
      (items.length > 1 ? ' +' + (items.length - 1) : '') + ' · ' : '';
    if (document.title !== prefix + base) document.title = prefix + base;
    if (state === lastState) return;
    lastState = state;
    if (!state) { favicon.remove(); return; }
    if (!urls[state]) {
      const glyph = astra(state);
      glyph.setAttribute('color', waiting(first) ? '#ffb34e' : '#58baff');
      const source = new XMLSerializer().serializeToString(glyph);
      urls[state] = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));
    }
    favicon.href = urls[state];
    document.head.append(favicon);
  }

  const panel = h('div', { class: 'activeChats' });
  function show() {
    ctx.ui.dialog('Activity', panel, (_, button) => {
      ctx.ui.promptBox.close();
      openActivity(button.dataset.category, button.dataset.chat);
    });
    renderPanel(snapshot(ctx.client.state, ctx.team));
  }
  const triggers = ['#servers', '#linked'].map((selector) => {
    const b = h('button', { class: 'pulse', hidden: true, 'aria-haspopup': 'dialog', onclick: show });
    $(selector).before(b);
    return b;
  });
  const live = h('span', { class: 'visuallyHidden', role: 'status' });
  document.body.append(live);

  function renderPanel(items) {
    const focus = panel.contains(document.activeElement) && document.activeElement.dataset;
    const out = [];
    for (const state of ['waiting', 'working']) {
      const chats = items.filter((a) => a.state === state);
      if (!chats.length) continue;
      out.push(h('h3', {}, astra(state), state === 'waiting' ? 'Needs approval' : 'Working', h('span', { text: chats.length })));
      for (const a of chats) {
        const time = a.since && new Date(a.since);
        out.push(h('button', { 'data-do': 'open', 'data-chat': a.id, 'data-category': a.category.id },
          h('span', {}, h('strong', { text: a.title || 'New conversation' }),
            h('small', {}, a.category.title, a.here && ' · Open here', people(a) && ' · ' + people(a),
              time && Number.isFinite(+time) ? ' · Since ' + clock(time) : null)), icon('right', 16)));
      }
    }
    fill(panel, out.length ? out : h('p', { role: 'status', text: 'All caught up.' }));
    if (focus) (all('button', panel).find((b) => b.dataset.chat === focus.chat && b.dataset.category === focus.category)
      || $('#prompt .dismiss')).focus({ preventScroll: true });
  }

  // Update just the signal, leaving focused buttons and ongoing animations in place.
  const signals = new WeakMap();
  function signal(b, items, room) {
    const key = JSON.stringify(items);
    if (signals.get(b) === key || (!items.length && !signals.has(b))) return;
    signals.set(b, key);
    $('.signal', b)?.remove();
    const time = $('time', b);
    if (time) time.hidden = !!items.length;
    const title = room ? b.textContent : $('span', b).textContent;
    b.removeAttribute('aria-label');
    b.removeAttribute('title');
    if (!items.length) { if (room) b.title = title; return; }
    const detail = items.map((a) => (room ? (a.title || 'New conversation') + ' · ' : '') + label(a)).join('\n');
    b.title = title + '\n' + detail;
    b.setAttribute('aria-label', title + ', ' + detail);
    const count = items.filter(waiting).length;
    const group = h('span', { class: 'signal', 'aria-hidden': 'true' });
    if (room) {
      if (count) group.append(astra('waiting'));
      if (count < items.length) group.append(astra());
      if (items.length > 1) group.append(String(items.length));
    } else {
      group.append(astra(items[0].state), waiting(items[0]) ? 'Approval' : 'Working');
    }
    b.append(group);
  }

  let previous = '', totals = '', roomsDrawn, listDrawn;
  function draw(s, roomsKey, listKey) {
    const items = snapshot(s, ctx.team);
    tab(s, items);
    const key = JSON.stringify(items);
    if (key === previous && roomsDrawn === roomsKey && listDrawn === listKey) return;
    roomsDrawn = roomsKey;
    listDrawn = listKey;
    if (key !== previous && panel.isConnected && ctx.ui.promptBox.open) renderPanel(items);
    previous = key;
    const count = items.filter(waiting).length;
    const working = items.length - count;
    const summary = [count && count + ' awaiting approval', working && working + ' working'].filter(Boolean).join(', ');
    if (summary !== totals) {
      totals = summary;
      live.textContent = summary || 'No active chats';
      for (const b of triggers) {
        b.hidden = !items.length;
        b.title = 'Activity · ' + summary;
        b.setAttribute('aria-label', b.title);
        fill(b, count ? h('span', {}, astra('waiting'), count, h('span', { text: 'waiting' })) : null,
          working ? h('span', {}, astra(), working, h('span', { text: 'working' })) : null);
      }
    }
    const local = new Map(items.filter((a) => a.category.id === s.category).map((a) => [a.id, a]));
    for (const b of all('#rooms button'))
      signal(b, items.filter((a) => a.category.id === b.dataset.id), true);
    for (const b of all('#list [data-id]')) signal(b, local.has(b.dataset.id) ? [local.get(b.dataset.id)] : [], false);
  }
  return { tab, draw };
}
