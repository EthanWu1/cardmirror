# CardMirror relay (self-hosting)

The server behind CardMirror's collaboration features — both **card
sharing** (store-and-forward mailbox) and **co-editing** (real-time
session rooms). Everything is **end-to-end encrypted by the app** —
this server only ever sees opaque ciphertext, a hashed routing code,
and timestamps. Mailbox messages are forgotten after 3 hours whether
or not they were delivered; co-editing rooms hold their (encrypted)
session log until the host ends the session or the room has been idle
for 7 days. New cards and session updates are live-pushed to connected
apps over SSE; the app also catches up by polling on every reconnect,
so nothing is lost while a machine is offline.

Run your own if you'd rather not use the official relay. Everyone
sharing cards with each other must point at the same relay.

## Quick start (docker compose)

```sh
cd relay
RELAY_TOKEN=$(openssl rand -hex 24) docker compose up -d
```

Then in CardMirror on every machine: **Settings → Collaboration** →
**Custom relay URL** = `http://<your-host>:8410/relay`, **Custom relay
token** = the same token. Use HTTPS (a reverse proxy such as Caddy or
your platform's TLS) for anything beyond a LAN.

## Free Google Cloud VM

Google Cloud's Always Free tier includes one small VM, which is enough
for a relay used by a team. The relay runs on SQLite there (no Docker,
no Postgres), behind Caddy for automatic HTTPS.

1. In the Google Cloud console, **Compute Engine → VM instances → Create
   instance**: machine type **e2-micro**, a free-tier region
   (`us-west1`, `us-central1` or `us-east1`), boot disk **Debian 12**,
   standard persistent disk (up to 30 GB is free), and tick **Allow HTTP
   traffic** and **Allow HTTPS traffic**. Check Google's current
   free-tier terms before you create it.
2. Open **SSH** on the VM and run:

   ```sh
   sudo apt-get install -y git
   git clone https://github.com/EthanWu1/cardmirror.git
   sudo bash cardmirror/relay/deploy/gcp-setup.sh
   ```

   It prints a **relay URL** like `https://34-56-78-90.sslip.io/relay`
   and a **token**. To use your own domain instead, point its DNS A
   record at the VM and run `sudo bash cardmirror/relay/deploy/gcp-setup.sh relay.example.com`.
3. In CardMirror on every machine: **Settings → Collaboration** → paste
   the URL and token → **Test connection**.

Running the script again is safe: it keeps the token and the data.

- Logs: `sudo journalctl -u cardmirror-relay -f`
- Update: `cd cardmirror && git pull && sudo bash relay/deploy/update.sh`
  (it rolls back if the new version does not start)
- Token: `sudo cat /etc/cardmirror-relay.env`
- Backups: daily, the newest 7 in `/var/lib/cardmirror-relay/backups`
- The sslip.io name comes from the VM's external IP. If the IP changes
  (an ephemeral IP can change when the VM is stopped), run the setup
  script again and paste the new URL into the app; reserve a static IP
  to avoid this.

## Running it elsewhere

Any host that runs a Python process works (Railway, Fly, a VPS…).
Requirements:

- env `RELAY_TOKEN` (any long random string — it's the shared bearer,
  not the privacy mechanism).
- A database: `DATABASE_URL` for Postgres, or leave it unset to use a
  SQLite file (`data/relay.db` next to `server.py`, or the path in
  `RELAY_DB_PATH`; a `sqlite:///…` URL also works). SQLite suits a
  small relay on one machine; use Postgres for heavy use.
- **Exactly one worker process** (`uvicorn server:app`, no
  `--workers`): the live-push registry is in-process.
- Recommended: `--limit-concurrency 4096` (the Dockerfile sets this) as
  a connection-storm backstop. It counts long-lived SSE streams too, so
  keep it far above the number of apps you expect connected at once.
- Required: `--timeout-graceful-shutdown 5` (the Dockerfile sets this).
  Without it a stopped instance waits forever for its open SSE streams
  and lingers as an unbound zombie that keeps heartbeating old clients
  while the new instance owns the port — their live pushes then go
  nowhere until the clients notice on their own.
- The tables are created automatically on first start.

Health check: `GET /relay/health` → `{"ok": true}` (no auth).

Tests: `python -m venv .venv`, install `requirements.txt` plus `httpx
pytest` into it, then `python -m pytest -q` in `relay/` (SQLite, including
a concurrency test against a real uvicorn). Set `RELAY_TEST_PG_URL` to a
throwaway Postgres database to run the same tests on Postgres too; its
relay tables are dropped first.

## Notes

- One `RELAY_TOKEN` covers both features — card sharing and co-editing
  sessions authenticate with the same shared bearer.
- Co-editing rooms: at most **30 streams** per room by default
  (configurable with `MAX_STREAMS_PER_ROOM`, enforced at stream connect),
  5 MB per update (the app chunks bigger ones), 200 MB stored per room.
  A reconnecting app reclaims its own stream slot, so reconnects after
  sleep or a network change never stack up against the cap.
- Optional: `MAX_STREAM_LIFETIME_SECONDS` (default `1800` = 30 min) caps how
  long any one SSE stream stays open before the server closes it and the
  app reconnects. This is the reap-of-last-resort for a slot whose client
  vanished without the server ever seeing the socket close — common when a
  TLS-terminating proxy (nginx/Caddy/most PaaS routers) holds the upstream
  connection open after the app drops. Without it such "ghost" slots pile
  up until a room answers 409 "room is full" to its own participants.
  `0` disables it.
- Payload cap 25 MB decompressed / 30 MB gzipped per send.
- Poll returns at most 100 messages, oldest first; the app deletes
  each message after it lands.
- CardMirror also works against a relay without the `/stream`
  endpoint by falling back to interval polling — but this server
  includes push, so you get instant delivery.
- Plugin allowlist: clients pointed at this relay ask it which GitHub
  repos the in-app plugin installer may install from
  (`GET /relay/plugin-allowlist`, no auth — public data). Configure
  the list with `RELAY_PLUGIN_ALLOWLIST` (comma-separated
  `owner/repo`); it defaults to the app's built-in list, so leaving it
  alone changes nothing. Plugins run with full access to CardMirror
  and your users' documents — curate deliberately. Individual users
  who want arbitrary repos can instead run
  `__plugins('community-on')` in the app's console.
