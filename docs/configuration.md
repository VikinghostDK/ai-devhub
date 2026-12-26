# Configuration reference

Everything AI DevHub reads from the server's configuration is listed here, with its default. Most of it is written
by the installer; change the installer's options rather than the files where the table says so.

After changing `site.php`, reload PHP-FPM (`systemctl reload php8.4-fpm`). After changing an allow file, `http-from` or
`ssh-from`, reload the firewall (`systemctl reload aiws-firewall`).

## `/etc/aiws/site.php`

The site's settings. It returns an array. The installer writes `auth`, `site_url` and `trusted_proxy`, and leaves the
other keys as you set them. The file is `root:www-data`, mode `0640`, and it is never in the repository.

| Key | Default in the code | What it does |
|---|---|---|
| `auth` | `'password'` | How people sign in: `'password'` (one owner account, made on the first-run page) or `'oidc'` (single sign-on). |
| `site_url` | `''` | The address the browser uses, exactly as typed, for example `https://ai.example.com`. Required: the site does not run without it. The installer sets it from `--host`. |
| `trusted_proxy` | `''` | The address of the reverse proxy whose `X-Forwarded-For` and `X-Forwarded-Proto` headers are believed. Empty means none. The installer sets it from `--behind-proxy`. |
| `issuer` | `''` | Single sign-on only: the provider's issuer URL. Required when `auth` is `'oidc'`. |
| `client_id` | `''` | Single sign-on only: the client ID this site has at the provider. |
| `client_secret` | `''` | Single sign-on only: the client secret. Keep this file private. |
| `scope` | `'openid profile'` | Single sign-on only: the scopes requested. The file the installer copies sets `'openid'`. |
| `session_idle` | 86400 (password) or 28800 (oidc) | Seconds a session may be idle before it ends. |
| `session_max` | 2592000 (password) or 43200 (oidc) | Seconds after sign-in after which a session ends, however active. |
| `reauth_seconds` | `600` | Seconds for which a fresh password entry counts for changing the password or the second factor, or removing a tab. |
| `signin_per_minute` | `25` | Password checks a minute for the account, from all addresses together, first come first served. A cap, not a lock. |
| `signin_per_minute_device` | `5` | Extra password checks a minute for a browser that has signed in before (its device cookie lasts 400 days). |
| `hash_slots` | `3` | Password checks running at once, for the whole site. |
| `hash_wait` | `3` | Seconds a check waits for a free slot before it is refused. |
| `login_ttl` | `600` | Seconds a sign-in attempt may take to finish (single sign-on); also how long its cookie lasts. |
| `http_timeout` | `10` | Seconds a request to the provider may take (single sign-on). |
| `recheck_seconds` | `240` | Single sign-on only: how often at most the provider is asked about a session. |
| `unreachable_seconds` | `600` | Single sign-on only: a session ends when the provider has not confirmed it for this long. |
| `state_dir` | `'/var/lib/aiws/site'` | Where the site keeps its database. Leave it as the installer made it. |
| `tabs_file` | `'/etc/aiws/tabs.json'` | The tab registry. |
| `tabs_socket` | `'/run/aiws-tabs.sock'` | The socket of the root helper for tabs. |
| `ops_socket` | `'/run/aiws-ops.sock'` | The socket of the root helper for the Server page. |
| `runner_socket` | `'/run/aiws/%s/http.sock'` | Where a tab's runner listens; `%s` is the tab's identifier. |
| `insecure_issuer` | `false` | Allows a provider address without HTTPS. For the test suite only. Leave it `false`. |

The installer's example file (`server/site.example.php`) sets `auth` to `'password'`, `scope` to `'openid'`, and
leaves the other values empty. The rates in the table are the code's defaults: the sign-in rules themselves (per address,
per account, the wait after failures) are not settings and are described in [SECURITY.md](../release/root/SECURITY.md).

## `/etc/aiws/install.conf`

Written by the installer, to remember its options. A later run with no options keeps these values.

| Key | Values | Meaning |
|---|---|---|
| `HOST` | a host name | The site's name, from `--host`. |
| `MODE` | `plain`, `certbot`, `proxy` | `plain` for no TLS on the server, `certbot` for a certificate from nginx, `proxy` behind a reverse proxy. |
| `PROXY` | an address, or empty | The proxy's address, from `--behind-proxy`. |
| `BLENDER` | `yes`, `no` | Blender is installed as a tool. |
| `CRAFT` | `yes`, `no` | The Craft apps are installed as tools. |

Change these with the installer's options, not by hand. `aiws-tool blender` and `aiws-tool craft` set theirs to `yes`.

## `/etc/aiws/offsite/`

Written by `aiws-offsite setup` (root, 0700), and in no backup. Run the setup again to change something.

| File | Meaning |
|---|---|
| `config` | `TO` (`user@host`) and `PORT` of the other machine. |
| `id_ed25519`, `known_hosts` | This server's SSH key for the copies, and the other machine's pinned host key. |
| `recipient` | The public half of the recovery key. The private half is never here. |
| `name-key` | A secret the copies' names are made with. |

Remove the folder to stop the copies.

## `/etc/aiws/tabs.json`

The tab registry. Written only by the root helper `aiws-tabd`, when you add, rename, reorder or remove a tab on the page.
Do not edit it by hand. The file is `root:root`, mode `0644`.

```json
{"version":1,"last_n":1,"tabs":[{"id":"work","title":"Work","icon":"case","n":1,"order":0,"created":1797550000}]}
```

| Field | Meaning |
|---|---|
| `id` | The tab's identifier: 2 to 24 characters, starting with a letter, then letters, digits or hyphens. It never changes. The tab's Linux user is `ai-<id>`. Names the site uses for itself (`account`, `api`, `login`, `tabs` and others) are never used. |
| `title` | The name people see: 1 to 24 characters, no control characters. |
| `icon` | The icon's name: letters only (`a` to `z`), one of the twelve the page offers. |
| `n` | The tab's network number, from 1 to 250. It is unique while the tab exists. Numbers are handed out in turn, so a removed tab's number comes back only after the others; the tab's network is `10.88.<n>.0/30`. |
| `order` | The position in the list. |
| `created` | When the tab was made (Unix time). |
| `last_n` | The last network number handed out, so the next tab gets a different one. |

At most 12 tabs. A fresh install makes `work` ("Work") and `personal` ("Personal").

## `/etc/aiws/allow-<tab>`

Addresses that a tab's AIs may reach on the local networks, which are otherwise blocked. One entry per line:

- `192.168.1.20` opens every port of that address to the tab;
- `192.168.1.20 8080` opens only port 8080 of it.

Addresses may also be networks, in the form `192.168.1.0/24`, for the first kind of line. Lines starting with `#` are
comments. Connected servers add their own lines while they are in use, through `aiws-allow`. After you edit this file by
hand, run `systemctl reload aiws-firewall`.

The router is never opened, and neither are the tabs' own networks or the machine itself.

## `/etc/aiws/http-from` and `/etc/aiws/ssh-from`

Who may reach the server:

- `http-from` decides who may reach ports 80 and 443;
- `ssh-from` decides who may reach port 22.

One address or network per line. A new install allows SSH from anywhere, so a server reached over the internet is never
locked out; narrow `ssh-from` to your own networks. Apply a change with `systemctl reload aiws-firewall`.

## Installer options

The first install needs `--host` and one of `--tls certbot`, `--behind-proxy ADDRESS` or `--tls off`. The installer does
not refuse two of them together; the later one wins.

The installer takes its choices from its command-line options. See [the README](../README.md#install)
for the table, and [server/README.md](../server/README.md) for the whole operations guide.

## Logs

| Path | Written by | Owner |
|---|---|---|
| `/var/log/aiws/tabs.log` | `aiws-tabd` (every tab change) | root |
| `/var/log/aiws/allow.log` | `aiws-allowd` (every firewall opening) | root |
| `/var/log/aiws/php/php-error.log` | the site (PHP) | www-data |

`/var/log/aiws` itself belongs to root. Use `journalctl` for the runners (`journalctl -u aiws@<tab>`).

## Environment settings for the operations scripts

These are read from the environment of the command that runs them. Set them on the command line, for example
`AIWS_RESTART=force bash server/install.sh`.

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `AIWS_CLI_UPDATE` | `on` | the installer | `off` turns the nightly update of the vendor programs off. |
| `AIWS_RESTART` | unset | the installer | `1` restarts idle runners even when their code did not change. `force` restarts busy runners too, which ends their running turns. |
| `AIWS_BACKUP_DIR` | `/var/backups/aiws` | `aiws-backup` | Where backups are written. |
| `AIWS_BACKUP_KEEP` | `7` | `aiws-backup` | How many nightly backups are kept. The newest good one is always kept. |
| `AIWS_BACKUP_MIN_FREE_GB` | `5` | `aiws-backup` | No backup is written when less than this many gigabytes are free. |
| `AIWS_BACKUP_REMOVED_DAYS` | `7` | `aiws-backup` | How many days the homes of removed tabs stay in the backup. |

`aiws-restore`, `aiws-offsite` and `aiws-upgrade` read `AIWS_BACKUP_DIR` too. The nightly backup timer runs with the defaults. To change
them for the timer, add a systemd drop-in for `aiws-backup.service` (and `aiws-offsite.service`, for the folder), or run the
command by hand with the variables set.

## Runner settings

A runner is started by systemd with its settings in its unit file (`aiws@.service`): its tab, its home, its socket and
its memory cap (`MemoryMax=4G`). Change them with a systemd drop-in, then `systemctl restart aiws@<tab>`.

A tab runs eight answers at once; more wait their turn. In Compare, every AI's answer counts. An answer takes about 350 MB with a few
MCP servers, and what it builds or tests comes on top. For heavier work, give the tabs more memory before you raise the number:

```
# systemctl edit aiws@.service
[Service]
MemoryMax=8G
Environment=AIWS_MAX_TURNS=12
```

Two answers never write in the same folder at once: a second chat in the same project waits for the first. The settings
that make the sandbox work are listed in that file, with what breaks when they are removed. Do not remove them.
