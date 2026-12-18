// The design's shared dialog (#prompt), its form variant and the toast, built as DOM.
// Behaviour as in design/a/app.html: dialog(title, body, act, anchor), form(title, body, ok, submit).

export default function ui(ctx) {
  const { h, append, button, $ } = ctx.dom;
  const promptBox = $('#prompt');

  function toast(msg) {
    const el = $('#toast');
    el.hidden = false;
    el.textContent = msg;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  /** body: nodes. act(id, el) gets every [data-do] click but "cancel"; act('ok') on submit. */
  function dialog(title, body, act, anchor) {
    promptBox.className = anchor ? 'pop' : '';
    promptBox.oncancel = null;
    promptBox.replaceChildren();
    append(promptBox, [h('h2', { id: 'promptTitle', text: title }), anchor ? null : button('cancel', '', 'close', 'dismiss', 'Close'), body,
      h('div', { role: 'alert', id: 'problem' })]);
    promptBox.onclick = (e) => {
      const el = e.target.closest('[data-do]');
      if (e.target === promptBox) {
        const b = promptBox.getBoundingClientRect();
        if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) promptBox.close();
      }
      if (!el || el.disabled || !promptBox.contains(el)) return;
      if (el.dataset.do === 'cancel') promptBox.close();
      else act(el.dataset.do, el);
    };
    promptBox.onsubmit = (e) => { e.preventDefault(); act('ok'); };
    document.querySelector('.menuAnchor')?.classList.remove('menuAnchor');
    if (anchor) anchor.classList.add('menuAnchor');
    if (!promptBox.open) promptBox.showModal();
    promptBox.scrollTop = 0;
    if (promptBox.querySelector('.pendingCommands,.accounts')) {
      const heading = promptBox.querySelector('h2');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } else (promptBox.querySelector('input,select,.choice,form [data-do=cancel],button[type=submit]') || promptBox).focus();
  }

  /** submit() returns (or resolves to) an error text, or nothing when done. */
  function form(title, body, ok, submit) {
    let waiting = false;
    dialog(title, h('form', {}, body, h('div', { class: 'fileActions' }, button('cancel', 'Cancel', '', 'plain'),
      h('button', { class: 'primary', type: 'submit', text: ok }))), async () => {
      if (waiting) return;
      const formEl = promptBox.querySelector('form');
      const submitButton = formEl && formEl.querySelector('[type=submit]');
      waiting = true;
      if (submitButton) submitButton.disabled = true;
      let error;
      try { error = await submit(); } finally { waiting = false; if (submitButton) submitButton.disabled = false; }
      if (error) problem(error);
      else if (formEl && formEl.isConnected && promptBox.open) promptBox.close();
    });
  }

  function problem(msg) {
    const p = $('#problem');
    if (!p) return;
    p.textContent = msg;
    p.scrollIntoView({ block: 'nearest' });
  }

  // Focus goes back where it was when a dialog closes (the browser does this for showModal, except when
  // the opener was redrawn in the meantime: then the nearest stable control takes it).
  for (const d of document.querySelectorAll('dialog')) {
    d.addEventListener('close', () => {
      if (d === promptBox && !d.open) document.querySelector('.menuAnchor')?.classList.remove('menuAnchor');
      const back = d.__opener;
      d.__opener = null;
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        if (back && back.isConnected && !back.disabled && !back.closest('[inert],[hidden]')) back.focus({ preventScroll: true });
        else if (ctx.focusFallback) ctx.focusFallback();
      });
    });
  }
  // Remember the control that opened a dialog.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button,a,[role=button]');
    if (!b || b.closest('dialog')) return;
    for (const d of document.querySelectorAll('dialog')) if (!d.open) d.__opener = b;
  }, true);

  return { promptBox, toast, dialog, form, problem };
}
