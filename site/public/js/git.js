// The rules behind the Git dialog, cloning and the GitHub connection: what a repository name or a link may
// look like, the one next step for a project, and following a running job. No looks and no DOM here.
// Contract: the /github and /projects/:name/git routes in runner/src/contract.ts.

export const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new';

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})', NAME = '[A-Za-z0-9._-]{1,100}';
const REPO = new RegExp(`^${OWNER}/${NAME}$`);

/** The text when it is a plain "owner/name", else null. */
export function repoName(text) {
  const t = typeof text === 'string' ? text : '';
  return REPO.test(t) && !/\/\.{1,2}$/.test(t) ? t : null;
}

/** "owner/name" from what a person types or pastes: the name itself or a link to it on github.com. */
export function parseRepo(text) {
  const t = String(text ?? '').trim();
  const link = t.match(/^(?:https:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)(?:[/?#]\S*)?$/i);
  return repoName((link ? link[1] + '/' + link[2] : t).replace(/\.git$/i, ''));
}

/** A link from the server, only when it really leads to github.com; else null. */
export function githubLink(url) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return null;
  try {
    const u = new URL(url);
    return u.origin === 'https://github.com' && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/** Why this can't be a new branch's name; '' when it can. Git has the last word. */
export function branchProblem(name, branches = []) {
  if (!name) return 'Enter a name for the branch.';
  if (branches.includes(name)) return `“${name}” already exists. Pick it from the list.`;
  if (name.length > 200 || /[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|^[-/.]|\/\.|[/.]$|\.lock(\/|$)|^@$|^HEAD$/.test(name)) {
    return 'Use letters, digits, hyphens and slashes, without spaces.';
  }
  return '';
}

/** Whether the open branch is the repository's default one. Unknown: main and master count as it. */
export const onDefault = (s) => (s.defaultBranch ? s.branch === s.defaultBranch : ['main', 'master'].includes(s.branch));

/** The one next step for a GitState, with `chosen` files selected for a commit. A repository with a problem
 *  (a merge that is not finished) can be looked at, but nothing is written. */
export function nextStep(s, chosen) {
  if (!s?.repository) return 'none';
  if (s.problem) return 'blocked';
  if (!s.branch) return 'detached';
  if (chosen) return 'commit';
  if (!s.head) return 'empty';
  if (!repoName(s.remote)) return 'local';
  if (s.behind > 0) return s.ahead > 0 ? 'diverged' : 'pull';
  if (!s.upstream || s.ahead > 0) return 'push';
  return onDefault(s) ? 'synced' : 'pull-request';
}

/**
 * Follows running jobs. Only reads are repeated, never the write that started the job. While somebody
 * looks (`watched`) a job is read once a second; after that ever more rarely, only to tell its result.
 * An end nobody can know (the server forgot the job, or can't be reached) has the state 'unknown'.
 */
export function createJobs(client, timers = globalThis) {
  const sleeping = new Set();
  const sleep = (ms) => new Promise((done) => {
    const wake = () => { timers.clearTimeout(timer); sleeping.delete(wake); done(); };
    const timer = timers.setTimeout(wake, ms);
    sleeping.add(wake);
  });
  async function follow(base, job, watched, progress) {
    let unseen = 0, misses = 0, now = job;
    while (now.state === 'running') {
      if (watched()) unseen = 0; else unseen++;
      await sleep(Math.min(60_000, unseen ? 5_000 * 2 ** (unseen - 1) : 1_000 * 2 ** misses));
      try {
        const next = await client.api('GET', `${base}/github/jobs/${encodeURIComponent(job.id)}`, undefined, { timeoutMs: 15_000 });
        if (!['running', 'done', 'failed'].includes(next?.state)) throw new Error('No job state.');
        now = next;
        if (now.state === 'running' && now.message) progress?.(now.message);
        misses = 0;
      } catch (e) {
        if (e.status === 404 || ++misses > 8) return { ...job, state: 'unknown', message: null };
        if (e.code === 'signed_out') await client.whenSignedIn?.();
      }
    }
    return now;
  }
  /** Somebody looks again: the next read is now. */
  const nudge = () => { for (const wake of [...sleeping]) wake(); };
  return { follow, nudge };
}
