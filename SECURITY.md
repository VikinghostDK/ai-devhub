# Security

This page describes how AI DevHub keeps the AIs inside their tabs, what the owner can allow, and what it does not
protect against. It is a summary; the code is the reference.

## Reporting a problem

Report a suspected vulnerability privately, through GitHub's private vulnerability reporting on this repository
(the **Security** tab, then **Report a vulnerability**). Please do not open a public issue for it.

Include what you did, what you expected, what happened, and the version (see `CHANGELOG.md`). Do not include
passwords, recovery codes, tokens or private keys in the report.

## Supported versions

The latest release receives security fixes. Older releases do not. Update with the steps in
[README.md](README.md#updating).

## The model in brief

AI DevHub is built so that an AI in one tab can work with its own conversations, its own project folders and the
servers it was given, and nothing else on the machine.

**Per tab.** Each tab has its own Linux user (`ai-<id>`) with a private home folder (mode 0700), its own runner
process running as that user, and its own network namespace. The runner runs under systemd hardening: no
capabilities, no new privileges, a read-only system, an empty `/home`, and a private `/tmp`. Tabs cannot read each
other's homes, sockets or network.

**Per AI turn.** Each vendor program runs inside a bubblewrap sandbox built for that turn:

- system folders are read-only, and the box has an empty home, `/tmp` and `/run`;
- the environment is cleared and rebuilt from a short allow-list;
- the conversation's folder (or the project's folder) is mounted at its own path, writable, or read-only for a
  read-only turn;
- the vendor program's own state folder is the only writable place under its home;
- the enabled skills are mounted read-only, and no other folder of the host is visible;
- all namespaces except the network are unshared, and all capabilities are dropped.

Inside the box, an AI cannot see the site's data, the server's configuration, the other tabs or the vendor logins
of other tabs.

**Network.** Each tab's traffic leaves through its own virtual link, and the firewall filters it by interface.
An AI can reach DNS and the internet. It cannot reach the local networks (10/8, 172.16/12, 192.168/16, 100.64/10,
169.254/16), another tab, or the machine itself. The owner can open a single private address and port for a tab,
either by listing it in the tab's allow file or by connecting a server, which opens only that address and port
while it is in use. The router is never opened. Incoming traffic is limited to SSH (from the networks listed in
`/etc/aiws/ssh-from`), HTTP and HTTPS (from `/etc/aiws/http-from`), and replies to connections the server made.

**Vendor logins.** The vendor programs keep their own sign-in files, written by the programs themselves inside
the tab's box. The site and the runner do not read, copy or store them. During a sign-in, the page relays the
link and the code the program prints, and the answer you type. These are not stored, logged or sent as events.
Only a link on the vendor's own sign-in site is shown; any other address the program prints is ignored. A message to
an AI that is signing in or out is refused until that is finished.

## Approvals

By default, an AI must ask before it runs a command or changes a file. The approval shows the complete action,
word for word. You approve or refuse it. A request that is not answered expires.

Advisers in a Lead conversation cannot be approved into writing: anything that would need an approval is refused.

## Bypass

The **Bypass** switch lets an AI do everything its box allows without asking. It is set per conversation, it is off
for every new conversation, and it is never on by default.

Bypass does not change the box. With Bypass on, the AI can still not reach other tabs, the local networks or the
machine, and it cannot see anything outside its box. Within the box, it can read and write the conversation's or
project's folder, reach the internet, use MCP servers and the skills, and use the servers connected to the
conversation. Turn it on only for work where you trust the instructions, the files, the skills and the MCP servers
involved. Turning Bypass on together with connected servers asks you to confirm both.

## Servers over SSH

Each server gets its own ed25519 key, made by the runner. The public line goes into the server's `authorized_keys`
by you. The private key stays with the runner and is offered to an AI only through an SSH agent that is made for
the turn and bound into the box; the key itself never enters the box.

The host key is pinned when you confirm its fingerprint. If the host key later differs, the server is marked failed
and nothing connects until you confirm the new fingerprint. A changed address must be confirmed again.

## MCP servers and skills

MCP servers and skills are code, chosen by the owner. A stdio MCP server runs inside the AI's box with memory and
time limits, its own process namespace, a rebuilt environment, and none of the CLI's home, keyring, approval channel
or SSH agent. HTTP MCP servers are called as they are configured. Imported skills stay off until you turn them on.

Only use MCP servers and skills from sources you trust.

## Git and GitHub

- Git in a project runs in a box without network access that shows only the project. The project's own Git settings, hooks
  and filters never run programs. A repository whose data lies outside the project folder is refused.
- Clone, push and pull run in a separate box, from a clean repository the runner makes, to an address on github.com. The
  token check and pull requests use api.github.com. Redirects are refused and nothing is ever force-pushed.
- The GitHub token is stored per tab in `data/github.json`, readable by that tab's system user and by root. It is not
  encrypted. It is never shown again, given to an AI or MCP server, written to a project, or included in the backup.
- Use a fine-grained token limited to the repositories you need, with an expiry date.

## The root helpers

Three root helpers work on request, all started by systemd on demand (one short-lived process per
request). The first two change the system. Their logs in `/var/log/aiws/` belong to root, and they write them as plain
files, never through a link:

- `aiws-tabd` adds, renames, orders and removes tabs. The site asks it over a socket that only the web server's user
  and root may use. Its input is checked, no value reaches a shell, and every change is logged to `/var/log/aiws/tabs.log`.
  Tab icons are letters only.
  A failed change is undone step by step.
- `aiws-allowd` opens and closes the addresses and ports a tab may reach. A tab may change only its own entries. It
  accepts one private IPv4 address per request and refuses the router, the tabs' own networks and the machine. Every
  opening is logged to `/var/log/aiws/allow.log`.
- `aiws-opsd` reads the state of the server for the Server page, and starts a backup or the install of a tool. Only the
  web server's user and root may ask. A request is one of three operations, and a tool is one of four fixed names; the
  helper then starts a fixed systemd unit and passes nothing else on. It has no shell, no network and no writable
  folder, and keeps two of root's rights: to reach the tabs' sockets and to read the firewall's tables. What a tab's runner
  answers is not trusted: the listener must be the tab's own user, the answer is limited in time and size, and only
  checked numbers and versions go on. What it starts is written to the system log. Whoever is signed in to the site can
  start a backup; an install needs a recent password with password sign-in.

The vendor programs are updated by a nightly job that never runs a downloaded program as root. A new version is
verified (npm signatures and provenance for two of them, the vendor's published checksum for the third), checked by
an unprivileged account with no network, and switched in only when no turn is running.

## Backups, copies and upgrades

- Backups are readable by root only and are not encrypted. They hold every tab's conversations and projects, the site's password hash and
  second-factor secret, and the single sign-on client secret. They never hold the AIs' logins, the GitHub tokens or the off-site settings.
- What is in a backup came from a tab, so it is not trusted. Archives and database dumps are read back by an account of their own
  (`aiws-verify`) without network, and restored by the tab's own user. Root never unpacks them, and never follows a link in a tab's home.
- Restoring the site's accounts does not bring old sessions back: a session that was ended stays ended.
- The copy on another machine is encrypted before it leaves. This server holds the public key only; the private recovery key is shown
  once, on the terminal, and is written to no file, log, argument or environment here. The other machine sees sizes, dates and
  names that tell nothing.
- Someone who takes over this server can read the backups on it, stop new copies and send false ones, but cannot delete or change
  the copies already on the other machine: its script has no such command. Copies not in use for 30 days are deleted there while newer
  ones arrive, so look at `aiws-offsite status` now and then.
- `aiws-upgrade` runs the new version's installer as root, like running it yourself. Its copies in `/var/lib/aiws/upgrades/`
  hold databases and are root's alone.

## The site and the sign-in

- **Plain HTTP is refused.** The site's cookies are marked `Secure`, so the site answers every page with an
  "HTTPS required" message unless the request came over HTTPS, through the trusted proxy or directly. Nobody can sign
  in over plain HTTP.
- **Password sign-in** (the default): one owner account. The password is stored with Argon2id (bcrypt where PHP has
  no Argon2id). It must be at least 12 characters, must not be the user name, and must not be a common password.
- **Code field**: always shown. It is optional on the page unless the authenticator app is on; with it on, a sign-in
  without a valid code is refused. The page does not say whether the second factor is on.
- **Throttling**, in four layers, each refusal the same message as a wrong password:
  - per address: 10 tries in 15 minutes;
  - per address after failures: 5 failed sign-ins from one address (whatever the name) start a wait of 30 seconds,
    doubling per further failure to 15 minutes; a success clears it;
  - the account as a whole: 25 password checks a minute from all addresses together (a cap, not a lock);
  - a browser that has signed in before (a device cookie, valid 400 days) has its own 5 checks a minute on top;
  - the whole site runs at most 3 password checks at once.
  The page never shows a wait time.
- **Second factor** (optional): an authenticator app (TOTP, RFC 6238, 6 digits, 30 seconds, one step either side, a
  code accepted once) and ten one-time recovery codes, stored hashed.
- **Setup link**: a random token, stored hashed, valid for 60 minutes, used up by the setup. A new link from
  `aiws-setup-link` cancels older ones. After the setup the setup page does not exist. Creating the account signs its
  owner in.
- **Sessions**: an unguessable cookie named `__Host-aiws` (Secure, HttpOnly, SameSite=Lax), ended after 24 hours idle
  and 30 days in all. "Sign out everywhere" ends all of them.
- **Re-entering the password**: changing the password or the second factor, and removing a tab, ask for the password
  again if it was not entered in the last 10 minutes.
- **Behind a proxy**: the visitor's address is taken from `X-Forwarded-For` only when the request comes from the
  configured proxy, and the proxy's appended address is the one used.
- **Forms and requests**: forms carry a CSRF token; every write must come from the site's own origin and carry the
  session's CSRF token.
- **Route allow-list**: the site passes on only the runner routes it knows. Anything else is 404.
- **Files**: only raster images, plain text and PDF are shown inline, and each of them with a restrictive content
  policy. Every other file is downloaded, with `nosniff` and a sandboxing policy.
- **Page previews**: a web page from a project's or conversation's folder is shown at `/preview/<token>/`, on the workspace's
  own address. Its HTML and scripts were written by an AI and are not trusted, so they are kept apart:
  - every answer has a `sandbox` policy without `allow-same-origin`. The page has an origin of its own: no cookies, no
    storage, no service worker, no pop-ups or downloads, no way to read or steer the workspace, and no camera, microphone or
    location. Its requests carry no sign-in, so the API refuses them;
  - it loads files from its own folder only. **Allow internet**, off by default, adds `https:` and `wss:` addresses, which
    include devices with HTTPS on the network the browser is in;
  - in its own window the page stands in a frame too, because a policy cannot stop a page from sending its own window to
    another address;
  - the address holds a random token, the only key to the preview. The site stores its SHA-256 and looks at no cookie there. It ends
    two hours after its last use, twelve hours after it was made, and with the session, a password change or the tab. nginx keeps
    these addresses out of its logs; a reverse proxy in front needs the same setting ([server/README.md](server/README.md#behind-a-reverse-proxy));
  - the runner opens the files and checks where they really are: never outside the folder, never through a link that leads out of
    it, never a hidden file or one whose name looks like a secret. There is no listing.
- **Single sign-on** (optional): OpenID Connect, with the provider's own sign-in. The site checks the provider about open
  sessions at intervals and ends the sessions the provider refuses.

## Recovery

Recovery needs root on the server: `aiws-reset-password` sets a new password, can switch the second factor off, and ends
every session. Anyone with root on the server can read everything in it, so protect root access as you would for any
server that holds your accounts.

## What is not protected

- **Root.** Anyone with root on the server can read all data and the sign-ins of every tab.
- **The kernel and the sandbox tools.** The isolation depends on the Linux kernel, bubblewrap and nftables being
  correct and kept up to date.
- **The vendors' programs.** They are third-party code with their own terms and their own network access. The box
  limits what they can reach; it does not vet what they do within it.
- **Your own choices.** Bypass, the skills and MCP servers you add, and the servers you connect are your decisions.
- **One person.** AI DevHub is built for one owner. It does not separate people from each other beyond the tabs.
- **Change reviews keep file contents.** To show and undo what an answer changed, the runner stores the text of changed
  files in the tab's database. Files whose names or contents look like secrets are left out, but a secret inside an
  ordinary source file is stored like the rest of it, for up to 90 days, and is in the backups made meanwhile.
- **What a previewed page says.** It can look like anything, a sign-in form too. Give it no passwords. Without
  **Allow internet** it can still make the browser contact a server through WebRTC, which browsers do not let a policy
  forbid, and so pass on what is in its own folder. It cannot reach anything of the workspace that way.
- **Backups.** The nightly backup is not encrypted and stays on the server unless you copy it elsewhere.
- **Plain HTTP.** Sign-in cookies need HTTPS in the browser. Use HTTPS for any use beyond a first look.
