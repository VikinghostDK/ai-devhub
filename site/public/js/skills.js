// Skills for one category: list, read and edit SKILL.md, write a new one, import from a public GitHub
// link or a zip, switch on and off, delete. No looks live here. Contract: the /skills routes in contract.ts.
// Imported skills arrive switched off; the owner reads them before turning them on.

export const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function createSkills(client) {
  const state = { skills: [], loading: false, open: null, error: null };   // open: { skill, text, original, dirty, saving }
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(state); };
  const url = (p) => client.categoryPath(p);
  const enc = encodeURIComponent;

  async function call(method, p, body, extra) {
    try { state.error = null; return await client.api(method, url(p), body, extra); } catch (e) {
      if (e.code !== 'signed_out') { state.error = { code: e.code || 'error', message: e.message }; changed(); }
      throw e;
    }
  }
  const put = (sk) => { const i = state.skills.findIndex((s) => s.name === sk.name); state.skills = i >= 0 ? state.skills.map((s, k) => (k === i ? sk : s)) : [...state.skills, sk]; changed(); return sk; };

  async function load() {
    state.loading = true; changed();
    try { state.skills = (await call('GET', '/skills')).skills || []; } catch { /* in state.error */ } finally { state.loading = false; changed(); }
  }
  async function open(name) {
    try { const r = await call('GET', '/skills/' + enc(name)); state.open = { skill: r.skill, text: r.text, original: r.text, dirty: false }; } catch { state.open = null; }
    changed();
  }
  function edit(text) { if (!state.open) return; state.open.text = String(text); state.open.dirty = state.open.text !== state.open.original; changed(); }
  async function save() {
    const o = state.open;
    if (!o) return false;
    o.saving = true; changed();
    try { const sk = put(await call('PUT', '/skills/' + enc(o.skill.name), { text: o.text })); Object.assign(o, { skill: sk, original: o.text, dirty: false }); return true; }
    catch { return false; } finally { o.saving = false; changed(); }
  }
  async function create(name, text) {
    if (!SKILL_NAME.test(String(name)) || String(name) === 'import') throw new Error('A skill name is lower-case letters, digits, ".", "_" and "-", and not "import".');
    try { return put(await call('PUT', '/skills/' + enc(name), { text: String(text) })); } catch { return null; }
  }
  async function setEnabled(name, on) { try { return put(await call('PUT', '/skills/' + enc(name), { enabled: !!on })); } catch { return null; } }
  async function remove(name) {
    try {
      await call('DELETE', '/skills/' + enc(name));
      state.skills = state.skills.filter((s) => s.name !== name);
      if (state.open && state.open.skill.name === name) state.open = null;
      changed();
      return true;
    } catch { return false; }
  }
  async function importUrl(link) { try { for (const s of (await call('POST', '/skills/import', { url: String(link) })).skills || []) put(s); return true; } catch { return false; } }
  /** A zip (File or Blob) as the raw body; at most 50 MB through the site. */
  async function importZip(file) {
    if (file.size > 50 * 1024 * 1024) { state.error = { code: 'too_large', message: 'A skill zip can be at most 50 MB.' }; changed(); return false; }
    try {
      const r = await call('POST', '/skills/import', undefined, { raw: file, headers: { 'Content-Type': 'application/zip' } });
      for (const s of r.skills || []) put(s);
      return true;
    } catch { return false; }
  }

  return {
    state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    load, open, edit, save, close() { state.open = null; changed(); }, create, setEnabled, remove, importUrl, importZip,
    dismissError() { state.error = null; changed(); },
  };
}
