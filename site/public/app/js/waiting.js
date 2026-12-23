// Messages written while an AI answers: the strip right above the box. The runner says what happens with each.
export default function waitingView(ctx, { edit }) {
  const { client } = ctx, { h, icon, fill, $ } = ctx.dom;
  const box = $('#waiting'), list = box.querySelector('ul'), said = $('#waitingSays');
  const rows = new Map();
  let asking = '';                 // the one a click is being answered for

  const button = (act, label, more) => h('button', { type: 'button', class: act === 'send' ? 'secondary' : 'icon', 'data-act': act, 'aria-disabled': asking ? 'true' : null,
    title: label, 'aria-label': label + ': ' + more.slice(0, 80) }, act === 'send' ? label : icon(act === 'edit' ? 'edit' : 'close', 16));

  function row(w, busy) {
    const words = w.text || w.files.map((f) => f.name).join(', ');
    const held = w.state === 'held';
    return [
      h('div', { class: 'waitWords' },
        w.text && h('p', { text: w.text, title: w.text }),
        (w.files.length > 0 || w.image) && h('small', {}, icon(w.files.length ? 'clip' : 'image', 14),
          h('span', { class: 'cut', text: [w.image && 'Make an image', ...w.files.map((f) => f.name)].filter(Boolean).join(', ') }))),
      h('small', { class: 'waitNote' }, icon(held ? 'alert' : 'clock', 14), h('span', { text: w.note })),
      h('div', { class: 'waitActs' }, button('send', busy ? 'Send now' : 'Send', words),
        w.state !== 'handed' && [button('edit', 'Edit', words), button('close', 'Remove', words)]),
    ];
  }

  function draw() {
    const cur = client.state.current;
    const waiting = cur?.waiting || [];
    const busy = !!cur?.conversation.busy;
    const focused = list.contains(document.activeElement) && document.activeElement;
    const [id, act] = focused ? [focused.closest('li').dataset.id, focused.dataset.act] : [];
    for (const [gone, r] of rows) if (!waiting.some((w) => w.id === gone)) { r.node.remove(); rows.delete(gone); }
    waiting.forEach((w, i) => {
      const key = JSON.stringify([w, busy, asking]);
      const r = rows.get(w.id) || { node: h('li', { 'data-id': w.id }) };
      rows.set(w.id, r);
      if (r.key !== key) { r.key = key; r.node.dataset.state = w.state; fill(r.node, row(w, busy)); }
      if (list.children[i] !== r.node) list.insertBefore(r.node, list.children[i] || null);
    });
    box.hidden = !waiting.length;
    const says = [...new Set(waiting.map((w) => w.note))].join(' ');
    if (said.textContent !== says) said.textContent = says;
    // A row drawn again keeps the focus; when it is gone, the box takes it (not on touch: that would open the keyboard).
    if (!focused || list.contains(document.activeElement)) return;
    const same = rows.get(id)?.node.querySelector(`[data-act="${act}"]`);
    if (same) same.focus({ preventScroll: true });
    else if (!matchMedia('(pointer: coarse)').matches) ctx.focusComposer();
  }

  list.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    const id = b?.closest('li').dataset.id;
    if (!id || asking) return;
    asking = id;
    ctx.draw();
    if (b.dataset.act === 'send') await client.sendWaiting(id);
    else {
      const toEdit = b.dataset.act === 'edit';
      const w = await client.removeWaiting(id, toEdit);
      if (w && toEdit) edit(w);
    }
    asking = '';
    ctx.draw();
  });

  return { draw };
}
