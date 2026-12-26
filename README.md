# AI DevHub

**Run Claude, ChatGPT and Gemini in one self-hosted web UI.** Compare their answers side by side or build
a team of AI coding agents that can plan a change, edit files and review the result in the same project.

AI DevHub runs **Claude Code**, **OpenAI Codex CLI** and **Google Antigravity CLI** on your Debian 13 server.
You sign in with your own subscriptions and work from a browser. Each installation is for one person.

**[Install on Debian 13](#install)** · [Team mode](#team-mode) · [Screenshots](#screenshots) · [Latest release](https://github.com/VikinghostDK/ai-devhub/releases/latest) · [MIT licence](LICENSE)

![AI DevHub showing the Team tasks overview and live status for each member](docs/screenshots/team.png)

## Choose a conversation mode

| What you want to do | Mode | How it works |
| --- | --- | --- |
| Fix a bug with one agent | **Solo** | One AI handles the task. |
| Refine a plan together | **Round table** | Each AI reads the earlier replies and takes a turn for up to five rounds. |
| Get independent opinions | **Compare** | Each AI answers independently in read-only mode. The first AI then combines the answers. |
| Ask for a second opinion while coding | **Lead** | The first AI does the work and can ask the others for read-only advice. |
| Delegate implementation and review | **[Team](#team-mode)** | A lead assigns tasks to named members and checks their work. Save up to eight members per team. |

For example, choose Claude as lead, ChatGPT as coder and Gemini as a read-only reviewer. Then try this prompt in **Team** mode.

> Have the coder add a regression test for the checkout bug and fix it. Ask the reviewer to check the diff for
> edge cases. Show me what changed and which tests passed.

By default, you approve commands and file changes. Each tab has its own Linux user, files, sign-ins and
network rules. You can also connect [SSH servers](#servers), add [Model Context Protocol (MCP) tools and skills](#mcp-servers-and-skills)
and track which agent is waiting for approval.

## Contents

- **Get started** · [Requirements](#requirements) · [Install](#install) · [First run](#first-run) · [Site sign-in](#signing-in-to-the-site) · [Connect your AIs](#signing-the-ais-in)
- **Explore** · [Screenshots](#screenshots) · [Features](#features) · [How it works](#how-it-works) · [Subscriptions and trademarks](#use-subscriptions-and-trademarks)
- **Work with agents** · [Tabs](#tabs) · [Conversations](#conversations) · [Team mode](#team-mode) · [Workspace](#workspace) · [Project memory](#project-memory) · [Review and undo](#review-changes-and-undo) · [Git and GitHub](#git-and-github) · [Files and projects](#files-and-projects) · [Servers](#servers) · [MCP and skills](#mcp-servers-and-skills) · [Optional tools](#optional-tools-blender-and-the-craft-apps)
- **Run your server** · [Server page](#server-page) · [Updating](#updating) · [Backup](#backup) · [Recovery](#recovery) · [Configuration](#configuration) · [Limits](#limits-and-caveats) · [Security](#security)
- **Project** · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Credits](#credits) · [Licence](#licence)

## Requirements

- A server running **Debian 13**, with systemd, nftables and unprivileged user namespaces (the sandbox is built
  on bubblewrap). The installer is written for Debian 13 and for no other system.
- `root` access on the server to run the installer.
- Internet access from the server: the vendor programs, their updates and the optional tools come from the internet.
- For HTTPS with certbot: a name for the site (for example `ai.example.com`) that points to the server, with
  ports 80 and 443 reachable from the internet. Behind your own reverse proxy, the proxy must terminate HTTPS for
  the name; see [docs/reverse-proxy.md](docs/reverse-proxy.md).
- An account with each AI you want to use (Claude, ChatGPT, Gemini), each with its own subscription.

**Containers.** The installer and the sandbox need more than an application container offers. They need systemd as
the init process, the ability to create network namespaces and virtual ethernet pairs, nftables rules, and
bubblewrap able to create user namespaces. A system container that gives these (for example an unprivileged LXC
container) is what the network helper's own notes describe. A plain application container (for example Docker
without special privileges) is not tested for this release. The installer runs a sandbox check before it finishes
and stops if the sandbox cannot start.

## Install

Check the [server requirements](#requirements) first. For a fresh install with HTTPS, point your domain at the
server, replace `ai.example.com` below with that domain and run these commands as root. If you already have a
reverse proxy, follow the [reverse proxy guide](docs/reverse-proxy.md) instead.

```bash
apt-get install -y git
git clone https://github.com/VikinghostDK/ai-devhub
cd ai-devhub
bash server/install.sh --host ai.example.com --tls certbot
```

The first install needs `--host` and one connection option. Choose `--tls certbot`, `--behind-proxy ADDRESS`
or `--tls off` for a local installation check.

| Option | What it does |
|---|---|
| `--host NAME` | The name people use for the site, for example `ai.example.com`. Needed on the first install. |
| `--tls certbot` | nginx gets a Let's Encrypt certificate itself. Certbot asks for an e-mail address and its terms the first time. The name must point at the server, and port 80 must be reachable from the internet. If no certificate can be had, the installer switches the site off and says why; fix the cause and run the installer again. |
| `--behind-proxy ADDRESS` | Your reverse proxy at `ADDRESS` (IPv4 or IPv6) ends HTTPS for visitors and talks to the server on port 80. The server accepts that address only. See [docs/reverse-proxy.md](docs/reverse-proxy.md). |
| `--tls off` | No TLS, reachable from no other machine. Use it only to check an install. The site answers every page with an "HTTPS required" message, so nobody can sign in until the install runs with `--tls certbot` or `--behind-proxy`. |
| `--with-blender` | Installs Blender as a tool for the AIs. See [Optional tools](#optional-tools-blender-and-the-craft-apps). |
| `--with-craft` | Installs the Craft apps as tools for the AIs. See [Optional tools](#optional-tools-blender-and-the-craft-apps). |

The installer does not refuse two TLS options together: the later one wins. Give one.

The options are checked before anything is installed, so `--help` or a wrong option changes nothing. If a step fails,
the installer stops and says which step, the line and the command that failed. Run it again after fixing the cause.

The installer installs the packages, Node.js 24, the three vendor programs, the site's code under `/opt/aiws`,
the settings under `/etc/aiws`, nginx, PHP, the firewall, two starting tabs, the timers and a sandbox check. It
ends by printing the first-run link. Installing again updates in place and keeps your accounts, tabs, conversations
and settings. A rerun with no options keeps the choices of the earlier run. If you change the way in (for example
from `--tls off` to `--behind-proxy`), the installer prints what changed. See [Updating](#updating).

The full operations guide, with every option, path and helper, is [server/README.md](server/README.md).

## First run

The installer prints a setup link. It is valid for 60 minutes and works once.

1. Choose a user name: 3 to 32 characters, letters, digits, dot, underscore or hyphen.
2. Choose a password of at least 12 characters. It must not be your user name or one of the most common passwords.
3. Creating the account signs you in.
4. Optionally, turn on the authenticator app in **Account**. The page shows the secret, checks one code, and then
   shows ten one-time recovery codes once. Keep them somewhere safe.

If the link has run out, or you closed it, run `aiws-setup-link` as root on the server. It makes a new link and
cancels the older ones. It works only while no account exists.

A fresh install has two tabs, **Work** and **Personal**.

## Signing in to the site

- **The sign-in page** asks for your user name and password, and has a code field for the authenticator app or a
  recovery code. The field is always shown. It is optional unless the authenticator app is turned on; then a sign-in
  without a valid code is refused. The page does not say whether the second factor is on.
- **Wrong tries.** After 5 failed sign-ins from one address, whatever the user name, that address waits 30 seconds. Each
  further failure doubles the wait, up to 15 minutes. A successful sign-in clears it. Other addresses are not affected.
- **Per address.** An address gets 10 tries in 15 minutes.
- **The account.** The account as a whole takes 25 password checks a minute, from all addresses together. This is a
  rate cap, not a lock: it slows a guesser without shutting you out. A browser that has signed in before (it keeps a
  device cookie for 400 days) has its own share of 5 checks a minute on top, so you can still get in while someone
  hammers the name.
- **The same message every time.** A refused sign-in, and a sign-in made while an address is waiting, show the same
  "Sign-in failed" message. The page does not show a wait time.
- **Sensitive changes** ask for the password again if you have not entered it in the last 10 minutes: changing the
  password, changing the second factor, and removing a tab.

Single sign-on, with any OpenID Connect provider, is set up in the settings file. See [Configuration](#configuration).

## Tabs

A tab is a workspace with its own conversations, files, AI sign-ins, servers and network rules. Use tabs to
separate areas of your life or work. There can be at most 12.

Open **Tabs** in the left dock to:

- **Add** a tab: give it a title (1 to 24 characters) and an icon. The icon is one of the twelve the page offers.
  The page creates its Linux user, its folders, its network and its runner, and waits until the runner answers.
- **Rename** a tab or change its icon. Its identifier does not change.
- **Reorder** the tabs.
- **Remove** a tab. You type the tab's title to confirm, and in password mode you enter your password again. A
  tab that is busy cannot be removed; stop its work first. The tab's home folder (its conversations, projects and
  the AIs' sign-ins) is moved to `/var/lib/aiws/removed/`, where it stays until you delete it by hand.

The identifier of a tab is made from its title. Names the site uses for itself (such as `login`, `api`, `account`,
`tabs`) cannot be used. A removed tab's network number is not handed out again soon, so a new tab does not take the
place of a removed one at once.

## Server page

**Account → Server** shows how the server is doing, in plain words. What needs you comes first; below it are your tabs,
the backups, the copy on another machine, the tools and the machine itself. A small dot on **Account** tells you when
something needs attention, also when you have not opened the page. It is checked when you open the site and once an hour.

- **Back up now** starts a backup without waiting for the night.
- **Install** or **Update** appears next to a tool that is missing or whose last update did not work. With password
  sign-in you enter your password again first.

Something is wrong when a tab does not run, the firewall is off, less than 5 GB of disk is free, or the last good backup is
more than two days old. A new server has no backup until its first night, and that is not shown as a problem.

## Signing the AIs in

Each tab signs in to each AI once. Open **AI connections** in the left column of a tab and choose **Sign in** for
an AI:

1. The page shows the sign-in link that the vendor's own program prints. Only links on that vendor's own sign-in
   site are shown. Open the link in your own browser and sign in there.
2. Some vendors show a short code to type at their site. The page shows it; type it at the vendor.
3. If the program asks a question, answer it on the page. The answer goes to the program and is not stored, logged
   or shown again.

If the program prints no link the page recognises within a minute, the sign-in ends and the page says so. It then
points you to `ai-login` in a terminal on the server (see below).

A sign-in ends by itself after 15 minutes. While an AI is signing in or out, a message to that AI is refused until
the sign-in is finished. When a sign-in is done, the AI's status and usage limits are read again. **Sign out** ends
that AI's login in this tab through the program's own sign-out.

As root, the same can be done from a terminal with `ai-login <tab> claude`, `ai-login <tab> chatgpt` and
`ai-login <tab> gemini`, or `ai-login-all` for every missing sign-in.

## Conversations

Start a conversation with **New conversation**. Choose the mode and the AIs:

- **Solo** uses one AI.
- **Round table** lets two or more AIs take turns for one to five rounds. Each AI reads the replies before it.
- **Compare** asks every AI at the same time, each without seeing the others. The first AI then writes the merged
  answer.
- **Lead** gives the work to the first AI. It may ask the others for advice, and their answers appear in the
  conversation.
- **Team** lets the lead delegate work in the conversation's folder. See [Team mode](#team-mode).

Open **Models & updates** in the participant picker to check the available models. **Check again**
refreshes the lists and keeps your model selections. The vendor programs update separately overnight.

You can stop an answer at any time, or [write while an AI works](#writing-while-an-ai-works). Conversations can be
archived, renamed and searched.

**Approvals.** When an AI wants to run a command or change a file, the request waits for your answer. The request
shows everything that will happen, word for word. Approve it or refuse it.

**Bypass.** The **Bypass** switch in the header lets an AI do what its box allows without asking. It is off for
every new conversation. Read [Security](#security) before you turn it on. Bypass does not widen the box.

### Writing while an AI works

The message box stays open while an answer runs:

- **Enter** or the Send button waits for the next break. Claude and ChatGPT read the message inside the running answer,
  and it appears there at the place where it was read. Gemini cannot take messages in, so yours is sent when it has
  finished. The same goes for Compare, several AIs taking turns, image requests, `/skill-name` and `@name`.
- **Ctrl+Enter** (Cmd+Enter on a Mac) or **Send now** interrupts. The answer stops, keeps what it has, and your message
  starts a new one.

Messages that wait are listed above the box, where you can send, edit or remove them. Up to 10 can wait. After Stop, an
error, a plan limit, a sign-out or a restart nothing is sent by itself: the list says **Not sent**, and you decide.

## Team mode

Choose **Team** in the mode menu beside the message box. Select a member to set their name, role, AI, model
and effort. The first member leads. To change the lead, select another member and choose **Make this member
the lead**. A team can have up to eight members, including several using the same AI or role. Each has a separate
session in the conversation.

Open **Roles** to edit the instructions for Lead, Designer, Coder, Workhorse, Writer, Reviewer or Researcher.
You can also create a role and choose whether it can write. **Save team** keeps a reusable copy in this tab.
Choose **Use team** to apply the roster. You can edit members between replies. Changing a saved team leaves
existing conversations alone.

Try asking “Have the coder write a launch checklist and the reviewer look for missing steps.”
**Chat overview** keeps your messages and the lead’s replies together. Open an assignment in **Team tasks**
to see its instructions, response and changed files. Select a member under **Team activity** to follow their
work across the conversation. On smaller screens, swipe through the members above the chat.

Pending approvals stay visible in every view. Selecting a member changes what you see. To send a message
directly to that member, start it with a name such as `@Sam Lee` or a role such as `@reviewer`.

Up to three readers can work alongside one writer. Writers take turns in the same folder and follow the
conversation's approval and Bypass settings. The lead waits for writing assignments. Each message allows
16 assignments with up to 30 minutes per assignment and a two-hour team budget. **Stop** cancels the team's work.
Each member uses the subscription for its AI, so one message can use several turns of your allowance.

**Plans and reviews.** The lead can hand out one task or a whole plan, where a task can wait for others to finish.
It can also name a reviewer for a task. The reviewer either approves the work or sends it back to its author, at
most twice. If it still isn't approved, the task shows **Done, not approved**.

**Resume team.** Unfinished tasks are kept when you stop an answer, the server restarts or an AI reaches its plan
limit. A bar below the last answer shows how many are left. Choose **Resume team** to go on, or **Change who does it**
to hand tasks to other members first. Finished work isn't repeated, nothing resumes on its own, and a task never
moves to another AI unless you or the lead gives it to someone else. The offer ends when you send a new message.

**Notifications.** Under **Account** you can choose to be told when an answer is finished or a decision is needed.
The setting applies to this device and works while AI DevHub is open in a tab or window. Notifications show the tab
and conversation name only. They need HTTPS and are not available in Chrome on Android.

## Workspace

Choose **Workspace** at the top of a conversation to open a panel beside the chat. Drag its edge to change the width.
On small screens it covers the chat until you go back.

![The Workspace panel showing a web page from the project beside the chat](docs/screenshots/workspace.png)

- **Files** shows the folder as a tree. Open a file to read it, or choose **Edit** to change it. While an AI is writing in
  the folder, files are read-only. If a file changed since you opened it, saving stops and keeps your edit.
- **Changes** shows what an answer changed, line by line, with undo for one file at a time.
- **Preview** shows a web page from the folder. It starts with `index.html`, at the top or in `dist`, `build`, `public` or
  `out`. You can choose another page, a phone or tablet width, or open it in its own window.
- **Output** lists the commands the AIs ran in this conversation and what came back.

Previewed pages are closed in: they can't use your sign-in or save data in the browser, and they get files from their own
folder only. **Allow internet** lets a page load from other sites. Server-side code does not run in the preview, so build a
project first if it needs a build step. Never enter a password in a previewed page.
[Security](SECURITY.md) explains the limits.

## Project memory

Save a decision once and carry it into the next conversation, even when you switch AIs.
Open a shared project in **Files**, or start a conversation in that project. Choose **Memory**
beside the folder name and select **Add entry**.

| Category | Example |
| --- | --- |
| Instruction | Run the keyboard navigation tests before changing the sidebar. |
| Decision | Keep the navigation rail at 72 px on desktop. Use a slide-out menu below 900 px. |
| Note | The staging dashboard uses sample data. |

![Project memory with two shared entries and one paused note](docs/screenshots/project-memory.png)

**You decide what to save.** Search the list, edit an entry, or switch it to **Paused** to keep it
out of future prompts. If another browser changes the list while you edit, you can compare the saved
version with your draft before deciding which to keep.

Each message uses the entries shared when you send it. Every participating AI, including a delegated
team member, receives the same set. A change during a run takes effect on your next message.
Conversations with their own folder have no project memory. Each project holds up to 40 entries,
with 2,000 characters per entry and 12,000 in total, including paused entries.

Keep secrets out of memory. Shared text goes to the AI providers you use and counts toward their
context limits. Pausing or deleting an entry cannot retract earlier prompts, AI replies or backups.
Memory lives in the tab's database and follows the project when you rename, trash or restore it in
**Files**. Use **Files** for these operations because replacing folders directly on disk can leave
old entries associated with a reused name.

## Review changes and undo

When an answer changes files in its local work folder, **Review changes** appears under it with the number of files
and lines. Open it to see each file line by line. In Team mode the review sits under the lead's answer and names the
member who changed each file, when that is certain.

![Review changes showing a file list beside a line-by-line comparison](docs/screenshots/review-changes.png)

**Undo file change** puts one file back to how it was just before that answer, including edits you had not committed.
It asks first. If the file was edited after the answer, or an AI is working in the folder, undo is refused and the
file stays as it is. When several answers changed the same file, undo the newest one first.

Undo is not a backup, and it does not use Git or create commits. Know what it leaves out:

- Changes on servers over SSH and through MCP tools are not included. The review says when an answer may have made any.
- Files that usually hold secrets, such as `.env` and private keys, are never recorded or named. Generated folders
  such as `node_modules`, `vendor`, `dist` and `build` are skipped.
- Binary files, and files over 512 KB, are listed but cannot be undone.
- In a very large folder a review can be incomplete. It says so.

Earlier versions of your files are kept in the tab's database, so they are in its backups too. The newest 50 reviews
per conversation are kept, for up to 90 days and 128 MB per tab. Deleting a conversation deletes its reviews.

## Git and GitHub

Clone a repository from GitHub into a project, let the AIs work in it, then branch, commit, push and open a pull
request from the page. You do each of these yourself. The AIs get no token and cannot push through it.

![The Git dialog with changed files, a line-by-line comparison and a commit message](docs/screenshots/git.png)

**Start.** Open **Files** and choose **Clone from GitHub**. Public repositories work right away. For private ones, and to
push, open **AI connections**, choose **GitHub**, and paste a fine-grained token limited to the repositories you need, with
*Contents* and *Pull requests* set to read and write. Each tab has its own connection.

**Work.** The branch button beside **Memory** opens the Git dialog. Pick the files, write a message and commit. Commit,
push and pull request are separate steps. A push names the repository and branch and asks first, and it warns when the
branch is the default one. Files whose names suggest passwords or keys are not selected until you tick them.

**Update from GitHub** only moves a branch forward. When both sides have new commits, nothing is changed: push
yours on a new branch, or ask an AI to bring them together.

What it does not do:

- It never force-pushes, rewrites history, deletes branches or discards uncommitted work.
- It works with github.com only. Submodules and Git LFS files are not fetched.
- A clone can be at most a 2 GB download, 200,000 files and 4 GB unpacked.
- The token is not in the nightly backup. After a restore, connect GitHub again.

## Files and projects

Paste screenshots into the message box to compare them or ask a question. PNG, JPEG, GIF, WebP and AVIF
attachments appear above your message after you send it. Open a preview to see or download the original.

![Two screenshots in the message composer with separate remove buttons](docs/screenshots/image-preview.png)

On Debian 13 the installer makes these tools available inside each AI's sandbox.

| Task | Included tools |
|---|---|
| Inspect and compare images | Python 3 as `python` and `python3`, Pillow (`from PIL import Image`), NumPy, ImageMagick |
| Read screenshots and scanned documents | Tesseract OCR with English and Danish (`-l eng+dan`), Poppler (`pdftoppm`, `pdftotext`), pypdf |
| Work with Excel, Word and structured data | openpyxl, python-docx, PyYAML, Beautiful Soup and Requests |
| Search and inspect files | ripgrep (`rg`), `file` and `unzip` |

The **Files** view shows the projects and the conversations' folders. A project is a folder that several
conversations can share. A conversation can also have its own folder, which holds the files it has been given.

You can upload files and whole folders, make folders, move, copy, rename, trash and restore, search by name, download
a folder as a zip, view PDFs and images, and edit text files up to 2 MB. Changes are refused while an AI is writing
in that folder.

## Servers

Use **Servers** in the header to let the AIs reach machines over SSH.

1. Add a server with a name (lower-case letters, digits and hyphens, up to 32), its address, port and user, an optional
   jump server, and a note for the AIs.
2. The page makes a new key for that server and shows its public line. Put that line in the server's
   `authorized_keys` for the user.
3. The page reads the server's host key and shows its fingerprint. Confirm it. If the host key later changes, the
   server is marked failed until you confirm the new fingerprint.
4. Connect the server to a conversation. The AI then uses `ssh <name>`.

The private key never enters an AI's box: the runner holds it in an agent for the turn. When the address changes, the
server must be confirmed again. Connecting a server to a conversation while Bypass is on asks you to confirm both.

## MCP servers and skills

**MCP servers** extend what the AIs can do. Open **MCP servers** in the left column to:

- add a server by its command and arguments, or by its URL, or import the usual `{"mcpServers": {...}}` JSON;
- search the public MCP registry;
- **check** a server: the runner starts it, or calls its URL, and lists its tools;
- sign in to a server that needs OAuth. You sign in once, and all three AIs use that login.

Only servers that are switched on and have passed their check are used. A stdio server runs inside the AI's box
with memory and time limits, its own process namespace and a rebuilt environment. The page shows the names of the
environment variables and headers a server uses, never their values.

**Skills** are folders with a `SKILL.md` file that explains a task and may include scripts and other files. Write
one on the page, or import a zip file (up to 50 MB) or a folder from a public GitHub repository. An imported skill is
off until you have looked at it and turned it on. A message that starts with `/skill-name` calls the skill.

Only treat skills and MCP servers from people you trust as code: they run with the AI's permissions inside its box.

## Optional tools: Blender and the Craft apps

These are off by default. Add them to the installer:

- `--with-blender` installs Blender 5.3.1, without a window, with an MCP server for the AIs. The installer downloads
  the official Linux build from Blender's release server and checks it against a SHA-256 value pinned in the
  installer. The AIs can model, edit `.blend` files in the working folder and render small previews. One job runs at a
  time on the server.
- `--with-craft` installs the 17 Craft apps made by ArtCraft (for example PhotoCraft, WordCraft and DeckCraft) as
  tools. The installer takes the newest release of each app from ArtCraft's releases on GitHub (the `storytold`
  organisation), checks its signature against ArtCraft's release key, and installs it only when the check passes. The
  key's fingerprint is the one ArtCraft publishes on its Linux download page. The Craft installer works on 64-bit
  Intel and AMD Linux only. Each app runs its own command-line program as its MCP server.

Both are third-party programs. Each keeps its own licence and terms, and AI DevHub does not include them. They are
installed and updated by their own nightly steps.

Without the option, Blender and the Craft apps are listed as "Not installed on this server".

## Features

- **Tabs**: separate workspaces inside the same site, up to 12. Each tab has its own Linux user, its own
  conversations, files, sign-ins and network rules. See [Tabs](#tabs).
- **Approvals**: by default an AI asks before it runs a command or changes a file, and the request shows the full
  detail. A per-conversation **Bypass** switch lets it proceed without asking, still inside its box.
- **Projects and files**: a project is a folder the conversations can share. Browse, upload (up to 2 GB per
  file, in pieces), search, edit text files, view PDFs and images, move things to a trash, restore them, and
  download folders as zip files.
- **Git and GitHub**: clone, branch, commit, push and open pull requests from the page. See [Git and GitHub](#git-and-github).
- **Servers over SSH**: an AI can connect to servers you add, with a key that never enters the AI's box.
- **MCP servers**: add tools by command or by URL, import the usual `mcpServers` JSON, or search the public MCP
  registry. Each server is checked before it is used.
- **Skills**: folders with a `SKILL.md` file, shared by all three AIs. Call one with `/skill-name` at the start
  of a message.
- **Images**: ask ChatGPT or Gemini to make an image; it is saved in the conversation's folder.
- **Image attachments** show a preview when pasted or picked. Select a thumbnail to enlarge it, or use its
  remove button before sending. Sent images appear above your message.
- **Models and limits**: each AI's models and usage limits as its vendor program reports them.
- **Activity**: see what is running and where an AI is waiting for an approval.
- **Sign-in**: one owner account, with an optional authenticator app and recovery codes, or single sign-on
  with any OpenID Connect provider.
- **Maintenance**: the three vendor programs are updated nightly in a separate, verified step, and the data is
  backed up nightly.
- **Optional tools**: Blender and the Craft apps, as tools the AIs can use. Off by default.

## How it works

AI DevHub is a small PHP site in front of one runner per tab. A runner is a Node.js process that runs as its
own Linux user. For each message, the runner starts the vendor program in a sandbox, passes on the work and
streams the answer back to the browser.

Each tab is isolated: its own Linux user, its own network namespace (the way out of the tab is filtered by
the firewall), and its own sandbox for every AI turn. The AI sees the conversation's folder, its project and
its own state; it does not see the other tabs, the site's data or the server's configuration.

The site never reads the vendors' sign-in files. Each vendor program writes its own login inside its tab, and
the site only relays the link and the code you type when you sign in.

For the parts and the path of a message, see [docs/architecture.md](docs/architecture.md).

## Screenshots

| Working with agents | Managing your workspace |
|---|---|
| ![A conversation with two AIs](docs/screenshots/chat.png) | ![First-run setup](docs/screenshots/first-run-setup.png) |
| Claude and ChatGPT in one conversation | First-run setup |
| ![Lead](docs/screenshots/lead.png) | ![Tabs](docs/screenshots/tabs.png) |
| A lead asks another AI for advice | Separate workspaces in tabs |
| ![Set roles and models in the Team builder](docs/screenshots/team-builder.png) | ![Connect Claude, ChatGPT and Gemini](docs/screenshots/ai-sign-in.png) |
| Choose members, roles and models | Sign in to each AI from your browser |
| ![Project files](docs/screenshots/files.png) | ![SSH server connections](docs/screenshots/servers.png) |
| Files and projects | Servers over SSH |
| ![Compare mode](docs/screenshots/compare.png) | ![MCP servers](docs/screenshots/mcp.png) |
| Independent answers side by side | MCP servers |
| ![Chat on a phone](docs/screenshots/chat-390.png) | ![Sign-in on a phone](docs/screenshots/sign-in-390.png) |
| Mobile chat | Mobile sign-in |

The [desktop sign-in page](docs/screenshots/sign-in.png) and all the screenshots above use sample data.

## Updating

**Upgrading from 1.7.0 or earlier without `aiws-upgrade`?** Finish active work and take a full backup before updating.
Versions 1.6.0 and 1.8.0 upgrade each tab's database (to schema 14 and 15) when its runner starts. Check that all
runners have restarted after installation. Rolling back requires restoring the matching pre-upgrade
databases and files along with the old code. Preserve newer work separately before restoring.

Get the new version and let `aiws-upgrade` put it in place (`--when-idle` lets it wait until no tab is busy):

```
cd ai-devhub
git pull
bash server/bin/aiws-upgrade .
```

It refuses while a tab is busy, makes a backup and checks it, copies the installed version with its databases, stops the
tabs, and runs the installer with the options you chose before. Then every tab must answer with the new version, and so must the
site. If anything fails, it puts the old version back, databases included, and checks again. The page is away while it works.
`aiws-upgrade rollback` puts the version before the last upgrade back later on; messages written since then are lost, and it asks first.

You can also run the installer yourself (`bash server/install.sh`), without these safety steps. Without options it keeps
what the earlier run chose.

Running the installer again never changes accounts, tabs, conversations or settings. A runner is restarted only when its
code changed and it is not busy; if a conversation is running, the installer says so and leaves that runner alone.
`AIWS_RESTART=1` restarts idle runners anyway, and `AIWS_RESTART=force` restarts busy ones too.

The vendor programs (Claude Code, Codex CLI and Antigravity CLI) are updated every night. This is on unless you set
`AIWS_CLI_UPDATE=off`. Each new version is put beside the old one, checked in a separate account with no network, and
switched in only when the check passes and no turn is running. The status is in `/var/lib/aiws/cli-status.json`, and
the page shows any failed update. `server/update-cli.sh rollback <name>` switches a program back to its previous version.

## Backup

Every night at 03:30, `aiws-backup` copies each tab's data to `/var/backups/aiws/<date>/`: the SQLite data as SQL dumps,
the conversations' folders and the projects. The site's accounts and the settings in `/etc/aiws` are copied too. The sign-in
logins, the keyring and the GitHub tokens are not included, so on a new machine you sign the AIs in and connect GitHub again.

Every copy is read back before it counts: checksums, whole archives, and each database loaded once. A tab that fails does
not stop the others, and a day that is not whole never replaces a good one. Seven nights are kept, and always the newest good one.
Parts that did not change are stored once. Nothing is written when less than 5 GB is free.

```
aiws-backup              # a backup now
aiws-restore list        # the days, and whether each is good
aiws-restore test        # unpacks the newest good day in a throwaway folder and compares it; changes nothing
```

**A copy on another machine.** The backup is on the same server, readable by root only and not encrypted. `aiws-offsite` sends an
encrypted copy to a machine you reach over SSH, after every good backup:

```
aiws-offsite setup --to backup@backup.example.com
```

The setup shows a recovery key once. It is not kept on the server, and without it nobody can open the copies, so keep it in
your password manager or on paper. The other machine needs one small script and no root; the steps are in
[server/README.md](server/README.md#a-copy-on-another-machine).

## Recovery

**A tab is broken, or something in it was lost.** As root on the server:

```
aiws-restore tab work              # the newest good day
aiws-restore tab work 2026-12-20   # or another one from aiws-restore list
```

It checks the copy first, says what it will do and asks. What is in the tab now moves to a folder beside it and is not deleted.
If the restored tab does not start, the old folders are put back.

**The site's account was lost.** `aiws-restore site` puts the site's accounts back. Everyone signs in again.

**The server was lost.** Follow [Moving to another machine](server/README.md#moving-to-another-machine).

**Lost password.** As root on the server, run:

```
aiws-reset-password
```

On a terminal it asks for the new password twice. Every session ends. This is the only way back in.

**Lost the authenticator app and the recovery codes.** Run `aiws-reset-password --disable-2fa`. It sets the
password and switches the second factor off.

**Lost the setup link.** While no account exists, `aiws-setup-link` prints a new one and cancels the older ones.

## Configuration

The site's settings are in `/etc/aiws/site.php`. Every setting, its default, and the other files under `/etc/aiws` are in
[docs/configuration.md](docs/configuration.md).

## Limits and caveats

- **One person per install.** With the password sign-in there is one owner account and no roles or sharing between people.
- **Debian 13 only.** The installer is written for that system and no other.
- **HTTPS is required for sign-in.** The site's cookies are always marked `Secure`, so the site works only over
  HTTPS. Over plain HTTP, including on localhost, every page answers with an "HTTPS required" message. Use
  `--tls certbot` or `--behind-proxy`. `--tls off` is only for checking an install.
- **The AIs depend on the vendor programs.** A change in a vendor's program, its models or its limits can break a
  feature until the nightly update or a new AI DevHub version fixes it. Model lists and limits are what the vendor
  reports.
- **Usage is your subscription's usage.** Limits, rate limits and terms belong to the vendors.
- **The sandbox is strong, not perfect.** Each AI runs inside a box built on the Linux kernel, bubblewrap and nftables.
  Bypass, skills and MCP servers all run code with the permissions the box gives them. Keep the server updated.
- **Memory.** Each runner is capped at 4 GB. A Blender job may use up to 3 GB, one at a time for the whole server.
- **Removed tabs are kept.** Removing a tab moves its folder aside; it is not deleted until you delete it.
- **The backup is not encrypted** and stays on the server unless you copy it elsewhere.
- **Containers** need the conditions described under [Requirements](#requirements).

## Use, subscriptions and trademarks

- **One person per install.** An installation is for one person and that person's own subscriptions. With the
  password sign-in there is one owner account, and there is no user management. Do not share an installation or its
  sign-in with other people, and do not offer the AIs to others through it.
- **Your own subscriptions.** Each AI is used with the account you sign in with. Follow each vendor's terms of
  use for the subscription and the programs you use.
- **No API.** AI DevHub does not expose any model as an API and does not proxy vendor services for other
  clients.
- **Not affiliated.** AI DevHub is not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude,
  ChatGPT, Gemini, Claude Code, Codex CLI, Antigravity CLI and the other names used here belong to their
  owners.

## Security

See [SECURITY.md](SECURITY.md) for the security model, approvals and Bypass, the sign-in, and how to report a
problem privately.

## Documentation

- [docs/architecture.md](docs/architecture.md): the parts, and how a message travels.
- [docs/configuration.md](docs/configuration.md): every setting and file under `/etc/aiws`.
- [docs/reverse-proxy.md](docs/reverse-proxy.md): running behind your own reverse proxy.
- [docs/self-change.md](docs/self-change.md): letting a chat change AI DevHub itself.
- [docs/troubleshooting.md](docs/troubleshooting.md): common problems and what to check.
- [server/README.md](server/README.md): the operations guide.
- [CONTRIBUTING.md](CONTRIBUTING.md): tests, code layout and how to make a change.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.

## Credits

by Johan L. Vikinghost

## Licence

MIT. See [LICENSE](LICENSE).

Copyright (c) 2026 Johan L. Vikinghost
