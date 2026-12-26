#!/usr/bin/env bash
# The workspace store (docs/modules/workspaces-data.md, *Clones*): an XFS image with reflink,
# loop-mounted where Outpost keeps its workspaces, so a chat's copy of a write dataset is a
# clone of one shared base: seconds and a few MB, not a full copy.
#
# Only for a disk that cannot already clone: ext4, Ubuntu's default. On btrfs, or XFS made with
# reflink, Outpost clones with no store and this script says so. Run it as the Outpost user; it
# asks for sudo to install xfsprogs, to add the image's line to /etc/fstab and to mount it.
#
#   deploy/make-store.sh                a store at an empty workspaces folder (a new machine)
#   deploy/make-store.sh --size 150G    the image's size; sparse, so it takes disk as it fills
#   deploy/make-store.sh --migrate      a machine with chats: every session and Outpost are
#                                       stopped, the chats moved in, the old folder kept aside
#   deploy/make-store.sh --grow 150G    a bigger store, while it is in use (it never shrinks)
#   deploy/make-store.sh --check        whether the workspaces folder clones (exit 0) or not (1)
set -euo pipefail

home="${OUTPOST_HOME:-$HOME/.outpost}"
ws="${OUTPOST_WORKSPACES:-$home/workspaces}"
image="${OUTPOST_STORE_IMAGE:-$home/workspaces.img}"
store_file="$home/store.json"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"

size="100G"
mode="make"
while [ $# -gt 0 ]; do
  case "$1" in
    --size) size="$2"; shift 2 ;;
    --grow) mode="grow"; size="$2"; shift 2 ;;
    --migrate) mode="migrate"; shift ;;
    --check) mode="check"; shift ;;
    *) echo "make-store.sh: unknown option $1" >&2; exit 2 ;;
  esac
done

die() { echo "make-store.sh: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
ask() {
  # From the terminal, not stdin: piped from curl, stdin is this script. Nobody to ask is a no.
  local answer=""
  [ -r /dev/tty ] || return 1
  read -r -p "$1 [y/N] " answer </dev/tty || return 1
  [ "$answer" = "y" ] || [ "$answer" = "Y" ]
}

[ "$(id -u)" -ne 0 ] || die "run this as the Outpost user, not root"

# Whether a folder clones: a cp --reflink=always, which refuses rather than copying.
clones() {
  local d="$1" a
  [ -d "$d" ] || return 1
  a="$(mktemp -p "$d" .clone-probe.XXXXXX)" || return 1
  head -c 65536 /dev/urandom >"$a"
  if cp --reflink=always "$a" "$a.b" 2>/dev/null; then
    rm -f "$a" "$a.b"
    return 0
  fi
  rm -f "$a" "$a.b"
  return 1
}

is_store() { [ -f "$ws/.outpost-store" ] && mountpoint -q "$ws"; }

# The fstab line: loop, `discard` so a deleted file gives its blocks back to the disk under the
# sparse image (without it the image only grows), `nofail` so a boot without it goes on and
# Outpost refuses to run on the empty folder underneath (store.mjs), and mounted before the
# user's manager, which starts Outpost.
fstab_line() {
  local at="$1"
  printf '%s %s xfs loop,discard,noatime,nofail,x-systemd.requires-mounts-for=%s,x-systemd.before=user@%s.service 0 0\n' \
    "$image" "$at" "$(dirname "$image")" "$(id -u)"
}

write_store_file() {
  node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ image: process.argv[2], mount: process.argv[3], createdAt: Date.now() }, null, 2) + "\n")' \
    "$store_file" "$image" "$ws"
}

need_xfs() {
  command -v mkfs.xfs >/dev/null && return 0
  command -v apt-get >/dev/null || die "mkfs.xfs is missing; install xfsprogs, then run this again"
  step "xfsprogs"
  sudo apt-get install -y xfsprogs
}

# A sparse image is promised more than it holds: past the disk under it, XFS stops with errors.
# The disk budget (Settings › Storage) is what keeps the store under that; say what is free.
make_image() {
  [ ! -e "$image" ] || die "$image already exists; remove it, or set OUTPOST_STORE_IMAGE"
  local free
  free="$(df -Pk "$(dirname "$image")" | awk 'NR==2 {print int($4/1048576)}')"
  echo "image $image, $size, sparse; ${free} GB free on the disk under it"
  echo "keep the disk budget well under ${free} GB (Settings › Storage)"
  mkdir -p "$(dirname "$image")"
  truncate -s "$size" "$image"
  mkfs.xfs -q -m reflink=1 "$image"
}

case "$mode" in
check)
  mkdir -p "$ws"
  if is_store || clones "$ws"; then echo "$ws clones: Outpost clones datasets there, no store needed"; exit 0; fi
  echo "$ws does not clone: deploy/make-store.sh makes a store for it"
  exit 1
  ;;

grow)
  is_store || die "$ws is not a mounted store"
  dev="$(findmnt -n -o SOURCE "$ws")"
  step "grow to $size"
  truncate -s "$size" "$image"
  # The loop device keeps the size it was set up with until told to look again.
  sudo losetup -c "$dev"
  sudo xfs_growfs "$ws" >/dev/null
  df -h "$ws"
  exit 0
  ;;

make)
  if is_store; then echo "$ws is already a store"; exit 0; fi
  mkdir -p "$ws"
  if clones "$ws"; then echo "$ws already clones: Outpost clones datasets there, no store needed"; exit 0; fi
  [ -z "$(ls -A "$ws")" ] || die "$ws holds chats; run with --migrate to move them into a store"
  need_xfs
  step "image"
  make_image
  step "mount at $ws (sudo)"
  grep -qsF " $ws xfs " /etc/fstab || fstab_line "$ws" | sudo tee -a /etc/fstab >/dev/null
  sudo systemctl daemon-reload
  sudo mount "$ws"
  sudo chown "$(id -u):$(id -g)" "$ws"
  touch "$ws/.outpost-store"
  write_store_file
  clones "$ws" || die "the store is mounted but does not clone; nothing else was changed"
  echo "store ready. Restart Outpost so it clones from now on: systemctl --user restart outpost"
  exit 0
  ;;

migrate)
  if is_store; then echo "$ws is already a store"; exit 0; fi
  if clones "$ws"; then echo "$ws already clones: no store needed"; exit 0; fi
  new="$ws.new"
  old="$ws.ext4-old"
  [ ! -e "$old" ] || die "$old exists from an earlier move; look in it, remove it, and run this again"
  [ ! -e "$new" ] || die "$new is in the way; unmount and remove it first"
  need_xfs
  step "image"
  make_image
  step "mount at $new for the move (sudo)"
  mkdir -p "$new"
  sudo mount -o loop,discard,noatime "$image" "$new"
  sudo chown "$(id -u):$(id -g)" "$new"
  touch "$new/.outpost-store"
  clones "$new" || die "the new store does not clone; unmount $new and remove $image"
  echo "Every session and Outpost itself are stopped for the move, then started again."
  ask "Stop them and move every chat into the store now?" || die "stopped before anything was moved; $new is still mounted (sudo umount $new)"
  step "stop"
  systemctl --user stop outpost
  systemctl --user stop 'outpost-session-*' || true
  step "move"
  if ! node "$root/tools/store-migrate.mjs" --from "$ws" --to "$new"; then
    echo "The move failed; nothing was swapped. To go back: sudo umount $new; rm -r $new $image; systemctl --user start outpost" >&2
    exit 1
  fi
  step "swap (sudo)"
  sudo umount "$new"
  rmdir "$new"
  mv "$ws" "$old"
  mkdir "$ws"
  grep -qsF " $ws xfs " /etc/fstab || fstab_line "$ws" | sudo tee -a /etc/fstab >/dev/null
  sudo systemctl daemon-reload
  sudo mount "$ws"
  [ -f "$ws/.outpost-store" ] || die "the store mounted without its marker; the old folder is at $old"
  write_store_file
  step "start"
  systemctl --user start outpost
  cat <<EOF

Done. Chats now live in the store; Settings › Storage says "cloned per chat".
The old folder is kept at $old, so you can go back. Once a few chats look right, remove it
(container files in it belong to other ids, hence podman unshare):
  podman unshare rm -rf $old
EOF
  ;;
esac
