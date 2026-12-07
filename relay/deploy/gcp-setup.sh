#!/usr/bin/env bash
# One-command CardMirror relay on a fresh Debian 12 VM (built for Google
# Cloud's Always Free e2-micro: 1 GB RAM, so no Docker and no Postgres).
#
#   sudo bash relay/deploy/gcp-setup.sh               # HTTPS at <ip-with-dashes>.sslip.io
#   sudo bash relay/deploy/gcp-setup.sh relay.example.com   # your own domain (A record -> VM)
#
# Safe to run again: it keeps the token and the database, picks up a new
# external IP, and re-installs server.py from this checkout.
#
# What it sets up:
#   - 1 GB swap file (if the VM has no swap)
#   - unattended security upgrades
#   - system user cardmirror-relay, code + venv in /opt/cardmirror-relay
#   - SQLite database in /var/lib/cardmirror-relay/relay.db
#   - token in /etc/cardmirror-relay.env (mode 600, generated once)
#   - systemd service cardmirror-relay (uvicorn, one worker, restart always)
#   - Caddy reverse proxy with automatic HTTPS
#   - daily SQLite backup to /var/lib/cardmirror-relay/backups (keeps 7)
#
# Env overrides: RELAY_SOURCE_URL (where to download server.py and
# requirements.txt when this script is not run from a repo checkout).
set -euo pipefail

APP=cardmirror-relay
APP_USER=cardmirror-relay
APP_DIR=/opt/cardmirror-relay
DATA_DIR=/var/lib/cardmirror-relay
BACKUP_DIR="$DATA_DIR/backups"
ENV_FILE=/etc/cardmirror-relay.env
PORT=8000
RELAY_SOURCE_URL="${RELAY_SOURCE_URL:-https://raw.githubusercontent.com/EthanWu1/cardmirror/main/relay}"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
    die "run as root: sudo bash $0 ${1:-}"
fi

DOMAIN="${1:-}"
if [ -n "$DOMAIN" ] && ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'; then
    die "not a valid host name: $DOMAIN"
fi

# Where this script lives (empty when piped through bash from curl).
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

export DEBIAN_FRONTEND=noninteractive

# ── Swap ─────────────────────────────────────────────────────────────
# 1 GB of RAM is tight while apt and pip run; swap keeps the OOM killer away.
if [ -z "$(swapon --noheadings --show=NAME 2>/dev/null)" ]; then
    say "Adding a 1 GB swap file"
    if [ ! -f /swapfile ]; then
        fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
        chmod 600 /swapfile
        mkswap /swapfile >/dev/null
    fi
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    printf 'vm.swappiness=10\n' > /etc/sysctl.d/90-cardmirror-relay-swap.conf
    sysctl -q -p /etc/sysctl.d/90-cardmirror-relay-swap.conf || true
else
    say "Swap already present, leaving it"
fi

# ── Packages ─────────────────────────────────────────────────────────
say "Installing packages (python3-venv, sqlite3, caddy, unattended-upgrades)"
apt-get update -q
apt-get install -y -q --no-install-recommends \
    ca-certificates curl python3 python3-venv sqlite3 caddy \
    unattended-upgrades apt-listchanges

# ── Unattended security upgrades ─────────────────────────────────────
say "Turning on unattended security upgrades"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

# ── User and folders ─────────────────────────────────────────────────
say "Creating user $APP_USER and folders"
if ! id "$APP_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$APP_USER"
fi
install -d -m 755 -o root -g root "$APP_DIR"
install -d -m 750 -o "$APP_USER" -g "$APP_USER" "$DATA_DIR" "$BACKUP_DIR"

# ── Code + venv ──────────────────────────────────────────────────────
say "Installing the relay code"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../server.py" ] && [ -f "$SCRIPT_DIR/../requirements.txt" ]; then
    cp "$SCRIPT_DIR/../server.py" "$SCRIPT_DIR/../requirements.txt" "$STAGE/"
    echo "    from $(cd "$SCRIPT_DIR/.." && pwd)"
else
    echo "    downloading from $RELAY_SOURCE_URL"
    curl -fsSL "$RELAY_SOURCE_URL/server.py" -o "$STAGE/server.py" \
        || die "could not download server.py; clone the repo on the VM and run relay/deploy/gcp-setup.sh from it"
    curl -fsSL "$RELAY_SOURCE_URL/requirements.txt" -o "$STAGE/requirements.txt" \
        || die "could not download requirements.txt"
fi
python3 -m py_compile "$STAGE/server.py" || die "server.py does not compile"
install -m 644 -o root -g root "$STAGE/server.py" "$STAGE/requirements.txt" "$APP_DIR/"
if [ ! -x "$APP_DIR/venv/bin/python" ]; then
    python3 -m venv "$APP_DIR/venv"
fi
"$APP_DIR/venv/bin/pip" install -q --disable-pip-version-check --no-cache-dir -r "$APP_DIR/requirements.txt"

# ── Token (generated once) ───────────────────────────────────────────
if [ ! -f "$ENV_FILE" ] || ! grep -q '^RELAY_TOKEN=.\+' "$ENV_FILE"; then
    say "Generating the relay token"
    TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
    # Append, so any other settings already in the file are kept.
    touch "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    sed -i '/^RELAY_TOKEN=/d' "$ENV_FILE"
    grep -q '^# CardMirror relay settings' "$ENV_FILE" \
        || echo "# CardMirror relay settings. Keep this file private (mode 600)." >> "$ENV_FILE"
    echo "RELAY_TOKEN=$TOKEN" >> "$ENV_FILE"
else
    say "Keeping the existing token in $ENV_FILE"
fi
grep -q '^RELAY_DB_PATH=' "$ENV_FILE" || echo "RELAY_DB_PATH=$DATA_DIR/relay.db" >> "$ENV_FILE"
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# ── systemd service ──────────────────────────────────────────────────
say "Installing the $APP service"
cat > "/etc/systemd/system/$APP.service" <<EOF
[Unit]
Description=CardMirror relay
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
Group=$APP_USER
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP_DIR
# One worker only: live push lives in this process. --limit-concurrency
# counts open SSE streams too (1024 suits a 1 GB VM; raise it, and
# LimitNOFILE, on a bigger one). --timeout-graceful-shutdown keeps a restart
# from waiting forever on open streams. Caddy on 127.0.0.1 passes the real
# client address in X-Forwarded-For.
ExecStart=$APP_DIR/venv/bin/uvicorn server:app --host 127.0.0.1 --port $PORT --limit-concurrency 1024 --timeout-graceful-shutdown 5 --proxy-headers --forwarded-allow-ips 127.0.0.1 --no-server-header
Restart=always
RestartSec=2
LimitNOFILE=8192
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF

# ── Daily backup ─────────────────────────────────────────────────────
say "Installing the daily backup"
cat > /usr/local/bin/cardmirror-relay-backup <<EOF
#!/bin/sh
# Online SQLite backup of the relay database; keeps the newest 7.
set -eu
db="$DATA_DIR/relay.db"
dir="$BACKUP_DIR"
[ -f "\$db" ] || exit 0
mkdir -p "\$dir"
out="\$dir/relay-\$(date -u +%Y%m%d-%H%M%S).db"
sqlite3 "\$db" ".timeout 30000" ".backup '\$out'"
gzip -f "\$out"
find "\$dir" -maxdepth 1 -name 'relay-*.db.gz' -type f | sort -r | tail -n +8 | xargs -r rm -f --
EOF
chmod 755 /usr/local/bin/cardmirror-relay-backup

cat > "/etc/systemd/system/$APP-backup.service" <<EOF
[Unit]
Description=Back up the CardMirror relay database

[Service]
Type=oneshot
User=$APP_USER
Group=$APP_USER
ExecStart=/usr/local/bin/cardmirror-relay-backup
EOF

cat > "/etc/systemd/system/$APP-backup.timer" <<EOF
[Unit]
Description=Daily CardMirror relay backup

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now "$APP-backup.timer" >/dev/null
systemctl enable "$APP" >/dev/null
systemctl restart "$APP"

# ── Host name ────────────────────────────────────────────────────────
if [ -z "$DOMAIN" ]; then
    IP="$(curl -fsS -m 5 -H 'Metadata-Flavor: Google' \
        http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip 2>/dev/null || true)"
    if ! printf '%s' "$IP" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
        die "could not read this VM's external IP from Google's metadata server. Give the VM an external IP, or pass a host name: sudo bash $0 relay.example.com"
    fi
    DOMAIN="${IP//./-}.sslip.io"
fi

# ── Caddy (automatic HTTPS) ──────────────────────────────────────────
say "Configuring Caddy for https://$DOMAIN"
CADDYFILE=/etc/caddy/Caddyfile
MARKER="# managed by cardmirror-relay gcp-setup.sh"
if [ -f "$CADDYFILE" ] && ! grep -qF "$MARKER" "$CADDYFILE" && grep -q '[^[:space:]]' "$CADDYFILE"; then
    # Debian ships a placeholder Caddyfile; keep a copy of whatever was there.
    cp "$CADDYFILE" "$CADDYFILE.bak.$(date +%Y%m%d%H%M%S)"
fi
cat > "$CADDYFILE" <<EOF
$MARKER
$DOMAIN {
	reverse_proxy 127.0.0.1:$PORT {
		# Server-sent events: pass every frame through at once.
		flush_interval -1
	}
}
EOF
caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || die "Caddy rejected $CADDYFILE"
systemctl enable caddy >/dev/null
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# ── Check ────────────────────────────────────────────────────────────
say "Checking the relay"
ok_local=no
for _ in $(seq 1 30); do
    if curl -fsS -m 3 "http://127.0.0.1:$PORT/relay/health" >/dev/null 2>&1; then ok_local=yes; break; fi
    sleep 1
done
[ "$ok_local" = yes ] || die "the relay did not start. See: sudo journalctl -u $APP -n 50"

ok_https=no
# Ask Caddy directly (--resolve) so this works even where a VM cannot reach
# its own external IP. A valid certificate means Let's Encrypt reached the
# VM on ports 80/443, so the firewall is open too.
for _ in $(seq 1 45); do
    if curl -fsS -m 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/relay/health" >/dev/null 2>&1; then ok_https=yes; break; fi
    sleep 2
done

TOKEN="$(sed -n 's/^RELAY_TOKEN=//p' "$ENV_FILE" | head -n 1)"
REPO_HINT="relay/deploy/update.sh"
[ -n "$SCRIPT_DIR" ] && REPO_HINT="$SCRIPT_DIR/update.sh"

cat <<EOF

============================================================
 CardMirror relay is running.

 Relay URL:    https://$DOMAIN/relay
 Relay token:  $TOKEN

 In CardMirror on every machine: Settings -> Collaboration ->
 paste the URL and token, then press Test connection.
============================================================
EOF
if [ "$ok_https" != yes ]; then
    cat <<EOF

 NOTE: https://$DOMAIN is not answering yet. Usually the certificate
 is still being issued (give it a minute). If it stays down, check
 that the VM's firewall allows HTTP and HTTPS (ports 80 and 443) and
 read: sudo journalctl -u caddy -n 50
EOF
fi
cat <<EOF

 Logs:     sudo journalctl -u $APP -f        (Caddy: -u caddy)
 Update:   cd <repo> && git pull && sudo bash $REPO_HINT
 Backups:  $BACKUP_DIR (daily, newest 7)
 Token:    sudo cat $ENV_FILE
EOF
