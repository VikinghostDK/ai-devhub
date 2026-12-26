# Changing AI DevHub from a chat

A chat can change the AI DevHub it runs in, over SSH like any other server. **Such a chat is root on the machine: it can read every
tab's files and AI sign-ins.** Connect the server only to the conversations that need it, leave Bypass off there, and read what it asks
to run.

## Setting it up

A tab never connects to its own machine directly. Go through another server the tab can reach:

1. Under **Servers**, add that other server and check it.
2. Add AI DevHub's machine with its address, the user `root`, and the first server as its jump server.
3. Put the public line in `/root/.ssh/authorized_keys` on AI DevHub's machine, with the other server's address in front of it:
   `from="192.0.2.10",restrict ssh-ed25519 …`
4. Check it. Compare the fingerprint with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the machine, then confirm.
5. Connect it to one conversation.

To take it back, remove the line from `authorized_keys`.

## Making a change

Changes belong in a copy of the source kept in git, never in `/opt/aiws`: the next update would overwrite them there. Then:

```
aiws-upgrade --when-idle /path/to/the/copy
```

The chat that asks is itself running, so the update waits until its answer, and every other, has ended. It makes a backup, installs the
copy, and checks that every tab and the site answer; otherwise the old version comes back with its databases. **Account > Server** shows
how it went, and `aiws-upgrade rollback` goes back later.
