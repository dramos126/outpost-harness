# Outpost — your Claude Code sessions, as chats

Run Claude Code chats on a machine of yours and drive them from a browser — desktop or phone,
over the LAN. Each chat gets its own checkout of your repos and its own container. Read it as
a conversation, type back, answer its questions, schedule one, land its work.

It uses your own Claude subscription or API key. There is no Outpost account, and Outpost reports
nothing to its author. What a chat reads and writes goes to Anthropic, as in any Claude Code
session, and to the services you connect, such as GitHub.

## Set up a machine

Outpost is hosted on one Linux machine that stays on, and used from any other device.

**The host needs:** Linux with systemd (written against Ubuntu 24.04), an ordinary user
account, Node 22.18+, the `claude` CLI, rootless Podman, and git, python3, ssh and rsync.
macOS and Windows cannot host.

**A disk that can clone files** (btrfs, or XFS with reflink) makes each chat's copy of a
repo's writable data nearly free: seconds and a few megabytes instead of a full copy. Ubuntu's
ext4 cannot; there Outpost still works and copies in full, unless you make a workspace store
(step 4a).

**In one go** on Ubuntu, steps 1–5 are a script. Run it as your ordinary user; it asks for
sudo where needed, clones to `~/outpost` (or `$OUTPOST_DIR`) and prints the setup link:

```bash
curl -fsSL https://raw.githubusercontent.com/dramos126/outpost-harness/main/deploy/setup-host.sh | bash
```

From a checkout, `deploy/setup-host.sh` sets up that one. Then go to step 6.

### 1. Packages

```bash
sudo apt update
sudo apt install -y git python3 openssh-client rsync curl podman uidmap slirp4netns
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Node has to come from a system package: Ubuntu's own is too old, and a version manager's is
invisible to a systemd unit. For a workspace store (step 4a) add `xfsprogs`.

### 2. The Claude CLI

```bash
curl -fsSL https://claude.ai/install.sh | bash
sudo ln -sf "$HOME/.local/bin/claude" /usr/local/bin/claude
```

Outpost looks for it at `/usr/local/bin/claude`. Do not log it in — chats sign in from the
page (step 6).

### 3. Linger

```bash
sudo loginctl enable-linger "$USER"
```

Without it, Outpost and every chat stop when you log out.

### 4. Outpost

```bash
git clone https://github.com/dramos126/outpost-harness.git ~/outpost
cd ~/outpost
node .yarn/releases/yarn-4.18.0.cjs install --immutable
node .yarn/releases/yarn-4.18.0.cjs build
deploy/install.sh
node tools/install-hooks.mjs ~
```

`deploy/install.sh` installs and starts a systemd user unit serving port 5274 on the LAN.
The last line installs the hooks chats report their status through.

### 4a. A workspace store (optional)

Only if a repo of yours declares writable data in `.outpost/data.json` and the disk cannot
clone. `deploy/make-store.sh --check` says which; the setup script asks.

```bash
deploy/make-store.sh                # before the first chat; --size 150G for a bigger one
deploy/make-store.sh --migrate      # a machine that already has chats: they are moved in
deploy/make-store.sh --grow 200G    # later, while in use
```

It makes a sparse XFS image (`~/.outpost/workspaces.img`, default 100 GB, taking disk only as
it fills), adds it to `/etc/fstab` and mounts it where chats live, asking for sudo for those
steps only. Then restart Outpost: `systemctl --user restart outpost`. The store grows but never
shrinks, and must stay mounted: Outpost refuses to run on the empty folder underneath. Keep
the disk budget (**Settings › Storage**) under the free space of the disk the image is on.

### 5. First password

```bash
journalctl --user -u outpost -n 20 | grep setup=
```

Open the link it prints and choose a username and password. The link works once. After that
the page is `http://<the machine>:5274`.

Page won't load from another device? Open the port: `sudo ufw allow 5274/tcp`.

### 6. Finish in Settings

1. **Integrations › Claude › Sign in with Claude** — or paste an API key. Required.
2. **General › Account** — the name and email chats commit as.
3. **Integrations › GitHub** — a fine-grained token, used to clone and push.
4. **Repos** — add your repos.
5. **General › About this machine** — lists anything still missing and where to enter it.

Then **New chat**. The first one takes a minute longer while the container image builds.

## Move to another machine

1. Set up the new machine through step 5.
2. Old machine: **Settings › General › Export setup**.
3. New machine: **Import setup**, then enter the secrets it lists.

The export holds repos, settings and schedules — never secrets. Chats do not move, so push
what matters first. A workspace store belongs to the machine, not the export: make one on the
new machine (step 4a) before its first chat.

## Update

```bash
cd ~/outpost
git pull
node .yarn/releases/yarn-4.18.0.cjs install --immutable
node .yarn/releases/yarn-4.18.0.cjs build
deploy/install.sh
```

Running chats are not interrupted.

## Develop

```bash
node .yarn/releases/yarn-4.18.0.cjs dev
```

One process, on `127.0.0.1`, no password.

## How it works

- **A chat** is a `claude` process in a rootless Podman container, under its own systemd user
  unit, and it survives a restart of Outpost. It gets its own checkouts, not your whole home
  folder. By default it also shares your Claude Code settings, memory and transcripts, and the
  machine's network; **Settings › General › Containers** narrows both.
- **Status** — working, waiting on you, finished, errored, stalled — comes from Claude Code
  hooks posting to `127.0.0.1:5274`. That address is fixed.
- **Credentials** live in Outpost's secret store, and the design keeps them out of chats: a chat
  gets GitHub, Jenkins and your other hosts as tools Outpost runs for it. It does hold its Claude
  sign-in and any variables you set for its repos.
- **Only chats Outpost started are listed.** Sessions from VS Code or a terminal are
  searchable but are not rows.

## Security

Outpost can start processes and type into your sessions, so:

- Off loopback it requires a password or `OUTPOST_TOKEN`; with neither it answers nothing but
  the one-time setup link.
- On loopback it checks `Host` and `Origin`, against DNS rebinding and cross-site requests.
- The credential is a bearer header, never a cookie.
- It speaks plain http. Keep it on a LAN or VPN you trust, not the open internet.
- A chat's container is a safeguard, not a hard security boundary. Take care with a chat that
  works on code or text you do not trust: narrow it first, and read what it asks to do.

## Where things are

```
server/    the API and everything that touches the machine
src/       the page
deploy/    the systemd unit, its installer, and the new-host setup script
tools/     commands you run (node tools/<name>.mjs): install hooks, set a password, and more
scripts/   the checks 'check' runs, and guards for sessions sharing one checkout
```

Comments in the code cite design docs under `docs/`; the public repo does not include them.

Outpost keeps its state under `~/.outpost/`, plus the login in `~/.outpost-auth.json`.

## Remove it

This deletes every chat's checkout, so push what you want to keep first.

1. Stop Outpost and its chats, and remove the unit:

   ```bash
   systemctl --user disable --now outpost
   systemctl --user stop 'outpost-session-*'
   rm ~/.config/systemd/user/outpost.service
   systemctl --user daemon-reload
   ```

2. Only if you made a workspace store: `sudo umount ~/.outpost/workspaces`, then delete the
   `workspaces.img` line from `/etc/fstab`.
3. Delete its files. Containers own some of them, hence `podman unshare`:

   ```bash
   podman unshare rm -rf ~/.outpost
   rm -rf ~/.outpost-auth.json ~/outpost
   ```

4. In `~/.claude/settings.json`, delete the entries under `hooks` that name
   `127.0.0.1:5274/api/hook`.
5. If nothing else uses them, undo what setup added: `sudo loginctl disable-linger "$USER"`,
   `sudo rm /usr/local/bin/claude`, and the `localhost/outpost-base` images in `podman images`.

Node, Podman, the Claude CLI and the other packages stay, and so do the chats' transcripts, which
Claude Code keeps in `~/.claude/projects`.

## Contributing

Pull requests are welcome; replies may be slow.

- Run `node .yarn/releases/yarn-4.18.0.cjs check` first: typecheck, tests and the build.
- One thing per pull request, and say what you checked and how.
- Match the code around you, and ask before adding a dependency.
- The public repo is generated from a private one. A merged change is carried into the private repo
  before the next update, which would otherwise overwrite it.
- You keep the copyright in what you contribute, and give Danny Ramos the right to use, change
  and license it as part of Outpost, under its licence or any other.

Found a security hole? Report it privately through GitHub's **Security › Report a
vulnerability**, not in an issue or pull request.

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE): run it, change it and share it for any noncommercial
purpose. Selling it or using it in a business needs permission.

Required Notice: Copyright (c) 2026 Danny Ramos (https://github.com/dramos126/outpost-harness)

Third-party notices are in `THIRD-PARTY-NOTICES.md`.
