# AI DevHub server: operations guide

Everything here is set up by `server/install.sh`. It runs on Debian 13 as root, with systemd, nftables and
unprivileged user namespaces (bubblewrap). Run it from a copy of the repository on the server:

```
bash server/install.sh --host ai.example.com (--tls certbot | --behind-proxy ADDRESS | --tls off) [--with-blender] [--with-craft]
```

| Option | What it does |
|---|---|
| `--host NAME` | The name people use for the site. Needed on the first install. |
| `--tls certbot` | nginx gets a Let's Encrypt certificate itself (certbot asks for an e-mail address and its terms the first time), listens on 443 and sends port 80 to HTTPS. NAME must point at this machine and port 80 must be reachable from the internet. Renewal is certbot's own timer. If no certificate can be had, the installer switches the site off and says why. |
| `--behind-proxy ADDRESS` | A reverse proxy at ADDRESS (IPv4 or IPv6) ends TLS and speaks HTTPS to visitors. nginx listens on port 80 for that address only, takes the visitor's address from its `X-Forwarded-For` (and from no one else), and the site trusts `X-Forwarded-Proto` from it alone. |
| `--tls off` | No TLS, reachable from no other machine: only to check an install. The site answers every page with "HTTPS required" (421), because its cookies need HTTPS, so nobody can sign in until it runs with `--tls certbot` or `--behind-proxy`. |

The first install needs `--host` and one of `--tls certbot`, `--behind-proxy` or `--tls off`: there is no
silent plain-HTTP default, because over plain HTTP nobody could sign in.
| `--with-blender` | Headless Blender as a tool for the AIs (`server/blender/`). |
| `--with-craft` | The Craft apps as tools for the AIs (`server/craft/`), installed and updated nightly. |

The options are checked before anything is installed: `--help` or a wrong option leaves the machine as it
was. On a minimal Debian the installer first adds what its early steps need (PHP's command line, nftables,
jq, perl, iproute2, procps, curl), then loads the firewall before nginx is even installed. If a step fails,
it stops with `install.sh: FAILED in step "…" (line …: the command, exit …)`; run it again after fixing
the cause.

The choices are kept in `/etc/aiws/install.conf`. Running the installer again updates in place: with no
options it keeps what the earlier run chose, and it never touches accounts, tabs, conversations or settings.
An install that has Blender or Craft keeps them updated. A run that names a different way in (for example
`--tls off` after `--behind-proxy`) says `CHANGED from: …`; it rewrites `site_url`, `trusted_proxy` and
`/etc/aiws/http-from` and sets nginx up for the new way in, and changes nothing else. A rerun never
restarts the firewall (it reloads it), so tabs, their networks and their runners go on; a runner is
restarted only when its code or unit changed, and not while one of its conversations is busy. `AIWS_CLI_UPDATE=off` switches the nightly update
of the vendor programs off; `AIWS_RESTART=1` restarts idle runners even when their code did not change, and
`AIWS_RESTART=force` restarts busy ones too.

The install ends with the first-run link (password sign-in): open it within 60 minutes to make the owner
account. nginx keeps `/setup` out of its access log, so the link's token is not written down there. `aiws-setup-link` makes a new one while no account exists. With single sign-on it prints nothing.

## What is where

| Path | What |
|---|---|
| `/opt/aiws/site` | The PHP site and browser code, root-owned. Document root is `public/`. |
| `/opt/aiws/runner` | The runner, one process per tab. |
| `/opt/aiws/server` | These scripts. `ai-login`, `ai-login-all`, `aiws-allow`, `aiws-backup`, `aiws-restore`, `aiws-offsite`, `aiws-upgrade`, `aiws-tool`, `aiws-setup-link` and `aiws-reset-password` are linked into `/usr/local/sbin`. |
| `/etc/aiws/` | root:www-data 0750: the AIs' boxes show `/etc` read-only, so nothing in here is open to them. |
| `/etc/aiws/site.php` | Site settings (sign-in mode, site URL, trusted proxy, single sign-on client). root:www-data 0640. |
| `/etc/aiws/tabs.json` | The tab registry. root 0644, written only by `aiws-tabd`. |
| `/etc/aiws/install.conf` | What the installer's options chose. |
| `/etc/aiws/allow-<tab>` | Local-network addresses that tab's AIs may reach. |
| `/etc/aiws/http-from`, `ssh-from` | Who may reach nginx (80, 443) and SSH (22). |
| `/home/ai-<tab>` | Each tab's Linux user and home (0700): runner data in `data/`, conversations in `work/`, projects in `projects/`, per-turn sockets in `run/`, the AI logins in `.claude`, `.codex`, `.gemini` and a private keyring. |
| `/run/aiws/<tab>/http.sock` | A runner's API. Folder `ai-<tab>:www-data 2750`, so only PHP and nginx can connect. The folder stays while the tab exists. |
| `/run/aiws-tabs.sock`, `/run/aiws-allow.sock`, `/run/aiws-ops.sock` | The three root helpers (socket-activated). |
| `/var/lib/aiws/site` | The site's SQLite. www-data 0700. |
| `/var/lib/aiws/removed/` | Homes of removed tabs (root 0700), kept until you delete them. |
| `/var/log/aiws/` | root's: `tabs.log` (every tab change), `allow.log` (every firewall opening). The helpers write them only as plain root-owned files, never through a link. |
| `/var/log/aiws/php/` | PHP's own: `php-error.log` (www-data). |
| `/run/aiws-lock/` | The helpers' locks (root 0700, made by their units). |
| `/var/backups/aiws/<date>/` | Nightly backups, 7 kept. |
| `/etc/aiws/offsite/` | The settings of the copy on another machine (root 0700): its SSH key, the pinned host key, the public encryption key. In no backup. |
| `/var/lib/aiws/upgrades/` | What `aiws-upgrade` copied before each upgrade (root 0700), 2 kept. |
| `/var/lib/aiws/*-status.json` | What the last backup, off-site copy, upgrade and tool did, for the page. No file or project names. |

## Tabs

Each tab is a Linux user `ai-<id>` with its own home, runner (`aiws@<id>`), network namespace
(`aiws-netns@<id>`) and firewall rules. The registry `/etc/aiws/tabs.json` lists them:

```json
{"version":1,"tabs":[{"id":"work","title":"Work","icon":"case","n":1,"order":0,"created":1797550000}]}
```

`id` matches `^[a-z][a-z0-9-]{1,23}$` and never changes; it is made from the title when the tab is added.
`n` (1 to 250) is the tab's network number: its namespace has `10.88.<n>.2/30`. Numbers are given out in
turn (`last_n` in the registry remembers the last), so a removed tab's number comes back only after the
other 249. At most 12 tabs. A fresh install makes `work` "Work" and `personal` "Personal". These ids are
never used, because they are the site's own addresses: account, activity, api, app, auth, js, live, login,
logout, mcp, programs, session, setup, signin, signout, static, tabs.

Tabs are added, renamed, ordered and removed on the page. The page asks the root helper `aiws-tabd`
(`/run/aiws-tabs.sock`, root:www-data 0660; the daemon serves only the uids of www-data and root). One JSON
line in, one out:

```
{"op":"list"}                                        -> {"ok":true,"tabs":[...]}
{"op":"add","title":"Clients","icon":"people"}       -> {"ok":true,"tab":{...}}
{"op":"rename","id":"clients","title":"…","icon":"…"} -> {"ok":true,"tab":{...}}     title, icon or both
{"op":"order","ids":["work","clients","personal"]}   -> {"ok":true,"tabs":[...]}     every id, once
{"op":"remove","id":"clients"}                       -> {"ok":true}
a refusal or failure                                 -> {"ok":false,"code":"…","message":"…"}
```

Codes: `bad_request`, `bad_title` (a JSON string of 1 to 24 characters, no control characters), `bad_icon`
(1 to 16 letters a to z), `bad_order`, `not_found`, `too_many`, `busy` (something runs in the tab), `unreachable` (its runner
does not answer), `registry` (the registry cannot be read; it is left as it is), `locked`, `not_allowed`,
`failed` (a step failed; everything done before it was undone).

Adding makes the user, home and projects folder, the allow file, the registry entry, reloads the firewall,
starts the namespace and the runner, and waits up to 60 s for the runner to answer. Removing refuses while
the runner reports activity; then it stops the runner and the namespace, drops the registry entry and the
allow file, reloads the firewall, moves the home to `/var/lib/aiws/removed/<id>-<UTC time>` and deletes the
user. Every step is checked and a failure undoes the steps before it. Changes are serialised and logged.

From a root shell: `echo '{"op":"list"}' | perl /opt/aiws/server/bin/aiws-tabd --local`.

**Removed tabs are never deleted.** Their homes stay in `/var/lib/aiws/removed/` (with the conversations,
projects and the AIs' logins) and are in the nightly backup for 7 days after removal. Delete one by hand
when you no longer need it: `rm -rf /var/lib/aiws/removed/<id>-<time>`.

## Signing in to the site

`/etc/aiws/site.php` says `'auth' => 'password'` (the default) or `'oidc'`.

- **Password**: one owner account per install. The first-run link (`aiws-setup-link`) makes it. The only way
  back in after a lost password or second factor is root on the server: `aiws-reset-password`
  (`--disable-2fa` also switches the second factor off).
- **Single sign-on** (`'oidc'`): set `issuer`, `client_id`, `client_secret` and `scope`, and register
  `<site_url>/auth/callback` as the redirect URI at your provider. `aiws-recheck.timer` asks the provider
  about open sessions every 30 s and cuts the live streams of ended ones (nginx reload; old workers close
  their streams within 10 s; the runner also ends every stream after 60 s).

Every write needs the session's CSRF token in `X-CSRF-Token` and must come from the site's own origin.

## Signing the AIs in

Each tab signs in to each AI once, on the page: the tab's runner starts the vendor's own sign-in and the
page shows its link and passes on the code you type. Nothing of the vendors' is changed, read or stored.

The fallback, as root:

```
ai-login <tab> claude      # claude auth login --claudeai
ai-login <tab> chatgpt     # codex login --device-auth
ai-login <tab> gemini      # agy login --no-browser
ai-login-all               # every sign-in that is still missing, tab by tab
```

`ai-login` runs the vendor's command as `ai-<tab>` with the runner's exact settings (`CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, self-update off; Gemini through the tab's private keyring), then asks the runner to look again.

## Units and timers

- `aiws@<tab>`: the runner, as `ai-<tab>`, in its namespace, `MemoryMax=4G`, restarts on failure. It
  requires `aiws-firewall`, so no runner runs without the firewall.
- `aiws-check@<tab>`: built by install.sh from `aiws@.service` with the same hardening and a bubblewrap test
  as ExecStart. install.sh runs it for every tab and stops if it fails. Options measured to break the nested
  sandbox are listed in the unit file.
- `aiws-netns@<tab>`: the tab's network namespace `aiws-<tab>`.
- `aiws-firewall`: the nftables table `inet aiws`, rebuilt from the registry (`aiws-firewall show` prints it).
- `aiws-tabs.socket`, `aiws-allow.socket`, `aiws-ops.socket`: the root helpers, one short-lived process per request.
  The last one is `aiws-opsd`, behind the Server page; what the page gets:
  `echo '{"op":"status"}' | perl /opt/aiws/server/bin/aiws-opsd --local | jq`.
- `aiws-recheck.timer` (single sign-on), `aiws-backup.timer` (03:30), `aiws-cli-update.timer`,
  `aiws-craft-update.timer` (with `--with-craft`).
- `aiws-offsite`: started by `aiws-backup` when a backup was good; does nothing until `aiws-offsite setup` was run.
- `aiws-tool@<id>`: installs or updates one tool (below).

```
systemctl status 'aiws@*'
journalctl -u aiws@work -f
systemctl restart aiws@work
```

install.sh restarts a runner only when its code or unit changed (or it is not running), and not while one
of its conversations is busy: it says so and leaves it.

## Firewall and network namespaces

Each runner runs in its own network namespace (a veth pair, `10.88.<n>.2/30` inside, no IPv6), so loopback
and abstract unix sockets are not shared between tabs. What a tab's AIs send leaves through its veth and is
filtered by interface: the DNS servers in `/etc/resolv.conf`, the tab's allow file and openings, and the
internet; never 10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16, another tab or this machine. Processes
of `ai-*` users outside the namespace (`ai-login`) are filtered by owner the same way.

Input: nothing at all from a tab's interface (a tab never reaches this machine: not SSH, not nginx, nothing;
its name lookups go out to the resolvers in `/etc/resolv.conf` like the rest of its traffic). Then SSH from
`/etc/aiws/ssh-from`, ports 80 and 443 from `/etc/aiws/http-from`, ICMP, DHCP and established traffic;
everything else is dropped. When a tab is added or its namespace starts, the connection tracking of its
address is cleared (`conntrack`), so nothing of an earlier tab is ever taken for an established connection. A new install allows SSH from anywhere (so a machine
reached over the internet is never locked out): narrow `ssh-from` to your own networks, then
`systemctl reload aiws-firewall`.

To let a tab reach a machine on your network, put its address in `/etc/aiws/allow-<tab>` (one per line) and
reload the firewall. Connected servers open their own address and port while in use, through
`aiws-allow` (no sudo; the runner keeps NoNewPrivileges):

```
/usr/local/sbin/aiws-allow <open|close> <tab> <IPv4> <port>
```

`aiws-allowd` knows the caller from the socket: `ai-<tab>` may change only its own tab, root any. It
accepts one plain dotted private IPv4 address (no ranges, names or leading zeros), never the router (read
from the default route), the tabs' own networks or this machine, and ports 1 to 65535. Openings are kept as
`address port` lines in the allow file and in the nftables set `allowp_<tab>` (`-` written `_`), so they
survive reloads and reboots. A close is reported only when the firewall really dropped it.

```
nft list set inet aiws allowp_work      # what is open for the tab "work"
```

## Behind a reverse proxy

With `--behind-proxy ADDRESS` nginx's realip module takes the visitor's address from `X-Forwarded-For`, from
that address only (`/etc/nginx/conf.d/aiws-proxy.conf`), so the sign-in rate limit and the logs count
visitors, not the proxy. PHP gets the visitor as `REMOTE_ADDR` and the proxy itself as `AIWS_PEER_ADDR`. The
proxy must append the visitor to `X-Forwarded-For`, pass `Host` and `X-Forwarded-Proto: https`, allow 50 MB request
bodies on `/api/*/conversations/*/files` and `/api/*/skills/import` (and up to 95 MB on
`/api/*/fs/upload/*`, the pieces of a large upload), and must not buffer `/live/` (keep the read timeout well
above the runner's 15 s keep-alive). Some proxies limit request bodies to 100 MB; the page sends files over
90 MB in pieces.

The address of a page preview (`/preview/<token>/`, and `/api/<tab>/preview/<token>` when it is closed) holds the
preview's only key. nginx here does not log it; switch the proxy's access log off for these two paths as well. The proxy must
not add or replace a `Content-Security-Policy` or `X-Frame-Options` on `/preview/`.

## Files and uploads

- `/api/<tab>/fs/file` and `/fs/zip`: PHP checks the session and the path, then hands over with
  `X-Accel-Redirect` to an internal nginx location that streams from the runner. nginx decides inline or
  download: only raster images, plain text and PDF may be inline; every file gets `nosniff` and a sandboxing
  CSP.
- `POST /api/<tab>/fs/upload` (up to 2 GB) and `PUT /api/<tab>/fs/upload/<id>?offset=<n>` (one piece): nginx
  asks PHP first (`auth_request`), then streams the body to the runner as it arrives.
- `GET /preview/<token>/<path>` (page previews): PHP checks the token, never a cookie, and hands over with
  `X-Accel-Redirect` to the named location `@aiws_preview`, which streams the file from the runner's `/fs/preview`.
  nginx sets the sandboxing headers on every answer, its own errors included, drops the runner's, and writes nothing to a
  log. The policy comes from PHP in `X-Aiws-Preview-Csp`; without one a policy that allows nothing is sent.
  `/api/<tab>/preview/` (closing one) goes to PHP, unlogged too.
- A tab that does not exist answers 404 on these addresses and on `/live/`; a tab whose runner is down, 502.
  Tabs come and go without an nginx reload.

## Vendor programs: the nightly update

`aiws-cli-update.timer` runs `server/update-cli.sh update`: new versions side by side in `/opt/ai-cli`,
staged and verified by the unprivileged account `aiws-cliupd`, copied by root without being run, checked in
the box with no network by `aiws-clicheck`, and switched by the links in `/usr/local/bin` only when the check
passes and no turn runs. Status: `/var/lib/aiws/cli-status.json`. The first install takes the same way.

## Tools: installing or updating one

`aiws-tool <id>` (or `systemctl start aiws-tool@<id>`, with its output in the journal) does one of:

| Id | What |
|---|---|
| `programs` | The nightly update of the vendor programs, now. |
| `blender` | Installs Blender, like `install.sh --with-blender`. |
| `craft` | Installs or updates the Craft apps and turns their nightly update on, like `install.sh --with-craft`. |
| `documents` | The image, OCR and document tools from apt (`server/lib/document-tools.txt`, the list `install.sh` uses). |

Blender and Craft are then written down in `/etc/aiws/install.conf`. Result: `/var/lib/aiws/tool-status.json`.

## Backups and restore

`aiws-backup` (nightly) keeps, per tab, only the runner's own data: `data/` (each SQLite file as an SQL dump
made by the tab's own user, plus the other files there), `work/` and `projects/`, without the dot-folders
(the AIs' logins and the keyring) and without `node_modules`, `.venv`, `__pycache__` and `.cache` (listed in
the day's `excluded.log`). Removed tabs' folders are backed up the same way for 7 days. Backups are root-only
in `/var/backups/aiws/<date>/`; 7 days are kept, and none is written when less than 5 GB is free
(`AIWS_BACKUP_KEEP`, `AIWS_BACKUP_MIN_FREE_GB`).

| In a day's folder | What |
|---|---|
| `<tab>/` | `data/*.sql.gz`, `data-other.tar.gz`, `work.tar.gz`, `projects.tar.gz` |
| `_removed/<id>-<time>/` | The same, of a removed tab. |
| `_system/` | `site.sql.gz` (the site's accounts and sessions) and `etc-aiws.tar.gz` (`/etc/aiws`, without `offsite/`). They hold password hashes and the single sign-on secret. |
| `manifest.json` | Every part with its size, SHA-256, number of entries and database schema, and whether the day is whole. |
| `excluded.log` | The cache folders that were left out. |

A day is made in `.partial-<date>` and gets its name when it is finished. Before that every part is read back from the disk:
its checksum, the archive to its end, and each dump loaded into a throwaway database by the account `aiws-verify`, which has
no network. A part that fails marks the day as not whole (`"ok": false`, exit code 1) and the others go on. A day that is not
whole never replaces a good one of the same date, and the newest good day is kept however old it is. A part equal to
the newest good day's is a hard link to it. "changed while copied" in the list is a note, not an error: a file was written at that moment.

`aiws-restore` puts a backup back:

```
aiws-restore list                  # the days, whether each is good, tabs and sizes
aiws-restore test [day]            # unpacks everything in a throwaway folder and compares; changes nothing
aiws-restore tab <id> [day]        # one tab
aiws-restore site [day]            # the site's accounts
```

Without a day it takes the newest good one. `--yes` answers its question, `--dir <folder>` reads days from another folder.

**A tab.** The copies are read back first. A busy tab, and a backup from a newer version than the installed one, are refused. The
runner stops, `data`, `work` and `projects` move to `/home/ai-<id>/before-restore-<time>/`, and the backup is unpacked as the
tab's own user. The runner must then answer. If not, the old folders go back. They are never deleted: remove
`before-restore-<time>` when you are content. The AIs stay signed in; GitHub must be connected again.

**The site.** Only `site.sqlite`: the account, its password and second factor. PHP stops for a few seconds, everyone signs in
again, and the old file is kept beside the new one. `/etc/aiws` is never put back by itself. To look at the copy:
`mkdir -m 0700 /root/etc-aiws && tar -xpzf /var/backups/aiws/<date>/_system/etc-aiws.tar.gz -C /root/etc-aiws`.

**By hand**, for a day of a version before 1.8 (it has no `manifest.json`), or a day that is not whole. As root;
`server/tests/backup-test.sh` does exactly this:

```
c=work; u=ai-$c; h=/home/$u; b=/var/backups/aiws/<date>/$c
systemctl stop aiws@$c
mv $h/data $h/data.old; mv $h/work $h/work.old; mv $h/projects $h/projects.old   # keep until checked
runuser -u $u -- mkdir -p $h/data
for f in $b/data/*.sql.gz; do zcat $f | runuser -u $u -- sqlite3 $h/data/$(basename $f .sql.gz); done
for t in data-other work projects; do runuser -u $u -- tar -xzf - -C $h < $b/$t.tar.gz; done
systemctl start aiws@$c
```

## A copy on another machine

`aiws-offsite` sends the newest good day to another machine after every good backup, encrypted with
[age](https://age-encryption.org). The other machine needs SSH, a POSIX shell and coreutils, and no root.

1. There, make an account for the copies (for example `backup`) and a folder it owns.
2. Copy `/opt/aiws/server/bin/aiws-offsite-receive` to `/usr/local/bin/` there, mode 755.
3. Here, in a terminal as root: `aiws-offsite setup --to backup@backup.example.com` (`--port N` for another SSH port). It shows the other
   machine's host key to compare, then a line for `~/.ssh/authorized_keys` there. Change the folder at its end to yours.
4. It shows the **recovery key**, once, and asks for its last 6 characters. Keep it in your password manager or on paper, not on this
   server. Without it the copies cannot be opened by anyone. If you have an age key already, give its public half:
   `--recipient age1…`.
5. `aiws-offsite run` sends the first copy now; `aiws-offsite status` says how it went.

Only what the other machine does not have is sent. Names and contents tell it nothing except sizes and dates. The key this server holds can
add copies there and read them back encrypted, and nothing else: it cannot delete or overwrite one. The receiving script deletes what
has not been in use for 30 days, and only while a newer day is there. Running the setup again replaces the settings; with a new recovery
key everything is sent anew, and the older copies still open with the older key.

To get a day back, on this server or a new one:

```
aiws-offsite fetch --key -                        # asks for the recovery key; over SSH, with this server's settings
aiws-offsite fetch --key - --from /mnt/copies     # or from a folder with the copies
aiws-restore --dir /var/backups/aiws-fetched test
```

`--key -` keeps the key in memory only; `--key <file>` reads it from a file. A day can be named at the end. Delete
`/var/backups/aiws-fetched` afterwards: it is not encrypted.

## Upgrades

`aiws-upgrade <folder of the new version>` does the whole update: it refuses an older version, a busy tab or a runner that does
not answer; makes a backup; stops the runners and PHP; copies `/opt/aiws`, the units, the nginx and PHP settings and all databases to
`/var/lib/aiws/upgrades/<time>-<old version>/`; runs the new `install.sh` with no options; and checks that every runner answers with the
new version and that the site answers. A failure puts all of that back and checks again. Coming from a version before 1.8,
which does not have the command, run the new one: `bash server/bin/aiws-upgrade .` in the new version's folder. Use `tmux` or a
steady connection: when the connection breaks, the upgrade is undone.

`aiws-upgrade rollback` puts the copy back later. Everything written on the page since the upgrade is lost, except files in projects; it
says so and asks. The databases of that moment are kept beside the copy (`replaced-<time>/`). After a power cut during an upgrade,
`rollback` also cleans up. Packages from apt and `/etc/aiws` are not changed back.

## Moving to another machine

1. Bring one day of the backup to the new machine, for example to `/root/backup/2026-12-23` (copy the folder from
   `/var/backups/aiws/`, or use `aiws-offsite fetch` there after `apt install age jq curl`, from a copy of this repository:
   `bash server/bin/aiws-offsite fetch --key - --from <folder> --into /root/backup`).
2. Unpack the settings before installing: `mkdir -m 0750 /etc/aiws && tar -xpzf /root/backup/<date>/_system/etc-aiws.tar.gz -C /etc/aiws`.
   The installer then makes the same tabs. Check `ssh-from` and `http-from` when the new machine is on another network.
3. Run `bash server/install.sh` with the options for the new machine.
4. `aiws-restore --dir /root/backup site`, and `aiws-restore --dir /root/backup tab <id>` for each tab. Ignore the first-run link: the account is
   back after the first command.
5. Sign the AIs in, connect GitHub, and run `aiws-offsite setup` again.

## Tests

As root on the server, from a copy of the repository:

```
bash server/tests/tabs-test.sh            # tabs added and removed at run time (throwaway namespaces and users)
bash server/tests/tabs-unit-test.sh       # the tabs helper under its own unit (a throwaway copy)
bash server/tests/nginx-tabs-test.sh      # the nginx template with tabs that come and go (a throwaway nginx)
bash server/tests/install-options-test.sh # the installer's options
bash server/tests/netns-proof.sh          # namespaces and the way out (throwaway names)
bash server/tests/allowd-test.sh          # the allow helper's closing
bash server/tests/opsd-test.sh            # the Server page's helper: every rule, silent runners, its own unit (a throwaway copy)
bash server/tests/backup-test.sh          # backups, their check, and what a failure leaves (a throwaway install)
bash server/tests/restore-test.sh         # aiws-restore: a tab and the site, damage, a failed restore (the same)
bash server/tests/offsite-test.sh         # the encrypted copy, over SSH to this machine itself (the same)
bash server/tests/upgrade-test.sh         # aiws-upgrade: failures at every stage, and rollback (the same)
bash server/tests/tool-test.sh            # aiws-tool, with stand-ins for the installers (the same)
bash server/tests/server-test.sh          # the installed system; needs two tabs; runs all of the above too
```

`server-test.sh` uses the first, second and last tab for a moment (their allow files are restored).
`AIWS_TEST_LAN_HOST=<address>` (a machine on your network that answers HTTPS) adds the checks that an allow
entry really opens a local address.
