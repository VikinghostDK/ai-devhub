# Changelog

All notable changes to AI DevHub are listed here, newest first. The version numbers follow
[Semantic Versioning](https://semver.org/).

## 1.8.0

- **Write while an AI works.** Enter lets the message wait for the next break; Ctrl+Enter, or **Send now**, interrupts. Claude and
  ChatGPT read a waiting message inside the running answer, Gemini gets it when its answer is done. A waiting message can be edited or
  removed, and nothing is sent by itself after a stop, a failure or a plan limit.
- Attachments in a chat can be up to **2 GB** (was 50 MB). Large ones go in pieces with progress, survive a broken connection and can be
  cancelled.
- **Eight answers at once** in a tab (was three), and a queued one says what it waits for. `AIWS_MAX_TURNS` changes the number.
- Added the **Server** page under Account: the state and version of every tab, backups, tools, disk and memory, and what needs you.
  A backup, and the optional tools, can be started from it.
- Backups are read back before they count, a tab that fails no longer stops the others, and unchanged parts are stored once. The site's
  accounts and settings are now in the backup too.
- Added `aiws-restore`, which tests a backup or puts one tab, or the site's accounts, back.
- Added `aiws-offsite`: an encrypted copy of every good backup on another machine. The key that opens it is never kept on the server.
- Added `aiws-upgrade`: it backs up first and puts the old version back when an update fails.
- `aiws-upgrade --when-idle` installs as soon as no tab is busy, so a chat can change AI DevHub itself. See
  [Changing AI DevHub from a chat](docs/self-change.md).
- This version upgrades the runner database to schema 15 and has new helpers, so update with `aiws-upgrade` or the installer. See
  [Updating](README.md#updating).

## 1.7.0

- Added the **Workspace**, a panel beside the chat with the conversation's files, changes, a page preview and command
  output. The message box stays in use beside it. On small screens the panel covers the chat.
- **Files** has a folder tree, line numbers and the same editor as before. A file changed by someone else is never overwritten.
- **Preview** shows web pages from the folder at phone, tablet or full width and reloads after an answer changes files.
  The page is kept apart from your sign-in and loads nothing from other sites unless you allow it. See [Security](SECURITY.md).
- **Output** lists the commands the AIs ran, with a filter for the ones that failed.
- Fixed a rare mix-up where a slow answer for one file could replace a file opened after it.
- Run the installer to update: the nginx configuration changed. Behind your own reverse proxy, also keep preview addresses
  out of its log. See [docs/reverse-proxy.md](docs/reverse-proxy.md).

## 1.6.0

- The lead of a team can hand out a whole plan. Tasks can wait for each other, and independent ones start on their own.
- A reviewer can send work back to its author up to twice. Work that is still not approved is marked as such.
- Added **Resume team**. Unfinished tasks are kept when an answer is stopped, the server restarts or a plan limit is
  reached. You choose when the team goes on and can hand a task to another member first. Nothing switches AI by itself.
- Team tasks show their state and, when something went wrong, the reason.
- Added optional notifications on this device for finished answers and needed decisions. They are off by default.
- This version upgrades the runner database to schema 14. See [Updating](README.md#updating) before upgrading.

## 1.5.0

- Clone a GitHub repository into a project. Public repositories need no sign-in.
- Added a Git dialog for each project: changed files line by line, branches, commits, push, update and pull requests.
- Commit, push and pull request are separate steps. A push names the repository and branch and asks first.
- Files whose names suggest passwords or keys are left out of a commit until you select them.
- Each tab has its own GitHub connection. The AIs never see the token, and the nightly backup leaves it out.

## 1.4.0

- Added project memory for instructions, decisions and notes shared across conversations and AI providers.
- Added search, sharing controls and a way to compare conflicting edits without losing a draft.
- Added **Review changes** under every answer that changed files in the local work folder: which files, who changed
  them in Team mode, and a line-by-line comparison.
- Added undo for one file at a time. It asks first, and leaves a file alone if it was edited after the answer.
- These features upgrade the runner database to schema 13. See [Updating](README.md#updating) before upgrading.

## 1.3.0

- ChatGPT notices and questions now appear in the conversation even when they arrive without streamed text.
- Fixed a Team and Lead mode issue where Stop left a chat busy if the lead stopped before a helper.
- Team mode now groups assignments in the chat overview. Select any member to follow their work.
  Pending approvals stay visible in every view.
- Opening **Models & updates** checks the live model lists. Choose **Check again** to retry without
  waiting for the scheduled refresh.

## 1.2.0

- Preview pasted or selected images before sending. Remove individual images or open a larger preview.
- Sent images appear above the message bubble and stay available when you reopen a conversation.
- Updated the icons for ChatGPT, Claude and Gemini to make each provider easier to spot.
- The Debian installer now includes Python with Pillow and NumPy, ImageMagick, English and Danish OCR,
  PDF and Office document tools, and file search utilities. Run the installer again to add them to an existing setup.

## 1.1.0

- Added Team mode. Choose up to eight named members, assign roles and models, and save teams per tab.
- Added seven built-in roles with editable instructions and support for custom read-only or writing roles.
- The lead can delegate tasks and check the results. Follow assignments, approvals and changed files in the
  conversation, or use an @mention to talk directly to a member.
- Fixed password confirmation when a session needs a fresh password during authenticator setup.

## 1.0.0

The first public version.

### Workspace

- One chat with Claude, ChatGPT and Gemini, through the vendors' own command-line programs, unmodified.
- Four modes per conversation: Solo, Round table (one to five rounds), Compare (answers side by side, then merged)
  and Lead (one AI works and may ask the others for advice).
- Approvals for commands and file changes, showing the complete action; a per-conversation Bypass switch.
- Tabs: separate workspaces, each with its own Linux user, conversations, files, sign-ins and network rules; up to 12.
  Added, renamed, reordered and removed on the page.
- Projects and files: browse, upload (up to 2 GB per file), search, edit text, view PDFs and images, trash and restore,
  zip download.
- Servers over SSH: a key per server, pinned host keys, a key that never enters an AI's box.
- MCP servers: add by command or URL, import `mcpServers` JSON, search the public registry, check before use, OAuth
  sign-in once for all three AIs.
- Skills: folders with `SKILL.md`, shared by all three AIs; written, imported from a zip or a public GitHub folder, and
  off until turned on.
- Images made by ChatGPT or Gemini, saved in the conversation's folder.
- Models and usage limits as the vendors report them; activity view.
- Signing the AIs in from the browser, with the vendor's own sign-in relayed and nothing stored. Only links on the
  vendor's own sign-in site are shown.

### Sign-in and security

- One owner account with a password (Argon2id), throttled sign-in, an optional authenticator app with recovery codes,
  a per-address and per-account throttle, and a first-run setup link that is valid for 60 minutes and works once.
  The site refuses plain HTTP.
- Optional single sign-on with any OpenID Connect provider.
- Per-tab isolation: a Linux user, a network namespace and a bubblewrap sandbox for every AI turn; the firewall
  keeps tabs away from each other, the local networks and the machine.
- Root helpers for tabs and for firewall openings, each logged.
- Recovery and password reset as root on the server (`aiws-reset-password`, `aiws-setup-link`).

### Installation and operations

- One installer for Debian 13: `--host`, one of `--tls certbot`, `--behind-proxy ADDRESS` or `--tls off` (a check only,
  nobody can sign in over it), and `--with-blender` and `--with-craft`.
  Running it again updates in place and keeps accounts, tabs, conversations and settings.
- A sandbox check under the runner's own hardening before the install finishes.
- Nightly update of the vendor programs in a separate, verified step, with rollback.
- Nightly backup of each tab's data, kept for seven days.
- Optional tools, off by default: Blender 5.3.1 without a window, and 17 Craft apps.
