# Contributing

Thank you for looking at AI DevHub. This page explains how to run the tests, where things are, and what a good
change looks like. For what the product does, read [README.md](README.md); for the security model, read
[SECURITY.md](SECURITY.md).

## Before you start

- Open an issue first for a larger change, so the approach can be agreed before the work is done.
- For a security problem, do not open an issue: follow [SECURITY.md](SECURITY.md).

## Code layout

```
runner/                 the runner: one Node.js process per tab (TypeScript, run directly by Node: no build step)
  src/contract.ts       the shared contract: every type and HTTP route the runner and the site agree on
  src/engine.ts         turns, the four modes, approvals, the event log, sign-ins
  src/api.ts            the runner's HTTP API on its unix socket
  src/store.ts          SQLite storage for one tab
  src/adapters/         one adapter per vendor program (claude, codex, agy), and what they share
  src/sandbox.ts        the bubblewrap arguments for one AI process
  src/mcp*.ts           MCP servers: the registry, the catalogue, the limits, OAuth
  src/skills.ts         skills: the library, imports, the folder mounted for a turn
  src/servers.ts, ssh.ts  servers over SSH: keys, host keys, the agent for a turn
  src/git.ts            Git in a project: state, diff, branch, commit, in a box without network
  src/github.ts, git-net.ts  the GitHub connection and pull requests; clone, push and pull
  src/signin.ts         signing the AIs in from the page
  src/files.ts, uploads.ts  the project and conversation files
  src/box/              scripts that run inside the box (git front, plain diff, the runner's own git work)
  dev/                  developer tools: cli-check.ts (the check run before a vendor program is switched in) and
                        live.ts (a hand-run check of the real adapters; it makes small real calls and uses your subscription)
  test/                 the tests (node:test)
site/                   the web site (PHP 8.4)
  src/                  the site: configuration, sessions, sign-in, passwords, tabs, routes, runner client
  public/               the front controller (index.php), the browser code (js/, app/) and styles
  bin/                  the root commands: aiws-setup-link, aiws-reset-password
  tests/                the tests and the development server
server/                 installation and operations (Debian 13)
  install.sh            the installer; lib/install-options.sh holds its options
  nginx/, php/, systemd/  the templates and units the installer renders
  bin/                  the helpers: aiws-tabd, aiws-allowd, aiws-opsd, aiws-firewall, aiws-backup, aiws-restore, aiws-offsite, aiws-upgrade, ai-login and others
  update-cli.sh         the nightly, verified update of the vendor programs
  blender/, craft/      the optional tools
  tests/                the server tests (run on an installed server, as root)
docs/                   the documentation
```

`runner/src/contract.ts` is the agreement between the runner and the site. A change to it changes both sides: say so in
the change, and update the site's routes (`site/src/routes.php`) when a route changes.

## Running the tests

Run the tests that match what you changed. Most of them need nothing but the repository.

**Runner** (Node.js 24 or later; there are no dependencies to install):

```
cd runner
npm test
```

Some sandbox tests in `runner/test/sandbox/` need bubblewrap and unprivileged user namespaces, so they run on Linux.
`runner/test/sandbox/run-on-server.sh` runs them on an installed server.

To run a runner without the vendor programs, set `AIWS_FAKE=1`: it uses scripted stand-ins with the same interface.
A runner can also listen on a local TCP port (`AIWS_PORT`) instead of a unix socket, which is useful on a Windows
development machine. `AIWS_SANDBOX=off` runs the vendor programs without the box. Use it on a developer machine only,
never on a server.

**Site, unit tests** (PHP 8.4 CLI with SQLite, cURL and mbstring):

```
php site/tests/run.php unit
```

**Site, browser code** (Node.js, the same as for the runner):

```
node --test site/tests/js/*.test.mjs
```

To check the Team view in a browser, run `python3 -m http.server 8080 --bind 127.0.0.1 --directory site`
from the repository root and open `http://127.0.0.1:8080/tests/team-view.html`. The page should show
**Passed** above the sample chat. It uses local fixtures and makes no AI calls.

**Site, integration tests.** These start nginx, PHP-FPM, a mock sign-in provider and mock runners from the same
templates the installer uses. Run them as root on a Debian 13 machine that has the packages the installer installs:

```
php site/tests/run.php integration
```

`php site/tests/run.php all` runs everything. A filter name as the second argument runs only the matching tests.

To try the site in a browser with the same mock runners, start the development server with
`AIWS_TEST_PORT=18080 AIWS_TEST_OIDC_PORT=18081 php site/tests/dev-server.php`, and open the port from your machine.

**Server tests.** On an installed server, as root, from a copy of the repository:

```
bash server/tests/tabs-test.sh
bash server/tests/tabs-unit-test.sh
bash server/tests/nginx-tabs-test.sh
bash server/tests/install-options-test.sh
bash server/tests/netns-proof.sh
bash server/tests/allowd-test.sh
bash server/tests/opsd-test.sh
bash server/tests/backup-test.sh
bash server/tests/restore-test.sh
bash server/tests/offsite-test.sh
bash server/tests/upgrade-test.sh
bash server/tests/tool-test.sh
bash server/tests/server-test.sh
```

`server-test.sh` runs the installed system and uses the first, second and last tab for a moment; it runs the others
too. The list and the details are in [server/README.md](server/README.md#tests).

## What a good change looks like

- **One concern per change.** A change that fixes a bug, or adds one feature, is easy to review. Keep unrelated
  clean-ups in another change.
- **Tests with behaviour.** A change to behaviour comes with a test in the suite that covers it. A fix comes with a test that
  fails before the fix.
- **No wider reach.** A change must not let an AI reach more than it could before: more folders, more addresses, more
  tabs, more of the host. Changes to the sandbox arguments, the firewall, the root helpers or the sign-in need a test in the
  matching suite, and a note in `SECURITY.md` if the model changes.
- **Settings are documented.** A new or changed setting is added to `site/src/config.php` (with its default),
  `docs/configuration.md` and, where it affects operations, `server/README.md`.
- **Vendor programs.** A vendor program can change its output at any time. Adapter changes are tested against the recorded
  output in `runner/test/adapters/fixtures/`. Add a fixture when a new output shape is handled.
- **Examples use documentation addresses.** Use `example.com` names and the address ranges reserved for documentation
  (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24). Do not commit real host names, addresses, keys, tokens, logs or
  databases.
- **Plain text for people.** Messages the user sees are short, plain English, and say what to do next.
- **Match the file you change.** Keep the style of the surrounding code, and keep comments that explain why.
- **Changelog.** Add a line to `CHANGELOG.md` under the next version.

## Opening a change

1. Make the change on a branch of your own.
2. Run the tests that cover it, and say which ones you ran.
3. Describe what changed and why, what you tested, and anything a reviewer should look at first.

Thank you for helping.
