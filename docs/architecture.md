# Architecture

This page describes the parts of AI DevHub and how a message travels through them. It is for people who run,
extend or review the code. For installing and operating the system, see [server/README.md](../server/README.md).

## The parts

```
browser
   |  HTTPS
   v
nginx
   |-- pages and API ---------------> PHP-FPM site (checked first: session, CSRF, origin, route list)
   |                                      |-- root helpers: tabs, firewall openings, the server's state
   |                                      |-- unix socket per tab (/run/aiws/<tab>/http.sock)
   |-- live streams, uploads, downloads (checked by PHP once, then passed on)
   |
   v
runner for each tab (Node.js, its own Linux user, e.g. ai-work)
   |  its own SQLite store, conversation folders, skills, MCP servers,
   |  SSH agent for the turn, sign-in state
   |
   |  one bubblewrap box per AI turn, in the tab's network namespace
   |  (the firewall filters what leaves it)
   v
vendor program: claude | codex | agy  -->  the vendor's own service
```

The installer runs one runner per tab. Each tab adds the same parts again, with its own Linux user, folders,
network namespace and socket.

### Browser

The workspace is a set of plain browser modules. `site/public/js/` holds the logic (API calls, the snapshot and the
live stream, reconnects, the files and MCP and skills views), and `site/public/app/` holds the page's design and its
own modules. The page's scripts come from the site only; no inline script is allowed.

### nginx

nginx terminates HTTP (and HTTPS, when the installer set it up), serves the static files, and passes requests on. It
does three things with care:

- The live stream (`/live/<tab>/conversations/<id>/events`) is checked by PHP once (`auth_request`), then passed
  straight to the tab's runner without buffering.
- Uploads (`/api/<tab>/fs/upload`, and the pieces of a large upload) are checked by PHP first, then streamed to the
  runner as they arrive, without being held on disk.
- Downloads of project files and zips are checked by PHP, then sent by nginx from the runner (`X-Accel-Redirect`), so
  the bytes go from the runner to the browser through nginx and do not pass through PHP.

Everything else goes to PHP-FPM.

### The site (PHP)

The site (`site/src/`) does the things that need the owner's session:

- sign-in and setup (password, optional authenticator app, or single sign-on), sessions, CSRF tokens and the origin check;
- the route allow-list (`routes.php`): only the runner routes the browser needs are passed on;
- the tab registry (`tabs.php`), read from `/etc/aiws/tabs.json`;
- the account and tab changes, which it asks the root helper to make;
- the Server page (`ops.php`), which it asks another root helper for.

The site never runs vendor programs and never reads the vendors' sign-in files.

### The root helpers

Three small programs run as root and are started by systemd only when a request arrives:

- `aiws-tabd` adds, renames, orders and removes tabs. It creates or removes a tab's Linux user, folders, network
  namespace, firewall rules and runner, and undoes a failed step.
- `aiws-allowd` opens and closes single private addresses and ports for one tab, when the tab's AI or a connected
  server needs them.
- `aiws-opsd` tells how the server is doing: the tabs, the services, the tools, the backups and the machine. It alone
  decides what counts as a problem and writes the sentences; the page only shows them. It also starts a backup or the
  install of a tool, each as its own systemd unit, and does not wait for it.

Each helper accepts requests only from the web server's user and root (`aiws-tabd`, `aiws-opsd`) or from the tab's own
user for its own tab (`aiws-allowd`). Requests are checked, and every change is logged.

For the Server page, `aiws-opsd` asks each runner `GET /about` (its version, its database schema and when it started) and
`GET /activity`, reads systemd and the status files the other commands leave in `/var/lib/aiws/`, and builds one answer. The
site checks its shape once more (`GET /api/account/server`).

### The runner (one per tab)

The runner (`runner/src/`) is a Node.js process that runs as the tab's Linux user. It owns the tab's data:

- `store.ts` keeps conversations, messages, the event log, approvals, files, MCP servers, servers and sign-ins in SQLite.
- `api.ts` is the runner's HTTP API on its unix socket. The contract for it is `contract.ts`.
- `engine.ts` runs the turns: it plans the steps for each mode, starts the adapters, collects what they report, stores
  it and publishes each change as an event with a sequence number.
- `files.ts` and `uploads.ts` handle the project and conversation files, and make sure no path leaves its folder.
- `skills.ts`, `mcp*.ts`, `servers.ts`, `ssh.ts` and `signin.ts` handle skills, MCP servers, SSH servers and sign-ins.

### Adapters and the box

Each vendor has an adapter in `runner/src/adapters/` (`claude.ts`, `codex.ts`, `agy.ts`). An adapter starts its vendor
program for one turn, speaks the program's own protocol, and turns what the program reports into the runner's events
(text, tool use, approvals, images, limits, the model that answered).

Every vendor program runs inside a box made by `sandbox.ts` (bubblewrap): read-only system folders, an empty home, the
conversation's folder mounted at its own path, the program's own state folder, the skills read-only, and nothing else of
the host. The box shares the tab's network namespace, and the firewall filters what leaves it.

The vendor programs themselves are installed under `/opt/ai-cli` by the nightly update (`server/update-cli.sh`), and
linked into `/usr/local/bin`.

## How a message travels

1. **The message is sent.** The browser posts the message, with any attached files, to
   `POST /api/<tab>/conversations/<id>/messages`. nginx passes it to PHP, which checks the session, the CSRF token and
   the origin, and passes the JSON body to the tab's runner.
2. **The runner plans the work.** `engine.ts` stores the message and plans the steps for the conversation's mode:
   one step for Solo, one step per AI for Round table, one answer per AI plus a merge for Compare, and the lead's work
   with advice for Lead. In Team mode the lead can call `assign` to start another member's turn. The runner keys
   sessions by member ID, queues writing assignments and runs up to three readers concurrently. Only the lead gets
   the assignment tool. A direct @mention starts a single member turn. The folder, project, skills and connected servers
   are fixed for each turn.
3. **An adapter runs the program.** The adapter starts the vendor program in a box for that turn. If the program asks to
   run a command or change a file, the adapter reports an approval, and the turn waits until the owner answers it (or it
   is an advisor's turn, where such requests are refused).
4. **Events are published.** Each text fragment, tool step, approval, image and limit is stored and sent to the browser as
   an event with a sequence number. The browser is connected to `GET /live/<tab>/conversations/<id>/events`, which nginx
   passes straight to the runner. A stream ends after 60 seconds; the browser comes back with the last number it saw and
   gets the missing events.
5. **The answer is stored.** When a step ends (completed, stopped, out of limit, signed out or failed), its message is
   stored in its final state. The next step, if there is one, starts with what the previous AI wrote.
6. **Approvals return.** The browser posts the owner's answer to `POST /api/<tab>/approvals/<id>`, and the runner passes it
   to the waiting turn.

### Messages written while an answer runs

The browser sends these with `when: "break"` or `when: "now"`; without `when`, a busy conversation answers 409. The
runner stores each one in the table `waiting` first, and it leaves that table in the same transaction that makes it a
message of the conversation. So it is delivered once, or it is still in the list.

| State | Meaning |
| --- | --- |
| `waiting` | It goes at the next break, or as the next message. |
| `handed` | The running program was given it (`TurnHandle.say`), and has not said yet that it was read. Stored before the hand-over. |
| `held` | Not sent. Only the owner sends it, edits it or removes it. |

- **Inside the answer.** Only when one AI holds the main turn and nobody answers after it. Claude Code gets another user
  line and repeats it when it reads it (`--replay-user-messages`). Codex gets `turn/steer` as soon as its current text is
  complete, because steering cuts off text that is being written. The adapter then reports `said`, and the message is
  stored with `into`: the answer it stands in and the offset in its text. When the program did not take it, the adapter
  reports `unsaid` and the message waits on. Antigravity has no way to do this.
- **As the next message.** When a run ends well, the first waiting message starts the next one. After a stop, a failure,
  a limit, a sign-out or a restart, all of them become `held`.
- **Send now** stops the run and starts the chosen message; the others keep waiting behind it.
- **Uncertain.** When a run ends with a message still `handed`, nobody knows if it was read. It becomes `held`, says so,
  and is not sent again by itself.

The whole list goes to the browser as the live event `waiting`. Files of a waiting message are reserved for it. Other AIs
see a message that was read inside an answer in their history, marked as said while that answer was being written.

A conversation's snapshot (`GET /api/<tab>/conversations/<id>`) and its event stream are read together, so the page never
misses a change.

## Where things are stored

| What | Where |
|---|---|
| Tab registry | `/etc/aiws/tabs.json` (written only by `aiws-tabd`) |
| Site settings | `/etc/aiws/site.php` |
| Site database (accounts, sessions) | `/var/lib/aiws/site/` |
| A tab's data (conversations, messages, events) | `/home/ai-<tab>/data/` |
| A tab's conversation folders and projects | `/home/ai-<tab>/work/`, `/home/ai-<tab>/projects/` |
| A tab's vendor sign-ins | `/home/ai-<tab>/.claude`, `.codex`, `.gemini` and its keyring (written by the programs) |
| A runner's socket | `/run/aiws/<tab>/http.sock` |
| Removed tabs | `/var/lib/aiws/removed/` |
| Logs | `/var/log/aiws/` |
| Backups | `/var/backups/aiws/` |

For the settings in `/etc/aiws`, see [configuration.md](configuration.md).
