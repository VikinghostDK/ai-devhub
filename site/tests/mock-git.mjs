// The Git and GitHub routes of the contract, for the mock runner (in memory): one scripted repository per project.
// A file is changed twice and committed once; a job is done when it is asked about the second time. A project whose name
// starts with "Plain" is no repository. A clone of "octo/missing" fails. The token "wrong" is refused.
import crypto from 'node:crypto';

export function createGit(log) {
  const repos = new Map();
  const jobs = new Map();
  let gh = { connected: false, login: null, name: '', email: '', expiresAt: null };
  const sha = () => crypto.randomBytes(20).toString('hex');
  const json = (res, status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(t) }); res.end(t); return true; };
  const fail = (res, status, code, message) => json(res, status, { error: { code, message } });
  const file = (path, status, additions, deletions, from = null) => ({ path, from, status, additions, deletions, binary: false, sensitive: false });
  const repo = (name) => {
    if (!repos.has(name)) {
      repos.set(name, { repository: true, problem: null, branch: 'main', head: { sha: sha(), subject: 'First commit', at: 1_760_000_000_000 }, remote: 'octo/app', upstream: true, ahead: 0, behind: 0,
        branches: ['main'], defaultBranch: 'main', files: [file('src/a b.txt', 'modified', 1, 1), file('new.txt', 'added', 1, 0)], truncated: false, busy: false, stamp: sha() });
    }
    return repos.get(name);
  };
  const none = { repository: false, problem: null, branch: null, head: null, remote: null, upstream: false, ahead: null, behind: null, branches: [], defaultBranch: null, files: [], truncated: false, busy: false, stamp: '' };
  function job(res, kind, project, message, end = () => {}, state = 'done') {
    const j = { id: crypto.randomUUID(), kind, state: 'running', project, message: null };
    jobs.set(j.id, { j, asked: 0, finish: () => { j.state = state; j.message = message; end(); } });
    return json(res, 202, j);
  }

  async function handle(req, res, url, readBody) {
    const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    const own = p[0] === 'github' || (p[0] === 'projects' && p[2] === 'git');
    if (!own) return false;
    const body = ['POST', 'PUT'].includes(m) ? await readBody() : null;
    log({ method: m, url: req.url, headers: req.headers, body });
    if (p[0] === 'github') {
      if (p.length === 1 && m === 'GET') return json(res, 200, gh);
      if (p.length === 1 && m === 'DELETE') { gh = { ...gh, connected: false, login: null, expiresAt: null }; res.writeHead(204); res.end(); return true; }
      if (p.length === 1 && m === 'PUT') {
        if (body.token === 'wrong') return fail(res, 400, 'bad_token', 'GitHub does not accept this token.');
        if (body.token) gh = { connected: true, login: 'octo', name: gh.name || 'Octo Cat', email: gh.email || '42+octo@users.noreply.github.com', expiresAt: '2027-01-31T08:00:00.000Z' };
        if (body.name !== undefined) gh.name = body.name;
        if (body.email !== undefined) gh.email = body.email;
        return json(res, 200, gh);
      }
      if (p[1] === 'clone' && m === 'POST') {
        return body.repo === 'octo/missing' ? job(res, 'clone', body.project, 'There is no such public repository. If it is private, connect GitHub first.', () => {}, 'failed')
          : job(res, 'clone', body.project, `Cloned ${body.repo}, branch main.`);
      }
      const x = p[1] === 'jobs' && jobs.get(p[2]);
      if (!x) return fail(res, 404, 'not_found', 'No such job.');
      if (++x.asked === 2) x.finish();
      return json(res, 200, x.j);
    }
    const name = p[1];
    if (name.startsWith('Plain')) return m === 'GET' && p.length === 3 ? json(res, 200, none) : fail(res, 409, 'no_repository', 'This project is not a Git repository.');
    const r = repo(name);
    const changed = () => { r.stamp = sha(); };
    if (m === 'GET' && p.length === 3) return json(res, 200, r);
    if (m === 'GET' && p[3] === 'diff') {
      const f = r.files.find((x) => x.path === url.searchParams.get('path'));
      return f ? json(res, 200, { file: f, before: f.status === 'added' ? null : 'one\n', after: 'two\n' }) : fail(res, 404, 'not_found', 'That file has no changes now.');
    }
    if (p[3] === 'branch') {
      if (body.create === r.branches.includes(body.name)) return body.create ? fail(res, 409, 'exists', 'There is already such a branch.') : fail(res, 404, 'no_branch', 'There is no such branch.');
      if (body.create) { r.branches = [body.name, ...r.branches]; }
      Object.assign(r, { branch: body.name, upstream: body.name === 'main', ahead: body.name === 'main' ? 0 : null, behind: body.name === 'main' ? 0 : null });
      changed();
      return json(res, 200, r);
    }
    if (p[3] === 'commit') {
      if (body.stamp !== r.stamp) return fail(res, 409, 'stale', 'The project changed since you looked. Check it again.');
      r.files = r.files.filter((f) => !body.paths.includes(f.path));
      r.head = { sha: sha(), subject: body.message.split('\n')[0], at: Date.now() };
      if (r.upstream) r.ahead++;
      changed();
      return json(res, 200, r);
    }
    if (['push', 'pull', 'pull-request'].includes(p[3]) && body.remote !== r.remote) return fail(res, 409, 'stale', 'The project\'s GitHub repository changed.');
    if (p[3] !== 'pull' && !gh.connected) return fail(res, 409, 'not_connected', 'Connect GitHub first.');
    if (p[3] === 'push') {
      if (body.sha !== r.head.sha) return fail(res, 409, 'stale', 'The branch changed since you looked.');
      return job(res, 'push', name, `Pushed to ${r.remote}, branch ${body.branch}.`, () => Object.assign(r, { upstream: true, ahead: 0, behind: 0 }));
    }
    if (p[3] === 'pull') return job(res, 'pull', name, `Updated ${body.branch} from ${r.remote}.`, () => { r.behind = 0; });
    if (p[3] === 'pull-request') return json(res, 201, { number: 7, url: `https://github.com/${r.remote}/pull/7` });
    return fail(res, 404, 'not_found', 'No such route.');
  }
  return { handle };
}
