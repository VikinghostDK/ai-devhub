// node --test site/tests/js/git.test.mjs — Git and GitHub: the rules and job following (git.js), the button
// and dialog (gitview.js), and the connection and clone (githubview.js) on a small fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../../public/js/git.js';
import * as diff from '../../public/js/diff.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const refusal = (status, code, message = code) => Object.assign(new Error(message), { status, code });

// ---- Rules ---------------------------------------------------------------------------------------------
test('repositories: owner/name or a github.com link, nothing else', () => {
  for (const t of ['example/harbor', ' example/harbor ', 'https://github.com/example/harbor', 'https://github.com/example/harbor.git', 'github.com/example/harbor/tree/main?x=1']) {
    assert.equal(rules.parseRepo(t), 'example/harbor', t);
  }
  for (const t of ['', 'harbor', 'example/..', 'a/b/c', '-x/y', 'https://example.com/example/harbor', 'https://github.com.example.com/a/b', 'http://github.com/a/b', 'https://x@github.com/a/b', 'git@github.com:a/b', 'a/b c', 'a/<b>', null]) {
    assert.equal(rules.parseRepo(t), null, String(t));
  }
});

test('links: only https://github.com/ becomes one', () => {
  assert.equal(rules.githubLink('https://github.com/example/harbor/pull/12'), 'https://github.com/example/harbor/pull/12');
  for (const t of ['http://github.com/a', 'https://github.com.example.com/a', 'https://github.com@example.com/', 'https://github.com:444/a', 'javascript:alert(1)', '//github.com/a', null, 5]) assert.equal(rules.githubLink(t), null, String(t));
});

test('branch names: the clear mistakes are caught here', () => {
  for (const t of ['feature/tides', 'fix-1', 'å/b']) assert.equal(rules.branchProblem(t), '', t);
  for (const t of ['', 'a b', '-x', 'a..b', 'a/', '/a', 'a.lock', 'a~1', 'a//b', 'HEAD', '@', 'a@{1}', 'a\\b']) assert.notEqual(rules.branchProblem(t), '', t);
  assert.match(rules.branchProblem('main', ['main']), /already exists/);
});

const head = { sha: 'abcdef1234567', subject: 'Show tides', at: '' };
const file = (path, extra = {}) => ({ path, from: null, status: 'modified', additions: 1, deletions: 1, binary: false, ...extra });
const git = (extra = {}) => ({ repository: true, problem: null, branch: 'feature/a', head, remote: 'example/harbor', upstream: true, ahead: 0, behind: 0,
  branches: ['feature/a', 'main'], defaultBranch: 'main', files: [], truncated: false, busy: false, stamp: 's1', ...extra });

test('one next step for every state', () => {
  const cases = [[null, 0, 'none'], [git({ repository: false }), 0, 'none'], [git({ problem: 'x' }), 1, 'blocked'], [git({ repository: false, problem: 'x' }), 1, 'none'], [git({ branch: null }), 1, 'detached'], [git(), 2, 'commit'],
    [git({ head: null }), 0, 'empty'], [git({ remote: null }), 0, 'local'], [git({ remote: 'x y/z' }), 0, 'local'], [git({ behind: 2 }), 0, 'pull'], [git({ behind: 2, ahead: 1 }), 0, 'diverged'],
    [git({ ahead: 1 }), 0, 'push'], [git({ upstream: false, ahead: null, behind: null }), 0, 'push'], [git(), 0, 'pull-request'], [git({ branch: 'main' }), 0, 'synced'], [git({ branch: 'master', defaultBranch: null }), 0, 'synced']];
  for (const [s, n, step] of cases) assert.equal(rules.nextStep(s, n), step);
});

test('jobs: read once a second while watched, ever more rarely after; the end is always told', async () => {
  const waits = [], answers = [{ state: 'running' }, refusal(0, 'network'), { state: 'running' }, { state: 'running' }, { state: 'done' }];
  let watched = true;
  const timers = { setTimeout: (f, ms) => { waits.push(ms); if (waits.length === 3) watched = false; setTimeout(f, 0); return 1; }, clearTimeout() {} };
  const client = { async api() { const a = answers.shift(); if (a instanceof Error) throw a; return { id: 'j', ...a }; } };
  const end = await rules.createJobs(client, timers).follow('/api/work', { id: 'j', state: 'running' }, () => watched);
  assert.equal(end.state, 'done');
  assert.deepEqual(waits, [1000, 1000, 2000, 5000, 10000]);
  const gone = await rules.createJobs({ api: async () => { throw refusal(404, 'not_found'); } }, timers).follow('/api/work', { id: 'j', state: 'running' }, () => true);
  assert.equal(gone.state, 'unknown');
});

// ---- A small fake DOM -------------------------------------------------------------------------------------
class FakeNode {
  constructor(tag, text) { Object.assign(this, { tag, data: text, childNodes: [], parent: null, attrs: {}, on: {}, className: '', value: '', disabled: false, hidden: false, checked: false, inert: false, open: false, scrollTop: 0 }); }
  append(...nodes) { for (const n of nodes) { const c = typeof n === 'string' ? new FakeNode('#text', n) : n; c.remove(); c.parent = this; this.childNodes.push(c); } }
  remove() { if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this); this.parent = null; }
  replaceChildren(...nodes) { for (const c of [...this.childNodes]) c.remove(); this.append(...nodes); }
  get textContent() { return this.tag === '#text' ? this.data : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(t) { this.replaceChildren(...(t !== '' ? [String(t)] : [])); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  fire(type, props = {}) {
    const e = { type, target: this, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...props };
    (this.on[type] || []).forEach((fn) => fn(e));
    return e;
  }
  get isConnected() { return this === page.body || !!this.parent?.isConnected; }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest() { return null; }
  focus() { if (this.isConnected && !this.disabled) focused = this; }
  walk() { return [this, ...this.childNodes.flatMap((c) => c.walk())]; }
  is(part) {
    const [, tag, rest] = part.match(/^([a-z]*)(.*)$/);
    return (!tag || tag === this.tag) && [...rest.matchAll(/([.#])([\w-]+)/g)].every(([, k, v]) => (k === '#' ? this.attrs.id === v : this.className.split(' ').includes(v)))
      && !(rest.includes(':not([disabled])') && this.disabled);
  }
  querySelectorAll(selector) {
    const parts = selector.split(' ');
    return this.walk().slice(1).filter((n) => {
      if (!n.is(parts.at(-1))) return false;
      let i = parts.length - 2;
      for (let x = n.parent; x && i >= 0; x = x.parent) if (x.is(parts[i])) i--;
      return i < 0;
    });
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  showModal() { this.open = true; }
  // As in a browser: the focus stays on the hidden element until the next frame.
  close() { this.open = false; queueMicrotask(() => this.fire('close')); }
}
let focused = null;
const page = {
  body: new FakeNode('body'),
  createElement: (t) => new FakeNode(t), createElementNS: (ns, t) => new FakeNode(t), createTextNode: (s) => new FakeNode('#text', String(s)),
  querySelector: (s) => page.body.querySelector(s), getElementById: (id) => page.body.querySelector('#' + id),
  get activeElement() { return focused?.isConnected ? focused : page.body; },
};
Object.assign(globalThis, { Node: FakeNode, document: page });
const dom = await import('../../public/app/js/dom.js');
const { default: gitView } = await import('../../public/app/js/gitview.js');
const { default: githubView } = await import('../../public/app/js/githubview.js');
const buttonIn = (root, label) => root.walk().find((n) => n.tag === 'button' && !n.hidden && (n.textContent === label || n.attrs['aria-label'] === label));

/** A page on one project conversation. `routes`: 'METHOD /path below the tab' -> answer, function or error. */
async function setup(state, routes = {}, { github = { connected: true, login: 'harbor-dev', name: 'Harbor', email: 'h@example.com' } } = {}) {
  const listeners = [], calls = [], toasts = [];
  const conversation = (id, project = 'Harbor') => ({ conversation: { id, busy: false, project }, messages: [] });
  const s = { category: 'work', current: null, conversations: [], activity: {}, stream: 'open' };
  const all = {
    'GET /projects/Harbor/git': () => state,
    'GET /projects/Harbor/git/diff': (b, url) => ({ file: state.files.find((f) => f.path === decodeURIComponent(url.split('path=')[1])), before: 'old\n', after: 'new\n' }),
    'GET /github/jobs/j1': { id: 'j1', state: 'done', message: null }, ...routes,
  };
  let isBusy;
  const client = {
    state: s, subscribe: (fn) => listeners.push(fn), addBusyCheck: (f) => { isBusy = f; }, categoryPath: (p) => `/api/${s.category}${p}`,
    async api(method, url, body) {
      calls.push({ method, url, body });
      await tick();
      const r = all[method + ' ' + url.replace(/^\/api\/\w+/, '').split('?')[0]];
      if (r === undefined) throw refusal(404, 'not_found', 'Not found.');
      const answer = typeof r === 'function' ? await r(body, url) : r;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    refreshProjectLinks() {},
  };
  page.body.replaceChildren();
  focused = null;
  const ctx = {
    dom, diff, client, gitRules: rules, jobs: rules.createJobs(client, { setTimeout: (f) => setTimeout(f, 0), clearTimeout() {} }),
    liveProject: (c) => c?.project || null, categoryName: () => s.category, inFiles: () => false, focusFallback() {}, draw() {}, fm: { refresh() {} },
    ui: { toast: (t) => toasts.push(t) }, github: { state: () => github, load: async () => github, open() { toasts.push('opened GitHub'); }, clone() {} },
  };
  const view = gitView(ctx);
  const box = page.body.childNodes[0];
  const open = view.button('gitOpen', '', () => s.current?.conversation.project || null, true);
  page.body.append(open);
  const changed = () => listeners.forEach((fn) => fn(s));
  s.current = conversation('c1');
  changed();
  await settle();
  const button = (label) => buttonIn(box, label);
  return {
    ctx, view, box, open, button, routes: all, calls, toasts, state: s, changed, conversation, busy: () => isBusy(),
    text: () => box.textContent, foot: () => box.querySelector('.gitFoot').textContent, posts: () => calls.filter((c) => c.method === 'POST'),
    reads: () => calls.filter((c) => /\/git$/.test(c.url)).length, message: () => box.querySelector('#gitMessage'),
    async show() { open.focus(); open.fire('click'); await settle(); },
    async click(label) { const b = button(label); assert.ok(b, `no button “${label}” in: ${box.textContent}`); assert.equal(b.disabled, false, label + ' is disabled'); b.fire('click'); await settle(); },
    type(sel, value) { const e = box.querySelector(sel); e.value = value; e.fire('input'); },
    escape: () => box.fire('keydown', { key: 'Escape' }),
  };
}

// ---- The button ----------------------------------------------------------------------------------------------
test('button: branch and count; an older runner, or a conversation without a project, shows nothing', async () => {
  const p = await setup(git({ files: [file('a'), file('b')] }));
  assert.equal(p.open.hidden, false);
  assert.equal(p.open.textContent, 'feature/a2');
  assert.match(p.open.attrs['aria-label'], /Harbor, branch feature\/a, 2 changed files/);
  p.state.current = p.conversation('c2', null); p.changed();
  assert.equal(p.open.hidden, true);
  const old = await setup(git(), { 'GET /projects/Harbor/git': refusal(404, 'not_found') });
  assert.equal(old.open.hidden, true);
  assert.deepEqual(old.toasts, []);
});

test('reads: once per opened conversation and once when a run ends, never by itself; late answers are dropped', async () => {
  const p = await setup(git());
  p.changed(); p.changed(); await settle();
  assert.equal(p.reads(), 1);
  p.state.current.conversation.busy = true; p.changed();
  p.state.current.conversation.busy = false; p.changed(); await settle();
  assert.equal(p.reads(), 2);
  const slow = Promise.withResolvers();
  p.routes['GET /projects/Harbor/git'] = () => slow.promise;
  p.state.current = p.conversation('c2'); p.changed();
  Object.assign(p.state, { category: 'personal', current: null }); p.changed();
  slow.resolve(git({ branch: 'late' }));
  await settle();
  p.routes['GET /projects/Harbor/git'] = refusal(404, 'not_found');
  p.state.current = p.conversation('c3'); p.changed(); await settle();
  assert.equal(p.open.hidden, true, 'nothing of the other tab');
});

// ---- Commit ---------------------------------------------------------------------------------------------------
test('commit: exactly the selected files with the stamp that was shown, once; names stay text', async () => {
  const evil = 'src/<b>x</b> & y.js', files = [file(evil), file('b.js'), file('c.js', { status: 'conflict' })];
  const p = await setup(git({ files, ahead: null }), { 'POST /projects/Harbor/git/commit': git({ ahead: 1, stamp: 's2', files: [files[1]] }) });
  await p.show();
  assert.equal(p.box.walk().filter((n) => n.tag === 'b').length, 0);
  assert.match(p.text(), /2 of 3 files selected/);
  const check = p.box.walk().find((n) => n.attrs['aria-label'] === 'Commit b.js');
  check.checked = false; check.fire('change');
  assert.ok(p.button('Commit 1 file'));
  await p.click('Commit 1 file');
  assert.match(p.text(), /Write a commit message first/);
  assert.equal(p.posts().length, 0);
  const message = p.message();
  p.type('#gitMessage', ' Fix it ');
  const go = p.button('Commit 1 file');
  go.fire('click'); go.fire('click');
  assert.equal(p.busy(), true);
  await settle();
  assert.deepEqual(p.posts().map((c) => c.body), [{ message: 'Fix it', paths: [evil], stamp: 's1' }]);
  assert.match(p.foot(), /Committed 1 file as abcdef1/);
  assert.equal(message.value, '');
  assert.equal(p.busy(), false);
});

test('commit: a file that may hold passwords is left out until it is ticked itself', async () => {
  const p = await setup(git({ files: [file('.env', { status: 'added', sensitive: true }), file('a.js', { sensitive: false })] }), { 'POST /projects/Harbor/git/commit': () => refusal(409, 'stale', 'x') });
  await p.show();
  const [env] = p.box.querySelectorAll('.gitCheck input'), all = p.box.querySelector('.gitAll input');
  assert.equal(env.checked, false);
  assert.ok(p.button('Commit 1 file'));
  assert.match(p.box.querySelector('.gitFoot').textContent, /1 file may hold passwords or keys and is not selected/);
  all.checked = true;
  all.fire('change');
  assert.equal(env.checked, false, 'selecting everything leaves it out too');
  env.checked = true;
  env.fire('change');
  assert.match(p.box.querySelector('.gitFoot').textContent, /1 selected file may hold passwords or keys/);
  assert.ok(p.button('Commit 2 files'));
});

test('commit: a refusal keeps the message, also after closing; the project is read again, the write is not repeated', async () => {
  for (const [error, words] of [[refusal(409, 'stale'), /changed since it was read/], [refusal(0, 'network'), /unknown whether the commit was made/], [refusal(409, 'busy', 'An AI is working.'), /An AI is working/]]) {
    const p = await setup(git({ files: [file('a')] }), { 'POST /projects/Harbor/git/commit': error });
    await p.show();
    p.type('#gitMessage', 'Keep me');
    const reads = p.reads();
    await p.click('Commit 1 file');
    assert.match(p.text(), words);
    assert.equal(p.posts().length, 1);
    assert.equal(p.reads(), reads + 1);
    assert.equal(p.message().value, 'Keep me');
    p.escape(); await settle();
    assert.equal(p.box.open, false);
    assert.equal(page.activeElement, p.open, 'the focus is back on its button');
    await p.show();
    assert.equal(p.message().value, 'Keep me');
  }
});

test('while an AI works in the project nothing can be committed or updated', async () => {
  const p = await setup(git({ files: [file('a')] }));
  await p.show();
  p.state.current.conversation.busy = true; p.changed();
  assert.equal(p.button('Commit 1 file').disabled, true);
  assert.match(p.foot(), /An AI is working in this project/);
  const q = await setup(git({ ahead: 1, busy: true }));
  await q.show();
  assert.equal(q.button('Push to example/harbor · feature/a').disabled, true);
});

// ---- Push, update, pull request ---------------------------------------------------------------------------------
test('push: asks first with repository and branch, warns on the default branch, Escape means no, one yes is one request', async () => {
  const p = await setup(git({ branch: 'main', ahead: 2 }), { 'POST /projects/Harbor/git/push': { id: 'j1', state: 'running' } });
  await p.show();
  await p.click('Push to example/harbor · main');
  assert.match(p.foot(), /Push 2 commits to example\/harbor, branch main\?.*default branch/);
  assert.equal(page.activeElement, p.button('Cancel'));
  p.escape();
  assert.equal(p.box.open, true);
  assert.equal(p.posts().length, 0);
  await p.click('Push to example/harbor · main');
  const go = p.button('Push to main');
  go.fire('click'); go.fire('click');
  await settle();
  assert.deepEqual(p.posts().map((c) => c.body), [{ remote: 'example/harbor', branch: 'main', sha: head.sha }]);
  assert.match(p.foot(), /Pushed to example\/harbor · main/);
});

test('push: its result and the next step come together, never an offer to push again', async () => {
  let state = git({ upstream: false, ahead: null, behind: null }), release;
  const p = await setup(state, { 'GET /projects/Harbor/git': async () => { if (release !== undefined) await new Promise((r) => { release = r; }); return state; },
    'POST /projects/Harbor/git/push': { id: 'j1', state: 'running', message: null } });
  await p.show();
  await p.click('Push to example/harbor · feature/a');
  release = null;
  state = git();
  p.button('Push').fire('click');
  while (!release) await settle();
  assert.match(p.text(), /Pushing to/);
  assert.ok(!p.button('Push to example/harbor · feature/a'));
  release();
  await settle();
  assert.match(p.text(), /Pushed to example\/harbor/);
  assert.ok(p.button('Create pull request'));
});

test('push: the question goes away when the commit it named is no longer the newest', async () => {
  const s = git({ ahead: 1 }), p = await setup(s);
  await p.show();
  await p.click('Push to example/harbor · feature/a');
  s.head = { ...head, sha: 'ffff' };
  p.routes['GET /projects/Harbor/git'] = { ...s };
  await p.view.read('Harbor');
  assert.equal(p.button('Push'), undefined);
});

test('a failed job says why; a result after the dialog is closed is told in a toast', async () => {
  const p = await setup(git({ ahead: 1 }), { 'POST /projects/Harbor/git/push': { id: 'j1', state: 'running' }, 'GET /github/jobs/j1': { id: 'j1', state: 'failed', message: 'GitHub refused it.' } });
  await p.show();
  await p.click('Push to example/harbor · feature/a');
  await p.click('Push');
  assert.match(p.text(), /GitHub refused it\./);
  const slow = Promise.withResolvers();
  p.routes['GET /github/jobs/j1'] = () => slow.promise;
  await p.click('Push to example/harbor · feature/a');
  await p.click('Push');
  p.escape(); await settle();
  slow.resolve({ id: 'j1', state: 'done' });
  await settle();
  assert.deepEqual(p.toasts, ['Harbor: Pushed to example/harbor · feature/a.']);
});

test('not connected: push offers the connection instead, and a refusal for it does too', async () => {
  const p = await setup(git({ ahead: 1 }), {}, { github: { connected: false, name: 'a', email: 'b' } });
  await p.show();
  assert.match(p.foot(), /Connect GitHub to push/);
  await p.click('Connect GitHub');
  assert.deepEqual(p.toasts, ['opened GitHub']);
});

test('update: one request; branches that both moved are sent to a new branch', async () => {
  const p = await setup(git({ behind: 2 }), { 'POST /projects/Harbor/git/pull': { id: 'j1', state: 'running' } });
  await p.show();
  await p.click('Update from GitHub');
  assert.deepEqual(p.posts().map((c) => c.body), [{ remote: 'example/harbor', branch: 'feature/a' }]);
  const both = await setup(git({ behind: 2, ahead: 1 }));
  await both.show();
  assert.equal(both.button('Update from GitHub'), undefined);
  assert.ok(both.button('New branch'));
});

test('pull request: names where it goes, keeps the texts after a refusal, and links only to github.com', async () => {
  let answer = refusal(502, 'github', 'A pull request already exists.');
  const p = await setup(git(), { 'POST /projects/Harbor/git/pull-request': () => answer });
  await p.show();
  await p.click('Create pull request');
  assert.match(p.foot(), /Opens in example\/harbor, from feature\/a into main/);
  p.type('#gitPullTitle', 'Tides'); p.type('#gitPullBody', 'Why');
  await p.click('Create pull request');
  assert.match(p.text(), /already exists/);
  assert.equal(p.box.querySelector('#gitPullTitle').value, 'Tides');
  assert.equal(p.box.querySelector('#gitPullBody').value, 'Why');
  answer = { number: 12, url: 'https://github.com/example/harbor/pull/12' };
  await p.click('Create pull request');
  assert.deepEqual(p.posts().at(-1).body, { remote: 'example/harbor', head: 'feature/a', base: 'main', title: 'Tides', body: 'Why', draft: false });
  const a = p.box.querySelector('a');
  assert.equal(a.attrs.href, answer.url);
  assert.equal(a.attrs.rel, 'noopener noreferrer');

  const q = await setup(git(), { 'POST /projects/Harbor/git/pull-request': { number: 1, url: 'https://example.com/x' } });
  await q.show();
  await q.click('Create pull request'); await q.click('Create pull request');
  assert.equal(q.box.querySelector('a'), null);
});

// ---- Branches and other states -------------------------------------------------------------------------------------
test('branch menu: switches and makes; a refused new name stays with its reason; Escape closes only the menu', async () => {
  let answer = refusal(409, 'would_overwrite', 'Commit your changes first.');
  const p = await setup(git({ files: [file('a')] }), { 'POST /projects/Harbor/git/branch': () => answer });
  await p.show();
  const menu = p.box.querySelector('#gitMenu'), opener = p.box.querySelector('.gitBranch');
  opener.fire('click');
  p.escape();
  assert.equal(menu.hidden, true);
  assert.equal(p.box.open, true);
  assert.equal(page.activeElement, opener);
  opener.fire('click');
  p.type('#gitNewBranch', 'a b');
  menu.querySelector('form').fire('submit');
  assert.match(menu.textContent, /without spaces/);
  p.type('#gitNewBranch', 'feature/b');
  menu.querySelector('form').fire('submit'); await settle();
  assert.match(menu.textContent, /Commit your changes first/);
  assert.equal(p.box.querySelector('#gitNewBranch').value, 'feature/b');
  answer = git({ branch: 'main' });
  menu.querySelectorAll('.gitBranches button').find((b) => b.attrs.title === 'main').fire('click'); await settle();
  assert.deepEqual(p.posts().map((c) => c.body), [{ name: 'feature/b', create: true }, { name: 'main', create: false }]);
  assert.match(p.foot(), /Switched to main/);
});

test('not a repository points to cloning; a problem is said in plain words', async () => {
  const p = await setup(git({ repository: false, branch: null, head: null }));
  await p.show();
  assert.ok(p.button('Clone from GitHub'));
  const q = await setup(git({ repository: false, problem: 'Its .git is a link.' }));
  await q.show();
  assert.match(q.text(), /Its \.git is a link\./);
  assert.equal(q.button('Clone from GitHub'), undefined);
  const merge = await setup(git({ problem: 'A merge is not finished here.', files: [file('a')] }));
  await merge.show();
  assert.match(merge.text(), /new/, 'the changes can still be looked at');
  assert.match(merge.foot(), /A merge is not finished here\./);
  assert.equal(merge.button('Commit 1 file'), undefined);
  assert.equal(merge.box.querySelector('.gitBranch').disabled, true);
});

// ---- The connection and clone ------------------------------------------------------------------------------------------
async function connection(routes, github = { connected: false, login: null, name: '', email: '', expiresAt: null }) {
  const p = await setup(git(), { 'GET /github': github, ...routes });
  const settings = new FakeNode('dialog'), prompt = new FakeNode('dialog');
  page.body.append(settings, prompt);
  const said = [];
  const s = {
    btn: (text, onclick, cls) => dom.h('button', { class: cls, onclick, text }), note: (text) => dom.h('p', { text }), actions: (...b) => dom.h('div', {}, b), field: (label, input) => dom.h('label', {}, label, input),
    form: (fields, label, submit) => dom.h('form', { onsubmit: submit }, fields, dom.h('button', { type: 'submit', text: label })), close() { settings.replaceChildren(); },
    page(title, contents) { dom.fill(settings, dom.h('h2', { id: 'settingsTitle', text: title }), contents); },
    async run(task, success) { try { success(await task()); } catch (e) { said.push(e.message); } },
  };
  let submit;
  Object.assign(p.ctx, { settings: s, files: { loadRoots() {}, navigate: (path) => said.push('to ' + path) } });
  Object.assign(p.ctx.ui, { promptBox: prompt, problem() {}, form(title, body, ok, go) { dom.fill(prompt, dom.h('form', {}, body, dom.h('button', { 'data-do': 'cancel' }))); prompt.open = true; submit = go; } });
  const find = prompt.querySelector.bind(prompt);
  prompt.querySelector = (q) => (q.includes('data-do') ? prompt.walk().find((n) => n.attrs['data-do'] === 'cancel') : find(q));
  p.ctx.github = githubView(p.ctx);
  return { ...p, github: p.ctx.github, settings, prompt, said, submit: () => submit() };
}

test('token: a password field that is emptied at once and never filled back; it goes in one body and nowhere else', async () => {
  let answer = refusal(400, 'bad_token', 'GitHub refused this token.');
  const p = await connection({ 'PUT /github': () => answer });
  await p.github.open(); await settle();
  const field = () => p.settings.walk().find((n) => n.attrs.type === 'password');
  assert.equal(field().attrs.autocomplete, 'off');
  const link = p.settings.querySelector('a');
  assert.deepEqual([link.attrs.href, link.attrs.rel], [rules.TOKEN_PAGE, 'noopener noreferrer']);
  const send = async () => { field().value = 'sample-token'; const f = p.settings.querySelector('form'); f.fire('submit'); assert.equal(field().value, ''); f.fire('submit'); await settle(); };
  await send();
  assert.deepEqual(p.said, ['GitHub refused this token.']);
  answer = { connected: true, login: 'harbor-dev', name: 'Harbor', email: 'h@example.com', expiresAt: null, token: 'sample-token' };
  await send();
  const puts = p.calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => c.body), [{ token: 'sample-token' }, { token: 'sample-token' }]);
  assert.match(p.settings.textContent, /Connected as harbor-dev/);
  assert.equal(field().value, '');
  assert.doesNotMatch(JSON.stringify([p.github.state(), p.toasts, p.said, p.calls.map((c) => c.url)]), /sample-token/);
});

test('connections: an older runner shows no GitHub row and no clone', async () => {
  const p = await connection({ 'GET /github': refusal(404, 'not_found') });
  const slot = p.github.slot();
  page.body.append(slot);
  await settle();
  assert.equal(slot.textContent, '');
  assert.equal(p.github.state(), null);
});

test('clone: the project name follows the repository until it is typed; the job is followed to the new project', async () => {
  const p = await connection({ 'POST /github/clone': { id: 'j1', state: 'running' } });
  p.github.clone();
  const repo = p.prompt.querySelector('#cloneRepo'), project = p.prompt.querySelector('#cloneProject');
  repo.value = 'nonsense'; repo.fire('input');
  assert.match(await p.submit(), /owner\/name/);
  repo.value = 'https://github.com/example/harbor'; repo.fire('input');
  assert.equal(project.value, 'harbor');
  project.value = 'Mine'; project.fire('input');
  repo.value = 'example/pier'; repo.fire('input');
  assert.equal(project.value, 'Mine');
  assert.equal(await p.submit(), undefined);
  assert.deepEqual(p.posts().map((c) => c.body), [{ repo: 'example/pier', project: 'Mine' }]);
  assert.deepEqual(p.said, ['to projects/Mine']);
});

test('clone: a failure is said in the form and keeps it; closing it leaves a toast', async () => {
  const p = await connection({ 'POST /github/clone': { id: 'j1', state: 'running' }, 'GET /github/jobs/j1': { id: 'j1', state: 'failed', message: 'No such repository.' } });
  p.github.clone();
  const repo = p.prompt.querySelector('#cloneRepo');
  repo.value = 'example/pier'; repo.fire('input');
  assert.equal(await p.submit(), 'No such repository.');
  assert.equal(repo.value, 'example/pier');
  const pending = p.submit();
  p.prompt.open = false;
  await pending;
  assert.deepEqual(p.toasts, ['example/pier: No such repository.']);
});
