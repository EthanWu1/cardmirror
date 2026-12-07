#!/usr/bin/env bash
# Update a relay installed by gcp-setup.sh, then restart it.
#
#   sudo bash relay/deploy/update.sh                 # git pull this checkout, install its relay/server.py
#   sudo bash relay/deploy/update.sh /path/server.py # install a given file
#   sudo bash relay/deploy/update.sh /path/relay     # or a folder holding server.py (+ requirements.txt)
#
# The token and database are untouched. If the new version does not answer
# its health check, the previous server.py is put back.
set -euo pipefail

# Everything runs inside main(), so bash has read the whole file before
# `git pull` can rewrite it.
main() {
APP=cardmirror-relay
APP_DIR=/opt/cardmirror-relay
PORT=8000

say() { printf '==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash $0 ${1:-}"
[ -x "$APP_DIR/venv/bin/python" ] || die "$APP_DIR is not set up; run gcp-setup.sh first"

SRC="${1:-}"
if [ -z "$SRC" ]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    SRC="$(cd "$SCRIPT_DIR/.." && pwd)"
    REPO="$(git -C "$SRC" rev-parse --show-toplevel 2>/dev/null || true)"
    if [ -n "$REPO" ]; then
        say "Pulling $REPO"
        # Pull as the checkout's owner, not root (git refuses foreign-owned repos).
        OWNER="$(stat -c %U "$REPO")"
        if [ "$OWNER" = root ]; then
            git -C "$REPO" pull --ff-only
        else
            runuser -u "$OWNER" -- git -C "$REPO" pull --ff-only
        fi
    else
        say "$SRC is not a git checkout; installing it as it is"
    fi
fi

if [ -d "$SRC" ]; then
    NEW_SERVER="$SRC/server.py"
    NEW_REQS="$SRC/requirements.txt"
else
    NEW_SERVER="$SRC"
    NEW_REQS="$(dirname "$SRC")/requirements.txt"
fi
[ -f "$NEW_SERVER" ] || die "no server.py at $NEW_SERVER"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp "$NEW_SERVER" "$STAGE/server.py"
"$APP_DIR/venv/bin/python" -m py_compile "$STAGE/server.py" || die "$NEW_SERVER does not compile; nothing changed"

if cmp -s "$STAGE/server.py" "$APP_DIR/server.py" && { [ ! -f "$NEW_REQS" ] || cmp -s "$NEW_REQS" "$APP_DIR/requirements.txt"; }; then
    say "Already up to date; restarting anyway"
fi

if [ -f "$NEW_REQS" ] && ! cmp -s "$NEW_REQS" "$APP_DIR/requirements.txt"; then
    say "Installing new requirements"
    "$APP_DIR/venv/bin/pip" install -q --disable-pip-version-check --no-cache-dir -r "$NEW_REQS"
    install -m 644 -o root -g root "$NEW_REQS" "$APP_DIR/requirements.txt"
fi

[ -f "$APP_DIR/server.py" ] && cp -p "$APP_DIR/server.py" "$APP_DIR/server.py.prev"
install -m 644 -o root -g root "$STAGE/server.py" "$APP_DIR/server.py"

healthy() {
    for _ in $(seq 1 30); do
        if curl -fsS -m 3 "http://127.0.0.1:$PORT/relay/health" >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    return 1
}

say "Restarting $APP"
systemctl restart "$APP"
if healthy; then
    say "Updated. Logs: sudo journalctl -u $APP -f"
    exit 0
fi

if [ -f "$APP_DIR/server.py.prev" ]; then
    printf 'The new version did not start. Putting the previous server.py back.\n' >&2
    install -m 644 -o root -g root "$APP_DIR/server.py.prev" "$APP_DIR/server.py"
    systemctl restart "$APP"
    healthy && die "rolled back to the previous version; see: sudo journalctl -u $APP -n 80"
fi
die "the relay is not answering; see: sudo journalctl -u $APP -n 80"
}

main "$@"
