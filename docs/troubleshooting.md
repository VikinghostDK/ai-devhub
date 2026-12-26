# Troubleshooting

Start with the logs and the status of the parts. Most problems come from one of four places: the installer's
sandbox check, a tab's runner, a vendor program, or the proxy in front of the site.

## Where to look

| What | Command or file |
|---|---|
| All runners | `systemctl status 'aiws@*'` |
| One runner | `journalctl -u aiws@work -n 200 --no-pager` (use `-f` to follow it) |
| The sandbox check of a tab | `journalctl -u aiws-check@work.service -n 100 --no-pager` |
| The firewall | `aiws-firewall show` (and `nft list table inet aiws`) |
| Openings of a tab | `nft list set inet aiws allowp_work` |
| Tab changes | `/var/log/aiws/tabs.log` |
| Firewall openings | `/var/log/aiws/allow.log` |
| Site errors | `/var/log/aiws/php/php-error.log` |
| Vendor program updates | `/var/lib/aiws/cli-status.json`, or `/opt/aiws/server/update-cli.sh status` |
| Backups | `aiws-restore list`, `journalctl -u aiws-backup`, `/var/backups/aiws/<date>/` with `manifest.json` and `excluded.log` |
| The copy on another machine | `aiws-offsite status`, `journalctl -u aiws-offsite` |
| The last upgrade | `/var/lib/aiws/upgrade-status.json`, and `install.log` in the newest folder in `/var/lib/aiws/upgrades/` |
| A tool's installation | `journalctl -u 'aiws-tool@*'` |

The server's own guide is [server/README.md](../server/README.md).

## The installer

**`sandbox check FAILED for <tab>`.** The installer stops here, because a tab's AI could not be boxed. Look at
`journalctl -u aiws-check@<tab>.service`. Check that the kernel allows unprivileged user namespaces
(`cat /proc/sys/user/max_user_namespaces` should not be `0`), that bubblewrap is installed, and that the server is
Debian 13. If the machine is a container, see the container notes in the [README](../README.md#requirements).

**`aiws@<tab>: N conversation(s) busy; NOT restarted`.** The runner's code changed, but it was not restarted because
conversations were running in it. Run the installer again when they have finished. To restart it anyway, use
`AIWS_RESTART=force bash server/install.sh`. Restarting interrupts the running answers.

**"the owner account exists" after an install.** Good: the account is made already. Sign in. To set a new password,
use `aiws-reset-password`.

**The setup link does not work.** The link is valid for 60 minutes and works once. Run `aiws-setup-link` for a new one,
while no account exists; it cancels the older links.

**Certbot does not get a certificate.** The installer then switches the site off and says why. The name must point at the
server, and port 80 must reach it from the internet (the challenge is answered there). Fix that, then run the installer
again with the same options.

**The installer refuses to run without a way in.** The first install needs `--host` and one of `--tls certbot`,
`--behind-proxy ADDRESS` or `--tls off`.

## Sign-in

**"Sign-in failed. Check your details and try again."** This is the only message for a wrong user name, a wrong
password, a wrong code, or a sign-in made while the address is waiting. After 5 failed sign-ins from one address, that
address waits 30 seconds, doubling with each further failure to 15 minutes. The page does not show the wait. A success
clears it. The sign-in code field is always shown; it is required only when the authenticator app is on.

**Every page says "HTTPS required".** The site is reached over plain HTTP. It refuses to run that way, including on
`localhost`, because its sign-in cookies are marked `Secure`. Use `--tls certbot` or `--behind-proxy ADDRESS`; `--tls off`
is only for checking an install.

**Every visitor seems to come from the proxy.** `X-Forwarded-For` is not sent, or `trusted_proxy` does not match the
proxy's address. See [reverse-proxy.md](reverse-proxy.md).

**Sign-in through the proxy fails at once.** Check that the proxy keeps the `Host` header and sends
`X-Forwarded-Proto: https`, and that `site_url` is exactly the address people type.

**You forgot the password, or lost the authenticator app and the recovery codes.** On the server, as root:
`aiws-reset-password`, or `aiws-reset-password --disable-2fa` to also switch the second factor off. Every session ends.

**Single sign-on: "sign-in took too long".** The sign-in must finish within `login_ttl` (600 seconds by default). Try
again. If it happens every time, check that the server can reach the provider's address on HTTPS.

## Tabs

**Adding a tab fails.** The new runner must answer within 60 seconds. If it does not, the add is undone and the page
says so. Look at `journalctl -u aiws@<id>`.

**Removing a tab says the runner does not answer** (`unreachable`). The tab is not removed while its runner cannot say
whether something runs in it. Wait a moment and try again; if the runner stays down, start it (`systemctl restart aiws@<id>`).

**A tab shows "502" or cannot load its conversations.** The tab exists, but its runner is down. `systemctl status
aiws@<id>`, then the runner's journal. Starting it with `systemctl restart aiws@<id>` is safe when nothing is running in it.

**A tab address answers 404.** The tab is not in `/etc/aiws/tabs.json`, or it was removed.

**Removing a tab is refused** ("Something is running in this tab"). Let the running answer finish, or stop it, then remove
the tab.

**A removed tab's data is still on the disk.** That is by design: its folder is in `/var/lib/aiws/removed/` until you delete
it by hand.

## AI sign-in and vendor programs

**A sign-in is refused: "This AI is answering in a conversation. Sign in when it has finished."** A sign-in starts only when
no turn of that AI is running in the tab. Wait for the turn to finish, or stop it, then try again.

**A message is refused: "... is signing in or out. Send this when that has finished."** Messages to an AI wait while its
sign-in or sign-out runs. Send the message when the sign-in has finished.

**The sign-in says it printed no sign-in address AI DevHub recognises.** The page shows a link only when it is on the
vendor's own sign-in site, and it looks for that link for one minute. If the program does not print one, sign in from a
terminal on the server instead: `ai-login <tab> <claude|chatgpt|gemini>`, then `ai-login-all` for every missing sign-in.

**A sign-in stopped by itself.** A sign-in ends after 15 minutes without finishing. Start it again.

**An AI says it is signed out.** Sign it in again from the AI connections list. A sign-in made for one tab does not
apply to another.

**A vendor program is missing, or a nightly update failed.** The page shows "update failed" with the program's name. The
details are in `/var/lib/aiws/cli-status.json`. `update-cli.sh rollback <claude|codex|agy>` switches a program back to its
previous version. A failed update leaves the working version in place.

**The installer says that `update-cli.sh` did not install every program.** The first install of the programs did not finish.
Look at `/var/lib/aiws/cli-status.json`, fix the cause (often the server's internet access), then run
`bash server/update-cli.sh` again.

## Conversations

**An answer stopped when the runner restarted.** It is marked "interrupted" and is not run again. Send the message again.

**"An answer is still running in this conversation."** A turn is running. Stop it, or wait for it to finish.

**An approval expired.** An approval that is not answered expires. Send the request again.

**An AI reports a usage limit.** The limit belongs to your subscription with that vendor. The page shows the limits the vendor
reports, with the time they reset.

**Images from ChatGPT or Gemini do not appear.** The picture must be saved in the conversation's folder. Look in the
conversation's files, and in the runner's journal for "could not be stored".

## Servers over SSH

**The server is marked failed after a host key change.** The server's key differs from the one you confirmed. Confirm the
new fingerprint only if you expected the change (for example after a reinstall). Otherwise, check whether someone else is
answering for that address.

**An AI cannot reach a server on the local network.** The firewall of that tab must allow the address and port. A connected
server opens its address and port while it is in use. Check with `nft list set inet aiws allowp_<tab>`, or add the address
to `/etc/aiws/allow-<tab>` and run `systemctl reload aiws-firewall`.

**The server has a new address.** Change the address on the page. The new address must be confirmed again.

## MCP servers and skills

**"Not installed on this server."** The tool is one of the optional ones (Blender, or a Craft app), and it was not
installed. Install it with the installer's option (`--with-blender` or `--with-craft`).

**A server is switched on but "not ready".** It is not used until its check passes. Run the check, and read the detail the
check shows.

**A stdio MCP server stops during a call.** It runs under memory and time limits. A call that runs past its time limit, or a
server that uses too much memory, is stopped. Let the AI try again, or make the task smaller.

**An imported skill does not work.** It is off until you turn it on. Look at the skill's problem line: it says why it cannot be
used.

## Uploads and files

**"413" when uploading.** The proxy's body limit is too small. Large files go in pieces, so no request is over 90 MB: at most 50 MB for a file in
a conversation or a skill, and 90 MB for a project file or a piece. See [reverse-proxy.md](reverse-proxy.md).

**Edits to a text file are refused.** The file changed since you opened it, or an AI is writing in that folder. Reload the file
and try again.

## Live answers

**Answers appear only when they are finished.** The live stream is buffered somewhere: in the proxy, or in an extra layer in
front of it. Check the `/live/` location in the proxy (see [reverse-proxy.md](reverse-proxy.md)).

**The answer stops after a minute.** The runner ends each stream after 60 seconds, and the page reconnects. If the page does
not reconnect, the proxy may be closing the connection early: raise its read timeout for `/live/`.

## Backups

**"Only N GB is free; a backup needs ...".** The backup needs at least 5 GB free by default. Free space, or change
`AIWS_BACKUP_MIN_FREE_GB` (see [configuration.md](configuration.md)).

**A folder is missing from the backup.** Folders named `node_modules`, `.venv`, `__pycache__` and `.cache` are left out on
purpose. The day's `excluded.log` lists them. The sign-in logins are never backed up.

**A day is "NOT complete".** `aiws-restore list` shows which tab, and `journalctl -u aiws-backup` says why. The other tabs of that day can be
restored. "A database could not be copied" usually means that the tab's database is damaged: restore the tab from the newest good day.

**"The copy could not be read back".** What was written to the disk is not what is on it. Check the disk (`dmesg`, SMART) before you
trust it with another backup.

**"another backup or a restore is running".** Only one of them runs at a time. Wait for it, or look at `systemctl status aiws-backup`.

**A restored tab is not what you wanted.** What was there before is in `/home/ai-<tab>/before-restore-<time>/`. Restore another
day, or stop the runner and move its `data`, `work` and `projects` back.

**"The other machine could not be reached".** `aiws-offsite status` tries it. The host key is pinned: when the other machine was
reinstalled, run `aiws-offsite setup` again. The account there must not be locked, and its `authorized_keys` line must be on one line.

**The recovery key is lost.** The copies on the other machine cannot be opened. The backups on this server are not
affected. Run `aiws-offsite setup` again for a new key.

## Upgrades

**"the upgrade to ... failed".** The old version was put back and runs. The reason is in the message, and the installer's output is in
`install.log` in the newest folder in `/var/lib/aiws/upgrades/`.

**"NOT everything could be put back".** The message lists what is left to do, and the folder with the copy. After you have fixed the
cause, `aiws-upgrade rollback` puts the copy back again.

## Firewall

**You cannot reach SSH after changing `ssh-from`.** Put the address back into `/etc/aiws/ssh-from`, or use the server's console,
then run `systemctl reload aiws-firewall`. A new install allows SSH from anywhere until you narrow it.

**A change to `http-from` or an allow file has no effect.** Reload the firewall: `systemctl reload aiws-firewall`.
