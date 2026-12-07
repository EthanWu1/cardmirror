"""CardMirror card-sharing relay — standalone, self-hostable.

A content-agnostic store-and-forward mailbox with live push:

  POST   /relay/messages              store one addressed (encrypted) bundle
  GET    /relay/messages?recipient=   pull everything addressed to a code
  GET    /relay/stream?recipient=     SSE push: live-delivers new bundles
  DELETE /relay/messages/{msg_id}     acknowledge / remove one delivered bundle
  GET    /relay/health                liveness (no auth)

…plus durable ROOMS for collaboration sessions (opaque encrypted CRDT
update logs with server-assigned delivery cursors):

  POST   /relay/rooms                       create → {roomId}
  POST   /relay/rooms/{id}/updates          append opaque blob → {seq}
  GET    /relay/rooms/{id}/updates?after=N  snapshot (if N predates it) + tail
  GET    /relay/rooms/{id}/stream           SSE: hello{lastSeq}, update/presence frames
  POST   /relay/rooms/{id}/snapshot         {blob, coversThroughSeq} → truncates ≤ seq
  POST   /relay/rooms/{id}/presence         ephemeral fan-out, never stored
  DELETE /relay/rooms/{id}                  end session (tombstone → 410)

This is the same wire contract CardMirror's official relay speaks, so
pointing the app at your own deployment is just Settings → Card Sharing →
Custom relay URL + Custom relay token. Everyone sharing cards with each
other must use the same relay.

Design notes:
  - Directed addressing: a sender POSTs to the recipient's routing code;
    the recipient receives only its own code and never sends to itself,
    so there is no self-echo.
  - Store-then-push: POST writes the row first (durability), then
    live-pushes to any open /relay/stream connections. Clients catch up
    via GET on every (re)connect, so delivery is at-least-once and the
    client's per-message dedupe absorbs overlap.
  - Messages are swept after 3 hours whether or not they were fetched
    (lazy expiry via a created_at cutoff on reads + a background sweeper).
  - The in-process push registry requires a SINGLE worker process (run
    plain `uvicorn`, no --workers).
  - DB-touching handlers are sync `def` on purpose: Starlette runs them
    in its threadpool, keeping the blocking psycopg driver off the
    event loop (which must stay free to serve SSE streams and accept
    connections). The pool is sized to the threadpool; exhaustion sheds
    as 503. Run uvicorn with `--limit-concurrency` sized WELL ABOVE the
    expected number of concurrent SSE streams (it counts long-lived
    connections) — e.g. 4096 — as a connection-storm backstop.

Rooms design notes:
  - `seq` is a delivery cursor, not a semantic order: CRDT updates are
    commutative, so the server only promises "give me everything after
    N" resumption. A global sequence shared across rooms is fine (gaps
    within a room are expected and harmless).
  - Compaction is the CLIENT's job (the server cannot read ciphertext):
    a client periodically uploads an encrypted snapshot covering
    everything through seq S; the server then deletes updates ≤ S.
    Joins fetch snapshot + tail, bounding join time on large docs.
  - Ended sessions tombstone (410, distinct from never-existed 404) so
    clients can tell "session over" from "bad room id". Idle rooms are
    garbage-collected after ROOM_IDLE_GC — generous by design: a
    session legitimately spans a travel day + tournament weekend with
    long fully-offline gaps.
  - At most MAX_STREAMS_PER_ROOM concurrent streams per room (409 on
    the next), which is also the participant ceiling. A reconnecting
    client RECLAIMS its own slot (keyed by its per-session `sid`, or an
    explicit `cid`), and no stream outlives MAX_STREAM_LIFETIME_SECONDS,
    so sockets a proxy kept open after the client vanished cannot fill a
    room with ghosts.

PRIVACY: the card payload is end-to-end encrypted by the CardMirror
client. This server stores the bundle OPAQUELY (the `body` column) and
must never log or inspect it — only routing codes, ids, and counts are
ever touched here. Room update/snapshot/presence blobs are equally
opaque ciphertext: store, forward, count — never decode.

Env:
  RELAY_TOKEN    required — the shared bearer your CardMirror clients
                 configure as "Custom relay token".
  DATABASE_URL   optional — Postgres, e.g.
                 postgresql://user:pass@localhost:5432/relay
                 Unset (or a sqlite:/// URL) runs on SQLite instead.
  RELAY_DB_PATH  optional — the SQLite file when DATABASE_URL is unset
                 (default: data/relay.db next to this file).
  PORT           optional (default 8000; the Dockerfile wires this up).
  RELAY_CORS_ORIGINS  optional (default "*") — comma-separated allowed
                 origins for browser/PWA collab clients. "*" is safe
                 here (the auth is a bearer header, not a cookie).
  MAX_STREAMS_PER_ROOM  optional (default 30) — per-room SSE cap.
  MAX_STREAM_LIFETIME_SECONDS  optional (default 1800; 0 disables) — the
                 server closes any one stream after this long and the
                 client reconnects (reaps ghost slots).

See README.md for one-command deployment with docker compose.
"""
import asyncio
import base64
import gzip
import hmac
import ipaddress
import json
import logging
import os
import re
import threading
import time
import uuid
import zlib
from collections import OrderedDict
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import AsyncIterator, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from starlette.concurrency import run_in_threadpool
from sqlalchemy import JSON, BigInteger, Boolean, Column, DateTime, Index, Integer, String, create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import IntegrityError
from sqlalchemy.exc import TimeoutError as SATimeoutError
from sqlalchemy.orm import Session, declarative_base, sessionmaker

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("relay")

# ── Storage ──────────────────────────────────────────────────────────

DATABASE_URL = (os.getenv("DATABASE_URL") or "").strip()
if not DATABASE_URL:
    # No database server configured: run on a local SQLite file. Fine for a
    # small self-hosted relay (one worker, a few dozen users).
    _db_path = os.getenv("RELAY_DB_PATH") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "data", "relay.db"
    )
    DATABASE_URL = "sqlite:///" + os.path.abspath(_db_path).replace("\\", "/")

# SQLAlchemy 2.1 made psycopg (3) the default driver for plain
# `postgresql://` URLs; 2.0 still reads them as psycopg2. Only psycopg
# is installed (requirements.txt), so name the driver explicitly and the
# same URL works under either SQLAlchemy. `postgres://` (the Heroku-era
# spelling some hosts still hand out) is folded in too.
for _scheme in ("postgresql://", "postgres://"):
    if DATABASE_URL.startswith(_scheme):
        DATABASE_URL = "postgresql+psycopg://" + DATABASE_URL[len(_scheme):]
        break

IS_SQLITE = DATABASE_URL.startswith("sqlite:")

if IS_SQLITE:
    # SQLite: ONE connection, shared by every request in turn.
    #  - All database work is serialized through the pool (pool_size=1), so
    #    two writers can never collide inside this process and SQLite never
    #    answers "database is locked". Handlers hold the connection for
    #    milliseconds, so a queue of 40 threadpool workers drains quickly;
    #    the long pool_timeout keeps a burst from turning into 503s.
    #  - Every transaction starts with BEGIN IMMEDIATE (see _sqlite_begin),
    #    which takes SQLite's write lock up front. That is what stands in for
    #    Postgres's row locks (with_for_update, which SQLite ignores): a
    #    transaction's read-then-write can never interleave with another
    #    writer, even one in a different process (an admin's sqlite3 shell).
    #  - WAL lets readers outside the process (the nightly .backup) run
    #    without blocking the relay; busy_timeout makes the relay wait, not
    #    fail, if such a process briefly holds the lock.
    from sqlalchemy import event
    from sqlalchemy.engine import make_url

    _sqlite_file = make_url(DATABASE_URL).database
    if _sqlite_file and _sqlite_file != ":memory:" and not _sqlite_file.startswith("file:"):
        os.makedirs(os.path.dirname(os.path.abspath(_sqlite_file)), exist_ok=True)
    engine = create_engine(
        DATABASE_URL,
        pool_size=1,
        max_overflow=0,
        pool_timeout=30,
        connect_args={"check_same_thread": False, "timeout": 30},
    )

    @event.listens_for(engine, "connect")
    def _sqlite_on_connect(dbapi_conn, _record) -> None:
        # Hand transaction control to SQLAlchemy (pysqlite's own legacy
        # handling would BEGIN lazily and only before writes), then set the
        # per-connection pragmas. journal_mode must be set outside a
        # transaction, which is why this happens here.
        dbapi_conn.isolation_level = None
        cur = dbapi_conn.cursor()
        try:
            cur.execute("PRAGMA journal_mode=WAL")
            cur.execute("PRAGMA synchronous=NORMAL")
            cur.execute("PRAGMA busy_timeout=30000")
            cur.execute("PRAGMA foreign_keys=ON")
        finally:
            cur.close()

    @event.listens_for(engine, "begin")
    def _sqlite_begin(conn) -> None:
        conn.exec_driver_sql("BEGIN IMMEDIATE")
else:
    # Pool sized to Starlette's sync-handler threadpool (AnyIO default: 40
    # tokens) so worker threads never convoy behind connection checkout. A
    # short pool_timeout turns exhaustion into a clean 503 (see the
    # TimeoutError handler below) instead of an unbounded queue.
    engine = create_engine(
        DATABASE_URL,
        pool_pre_ping=True,
        pool_size=40,
        max_overflow=0,
        pool_timeout=5,
    )
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
Base = declarative_base()

# Postgres keeps its native types; SQLite gets the portable equivalents.
# BIGINT is not a rowid alias in SQLite (it would never autoincrement), so
# the update log's key is INTEGER there — SQLite integers are 64-bit anyway.
_JSONB = JSON().with_variant(JSONB(), "postgresql")
_BIGINT_PK = BigInteger().with_variant(Integer(), "sqlite")


class RelayMessage(Base):
    __tablename__ = "relay_messages"

    id = Column(String, primary_key=True)
    recipient_code = Column(String, nullable=False)
    body = Column(_JSONB, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False, index=True)

    __table_args__ = (
        Index("ix_relay_messages_recipient_created", "recipient_code", "created_at"),
    )


class RelayRoom(Base):
    __tablename__ = "relay_rooms"

    id = Column(String, primary_key=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    last_activity = Column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    bytes_used = Column(BigInteger, default=0, nullable=False)
    tombstoned = Column(Boolean, default=False, nullable=False)


class RelayDocument(Base):
    """A persistent shared document.

    Unlike a temporary session room, a document room outlives its
    participants: the sweeper skips it while it is un-archived, so a shared
    `.cmir` can be reopened days later and still find its history.
    """

    __tablename__ = "relay_documents"

    # Opaque server-side id. In this slice it equals room_id, so the existing
    # rooms transport is reused unchanged.
    id = Column(String, primary_key=True)
    room_id = Column(String, nullable=False, unique=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    archived = Column(Boolean, default=False, nullable=False, index=True)


class RelayDocumentClaim(Base):
    """First-opener claim on a not-yet-shared `.cmir`.

    Two machines opening the same pointer-less file at once used to each host
    a room and write their own pointer into the (synced) file. Each now sends
    an opaque claim id derived from the file's identity and content (the relay
    learns nothing from it) plus the room key wrapped under a key derived the
    same way — readable only by someone holding that same file. The first
    claim wins; a later one gets the winner's room and wrapped key back and
    joins it instead of hosting a second room.

    Its own table (not columns on relay_documents) so `create_all` adds it to
    an existing database without a migration.
    """

    __tablename__ = "relay_document_claims"

    claim = Column(String, primary_key=True)
    doc_id = Column(String, nullable=False)
    wrapped_key = Column(String, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class RelayRoomUpdate(Base):
    __tablename__ = "relay_room_updates"

    # Global autoincrement doubles as the per-room delivery cursor (`seq`).
    # Gaps within a room are expected; clients only rely on "after N".
    id = Column(_BIGINT_PK, primary_key=True, autoincrement=True)
    room_id = Column(String, nullable=False)
    blob = Column(String, nullable=False)  # base64 ciphertext, opaque
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        Index("ix_relay_room_updates_room_id_id", "room_id", "id"),
        # SQLite: AUTOINCREMENT so an id is never reused. Without it SQLite
        # hands out max(id)+1, and after a compaction deletes the newest
        # updates the next one could get a seq at or below the snapshot's
        # coversThroughSeq — clients asking "after N" would never see it.
        {"sqlite_autoincrement": True},
    )


class RelayRoomSnapshot(Base):
    __tablename__ = "relay_room_snapshots"

    room_id = Column(String, primary_key=True)
    blob = Column(String, nullable=False)  # base64 ciphertext, opaque
    covers_through_seq = Column(BigInteger, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


def get_db():
    """Used as Depends(get_db, scope="function"): the session closes when the
    handler returns, BEFORE the response is sent. With the default request
    scope a read-only handler kept its connection (and on SQLite the one
    pooled connection, with its write lock) until a slow client had finished
    downloading the body, stalling every other request."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# ── Limits / lifecycle ───────────────────────────────────────────────

MAX_BYTES = 25 * 1024 * 1024  # decompressed payload cap
MAX_COMPRESSED_BYTES = 30 * 1024 * 1024  # gzip-bomb guard


def gunzip_bounded(raw: bytes, max_bytes: int) -> bytes:
    """Inflate `raw` but stop as soon as the output would exceed `max_bytes`.

    gzip.decompress() inflates the whole body before any size check runs, so a
    30 MiB upload could expand toward ~30 GiB (gzip's ~1032:1 ceiling) in
    process memory first. Streaming through zlib with a running cap bounds the
    memory a malicious body can take to max_bytes + one chunk.
    (Security report 2026-10-08.)
    """
    d = zlib.decompressobj(16 + zlib.MAX_WBITS)  # gzip framing
    out = bytearray()
    view = memoryview(raw)
    step = 256 * 1024
    for i in range(0, len(view), step):
        out += d.decompress(view[i:i + step], max_bytes + 1 - len(out))
        if len(out) > max_bytes:
            raise ValueError("decompressed payload too large")
        # Input the decompressor held back because of the output cap means
        # the body is bigger than allowed; don't keep feeding it.
        if d.unconsumed_tail:
            raise ValueError("decompressed payload too large")
    out += d.flush()
    if len(out) > max_bytes:
        raise ValueError("decompressed payload too large")
    return bytes(out)
TTL = timedelta(hours=3)
MAX_PER_POLL = 100
HEARTBEAT_SECONDS = 25
STREAM_QUEUE_MAX = 100

# Rooms (collaboration sessions)
MAX_UPDATE_BYTES = 5 * 1024 * 1024        # one appended blob (chunked client-side above 256 KiB)
ROOM_CAP_BYTES = 200 * 1024 * 1024        # total stored per room (updates + snapshot)
MAX_UPDATES_PER_PAGE = 200
MAX_STREAMS_PER_ROOM = int(os.getenv("MAX_STREAMS_PER_ROOM", "30"))  # participant ceiling, enforced at stream connect
# Hard ceiling on how long ONE SSE stream stays open before the server closes
# it (the client reconnects with backoff + catch-up). This is the reap-of-last-
# resort for a slot whose client vanished without the server ever seeing the
# socket close — which happens whenever a TLS-terminating proxy holds the
# upstream connection open after the app drops (observed on the hosted relay:
# closed connections kept a room 409-"full" for 75s+). With per-client reclaim
# (below) handling the common reconnect case, this only has to age out true
# orphans, so it can be generous. 0 disables.
MAX_STREAM_LIFETIME_SECONDS = int(os.getenv("MAX_STREAM_LIFETIME_SECONDS", "1800"))  # 30 min
ROOM_IDLE_GC = timedelta(days=7)          # must exceed travel day + tournament weekend

# routing code → open stream queues (single-worker only; see module doc)
_streams: dict[str, set["asyncio.Queue[dict]"]] = {}

# The server's one event loop, captured at startup. Sync (threadpool)
# handlers must never touch _streams or its asyncio.Queues directly —
# they are loop-owned and not thread-safe. All push fan-out is scheduled
# onto the loop via call_soon_threadsafe(_push_to_streams, …).
_loop: Optional[asyncio.AbstractEventLoop] = None


def _push_to_streams(recipient: str, message: dict) -> None:
    """Runs ON the event loop. A full queue sheds the push — the
    client's next catch-up poll covers it (at-least-once delivery)."""
    queues = _streams.get(recipient)
    if not queues:
        return
    for q in list(queues):
        try:
            q.put_nowait(message)
        except asyncio.QueueFull:
            pass


# room id → open stream queues (single-worker only, like _streams)
# room id → {queue: sid}. sid = client-minted stream nonce (?sid= at
# connect); presence POSTs carrying ?from=<same nonce> skip that queue
# (no self-echo). No sid = never skipped (old clients unchanged).
_room_streams: dict[str, dict["asyncio.Queue[dict]", Optional[str]]] = {}

# room id → { client key → that client's live stream queue }. Lets a
# reconnecting client RECLAIM its own slot: when the same client opens a new
# stream, its previous one (often a proxy-orphaned ghost the server never saw
# close) is evicted instead of counted a second time. The key is `cid` when
# given, else the per-session `sid` — stable across one session's stall,
# wake and network-change reconnects, never shared between sessions.
_room_stream_owners: dict[str, dict[str, "asyncio.Queue[dict]"]] = {}


def _push_to_room(room_id: str, frame: dict, skip_sid: Optional[str] = None) -> None:
    """Runs ON the loop; a full queue sheds the push — catch-up recovers.
    `skip_sid` (presence only): no self-echo to the sender's stream."""
    queues = _room_streams.get(room_id)
    if not queues:
        return
    for q, sid in list(queues.items()):
        if skip_sid is not None and sid == skip_sid:
            continue
        try:
            q.put_nowait(frame)
        except asyncio.QueueFull:
            pass


# Rooms ended recently, newest last (loop-owned). A stream admitted in the
# moment between its database check and its registration would otherwise
# miss the room's one "end" frame; stream_room checks this after registering.
_recently_ended: "OrderedDict[str, None]" = OrderedDict()
RECENTLY_ENDED_MAX = 1000


def _end_room(room_id: str) -> None:
    """Runs ON the loop after a room is tombstoned: tell open streams, drop
    its presence tail (a late poller must not see it), remember it."""
    _push_to_room(room_id, {"t": "end"})
    _room_presence.pop(room_id, None)
    _recently_ended[room_id] = None
    _recently_ended.move_to_end(room_id)
    while len(_recently_ended) > RECENTLY_ENDED_MAX:
        _recently_ended.popitem(last=False)


def _sweep(db: Session) -> int:
    cutoff = datetime.utcnow() - TTL
    removed = (
        db.query(RelayMessage)
        .filter(RelayMessage.created_at < cutoff)
        .delete(synchronize_session=False)
    )
    # Room GC: idle rooms tombstone (clients see 410 "session ended");
    # tombstones past a second idle period are dropped entirely.
    idle_cutoff = datetime.utcnow() - ROOM_IDLE_GC
    idle = (
        db.query(RelayRoom)
        .filter(RelayRoom.last_activity < idle_cutoff)
        .all()
    )
    # A live persistent document is never idle-collected — its whole point is
    # to outlive the session that created it.
    persistent_room_ids = {
        row[0]
        for row in db.query(RelayDocument.room_id)
        .filter(RelayDocument.archived == False)  # noqa: E712
        .all()
    }
    for room in idle:
        if room.id in persistent_room_ids and not room.tombstoned:
            continue
        db.query(RelayRoomUpdate).filter(RelayRoomUpdate.room_id == room.id).delete(
            synchronize_session=False
        )
        db.query(RelayRoomSnapshot).filter(RelayRoomSnapshot.room_id == room.id).delete(
            synchronize_session=False
        )
        if room.tombstoned:
            db.delete(room)
        else:
            room.tombstoned = True
            room.bytes_used = 0
    db.commit()
    return removed


def _sweeper_loop() -> None:
    while True:
        time.sleep(300)
        # Free the last tails of rooms that went quiet (no later POST would
        # trigger the prune). Scheduled ON the loop, which owns the dict.
        if _loop is not None:
            _loop.call_soon_threadsafe(_prune_presence, time.monotonic())
        db = SessionLocal()
        try:
            removed = _sweep(db)
            if removed:
                logger.info("[relay] swept %d expired message(s)", removed)
            _sweep_expired_claims(db)
        except Exception as e:  # never let the sweeper kill the thread
            logger.warning("[relay] sweep error: %s", e)
        finally:
            db.close()


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    global _loop
    _loop = asyncio.get_running_loop()
    Base.metadata.create_all(engine)
    threading.Thread(target=_sweeper_loop, daemon=True).start()
    yield


app = FastAPI(title="CardMirror relay", lifespan=_lifespan)

# CORS: collaboration sessions are driven from the browser/renderer via
# `fetch` (the mailbox card-sharing path runs in Electron's main process,
# which is not a browser and never triggers CORS — hence this was not
# needed before). A web/PWA client at a different origin needs the relay
# to answer CORS preflights. The bearer token is a header, not a cookie,
# so credential-less "*" is safe; lock it down with RELAY_CORS_ORIGINS
# (comma-separated) when serving a known front end.
_cors = os.getenv("RELAY_CORS_ORIGINS", "*").strip()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if _cors == "*" else [o.strip() for o in _cors.split(",") if o.strip()],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(SATimeoutError)
async def _pool_exhausted(_request: Request, _exc: SATimeoutError) -> JSONResponse:
    # Connection-pool checkout timed out: the server is at capacity.
    # Shed with a clean 503 — clients retry (send is user-driven; polls
    # retry next interval; streams reconnect with backoff).
    return JSONResponse({"detail": "relay busy, retry shortly"}, status_code=503)


# ── Auth ─────────────────────────────────────────────────────────────


_VER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$")
_PRE_RANK = {"alpha": 0, "beta": 1, "rc": 2}


def _parse_version(s: str):
    """Prerelease-aware key for CardMirror's version shapes, or None."""
    m = _VER_RE.match(s.strip())
    if not m:
        return None
    core = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    pre = m.group(4)
    if pre is None:
        return core + (1, 0, 0)
    parts = pre.split(".")
    rank = _PRE_RANK.get(parts[0].lower(), 1)
    num = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
    return core + (0, rank, num)


@app.middleware("http")
async def _min_version_gate(request, call_next):
    """OPT-IN minimum-client-version gate (mirrors the official relay's).

    Dormant unless BOTH env vars are set:
      RELAY_MIN_CLIENT_VERSION  e.g. "1.0.0"
      RELAY_MIN_VERSION_SCOPE   "rooms" (block room CREATION only) or
                                "all" (rooms + mailbox)

    Clients >= 0.1.0-beta.32 send X-CardMirror-Version; older builds
    send nothing and read as below any floor. Refusals are 426. This
    runs before token auth (it is a middleware), which is acceptable
    for an opt-in self-hosted policy knob; the official relay checks
    auth first. Unparseable floors fail open.
    """
    floor_s = os.getenv("RELAY_MIN_CLIENT_VERSION", "").strip()
    scope = os.getenv("RELAY_MIN_VERSION_SCOPE", "off").strip().lower()
    if floor_s and scope in ("rooms", "all"):
        path, method = request.url.path, request.method
        gated = path == "/relay/rooms" and method == "POST"
        if not gated and scope == "all":
            gated = (
                path.startswith("/relay/rooms/")
                or path == "/relay/messages"
                or path.startswith("/relay/messages/")
                or path == "/relay/stream"
            )
        if gated:
            floor = _parse_version(floor_s)
            if floor is not None:
                got = _parse_version(request.headers.get("x-cardmirror-version", ""))
                if got is None or got < floor:
                    return JSONResponse(
                        {"detail": {"error": "update-required", "minVersion": floor_s}},
                        status_code=426,
                    )
    return await call_next(request)


def require_relay_token(authorization: Optional[str] = Header(None)) -> None:
    """Shared bearer token. This stops the relay being an open public
    service; it is NOT the privacy mechanism (payloads are end-to-end
    encrypted, and the per-recipient routing code is the isolation
    boundary)."""
    expected = os.getenv("RELAY_TOKEN", "")
    if not expected:
        raise HTTPException(500, "RELAY_TOKEN not configured on server")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Missing bearer token")
    if not hmac.compare_digest(authorization[len("Bearer "):], expected):
        raise HTTPException(401, "Invalid relay token")


def _epoch_ms(dt: datetime) -> int:
    return int(dt.replace(tzinfo=timezone.utc).timestamp() * 1000)


# ── Routes ───────────────────────────────────────────────────────────


@app.get("/relay/health")
def relay_health() -> dict:
    return {"ok": True}


# Plugin-install allowlist for CardMirror clients pointed at THIS relay
# (the client fetches it from whichever relay it is configured to use).
# Ungated like /health — it is public data, and the OPERATOR of a
# self-hosted relay is the right party to curate what their users'
# installers accept (plugins are full-trust code). Configure with
# RELAY_PLUGIN_ALLOWLIST (comma-separated owner/repo); the default
# matches the app's baked floor. Individuals who want arbitrary repos
# use the in-app console unlock instead: __plugins('community-on').
_DEFAULT_PLUGIN_ALLOWLIST = "shreerammodi/ebb,shreerammodi/cardmirror-ebb-plugin"


@app.get("/relay/plugin-allowlist")
def plugin_allowlist() -> dict:
    raw = os.getenv("RELAY_PLUGIN_ALLOWLIST", _DEFAULT_PLUGIN_ALLOWLIST)
    repos = sorted({r.strip().lower() for r in raw.split(",") if r.strip()})
    return {"schema": 1, "repos": repos}


async def _raw_body(request: Request) -> bytes:
    """Reads the request body on the event loop (a sync handler cannot
    await); everything after this runs on a worker thread."""
    return await request.body()


# Deliberately a sync `def`: Starlette runs it in the threadpool, so the
# blocking psycopg commit never executes on the event loop. Under
# sustained load the loop previously convoyed and stopped reading new
# connections entirely (permanent accept-path stall at ~200 msg/s,
# CPU idle); threadpool execution + the pool sizing above removes the
# failure mode — overload now degrades to clean 503s instead.
@app.post("/relay/messages", status_code=202, dependencies=[Depends(require_relay_token)])
def post_message(
    raw: bytes = Depends(_raw_body),
    content_encoding: Optional[str] = Header(None),
    db: Session = Depends(get_db, scope="function"),
) -> JSONResponse:
    if len(raw) > MAX_COMPRESSED_BYTES:
        raise HTTPException(413, "payload too large")

    if "gzip" in (content_encoding or "").lower():
        try:
            data = gunzip_bounded(raw, MAX_BYTES)
        except ValueError:
            raise HTTPException(413, "payload too large")
        except Exception:
            raise HTTPException(400, "invalid gzip body")
    else:
        data = raw

    if len(data) > MAX_BYTES:
        raise HTTPException(413, "payload too large")

    try:
        payload = json.loads(data) if data else {}
    except Exception:
        raise HTTPException(400, "invalid json")

    if not isinstance(payload, dict):
        raise HTTPException(400, "invalid payload")
    recipient = payload.get("recipientCode")
    if not isinstance(recipient, str) or not recipient:
        raise HTTPException(400, "missing recipientCode")

    msg_id = uuid.uuid4().hex
    row = RelayMessage(id=msg_id, recipient_code=recipient, body=payload)
    db.add(row)
    db.commit()
    logger.info("[relay] POST recipient=%s… msgId=%s", recipient[:8], msg_id[:8])

    # Store-then-push. This runs on a worker thread; asyncio.Queues are
    # loop-owned and NOT thread-safe, so the fan-out is scheduled onto
    # the loop rather than touched here.
    if _loop is not None:
        message = {**payload, "msgId": msg_id, "receivedAt": _epoch_ms(row.created_at)}
        _loop.call_soon_threadsafe(_push_to_streams, recipient, message)
    return JSONResponse({"msgId": msg_id}, status_code=202)


def maybe_gzip_json(request: Request, payload: dict) -> Response:
    """Negotiated compression for the blob-heavy JSON endpoints. The
    ciphertext itself is incompressible, but its base64 EXPANSION gzips
    away (~-25% on blob bodies). Fires only when the client advertised
    gzip (every shipped client does); otherwise byte-identical to the
    uncompressed response. SSE never routes through here."""
    body = json.dumps(payload, separators=(",", ":")).encode()
    accepts = "gzip" in request.headers.get("accept-encoding", "").lower()
    if accepts and len(body) > 500:
        return Response(
            gzip.compress(body, 6),
            media_type="application/json",
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
        )
    return Response(body, media_type="application/json", headers={"Vary": "Accept-Encoding"})


@app.get("/relay/messages", dependencies=[Depends(require_relay_token)])
def get_messages(
    request: Request,
    recipient: str = Query(..., min_length=1),
    db: Session = Depends(get_db, scope="function"),
) -> Response:
    # Lazy expiry via cutoff filter; the sweeper owns actual deletion.
    cutoff = datetime.utcnow() - TTL
    rows = (
        db.query(RelayMessage)
        .filter(
            RelayMessage.recipient_code == recipient,
            RelayMessage.created_at >= cutoff,
        )
        .order_by(RelayMessage.created_at.asc())
        .limit(MAX_PER_POLL)
        .all()
    )
    messages = [
        {**row.body, "msgId": row.id, "receivedAt": _epoch_ms(row.created_at)}
        for row in rows
    ]
    return maybe_gzip_json(request, {"messages": messages})


@app.get("/relay/stream", dependencies=[Depends(require_relay_token)])
async def stream_messages(
    request: Request,
    recipient: str = Query(..., min_length=1),
) -> StreamingResponse:
    """SSE push channel: `event: hello` on connect, one `data:` frame per
    newly POSTed bundle, heartbeat comments while idle."""
    queue: "asyncio.Queue[dict]" = asyncio.Queue(maxsize=STREAM_QUEUE_MAX)
    _streams.setdefault(recipient, set()).add(queue)

    async def gen() -> AsyncIterator[str]:
        try:
            yield "event: hello\ndata: {}\n\n"
            while True:
                if await request.is_disconnected():
                    return
                try:
                    message = await asyncio.wait_for(
                        queue.get(), timeout=HEARTBEAT_SECONDS
                    )
                    yield f"data: {json.dumps(message, separators=(',', ':'))}\n\n"
                except asyncio.TimeoutError:
                    yield ": hb\n\n"
        finally:
            peers = _streams.get(recipient)
            if peers is not None:
                peers.discard(queue)
                if not peers:
                    _streams.pop(recipient, None)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.delete(
    "/relay/messages/{msg_id}",
    status_code=204,
    dependencies=[Depends(require_relay_token)],
)
def delete_message(msg_id: str, db: Session = Depends(get_db, scope="function")) -> Response:
    db.query(RelayMessage).filter(RelayMessage.id == msg_id).delete(
        synchronize_session=False
    )
    db.commit()
    return Response(status_code=204)


# ── Rooms (collaboration sessions) ───────────────────────────────────


def _room_or_error(db: Session, room_id: str, *, for_update: bool = False, for_share: bool = False) -> RelayRoom:
    """Load the room. `for_update` takes the row lock that serializes writers
    (compaction vs. compaction, compaction vs. the bytes_used updates);
    `for_share` lets readers see snapshot + tail from one consistent point
    rather than straddling a compaction commit. (SQLite ignores both; there
    every transaction already holds the database write lock from its first
    statement — BEGIN IMMEDIATE on the one pooled connection — which is a
    stronger guarantee than either row lock.)"""
    q = db.query(RelayRoom).filter(RelayRoom.id == room_id)
    if for_update:
        q = q.with_for_update()
    elif for_share:
        q = q.with_for_update(read=True)
    room = q.one_or_none()
    if room is None:
        raise HTTPException(404, "no such room")
    if room.tombstoned:
        raise HTTPException(410, "session ended")
    return room


def _room_last_seq(db: Session, room_id: str) -> int:
    from sqlalchemy import func

    max_id = (
        db.query(func.max(RelayRoomUpdate.id))
        .filter(RelayRoomUpdate.room_id == room_id)
        .scalar()
    )
    if max_id is not None:
        return int(max_id)
    snap = db.get(RelayRoomSnapshot, room_id)
    return int(snap.covers_through_seq) if snap is not None else 0


@app.post("/relay/rooms", status_code=201, dependencies=[Depends(require_relay_token)])
def create_room(db: Session = Depends(get_db, scope="function")) -> JSONResponse:
    room_id = uuid.uuid4().hex
    db.add(RelayRoom(id=room_id))
    db.commit()
    logger.info("[relay] room created %s…", room_id[:8])
    return JSONResponse({"roomId": room_id}, status_code=201)


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() + "Z" if value is not None else None


def _document_info(db: Session, doc: RelayDocument) -> dict:
    room = db.get(RelayRoom, doc.room_id)
    return {
        "docId": doc.id,
        "roomId": doc.room_id,
        "createdAt": _iso(doc.created_at),
        "archived": bool(doc.archived),
        "ended": bool(room is None or room.tombstoned),
        "bytesUsed": int(room.bytes_used) if room is not None else 0,
        "lastActivity": _iso(room.last_activity) if room is not None else None,
    }


# A claim only ever bridges the moment two machines open the same file at
# once. It lapses after this long whatever state its room is in, and the
# winner deletes it as soon as its pointer is in the file — so a copy of the
# file in someone else's hands cannot be used later to pull an opener into a
# room they created.
CLAIM_TTL_SECONDS = 120
_CLAIM_RE = re.compile(r"^[0-9a-f]{64}$")
# Claim-bearing creates are rate-limited per CLIENT ADDRESS and globally (a
# claim is one per file open; anything faster is a script squatting claims).
# The address is the TCP peer, or — only when that peer is listed in
# TRUSTED_PROXIES (comma-separated IPs of your own reverse proxies) — the
# first untrusted hop of X-Forwarded-For, read right to left. The bearer
# token is shared by every user and the routing header is client-set, so
# neither can key a limit. A client refused here (429) creates its room
# without a claim, so the open never fails.
CLAIM_RATE_PER_MINUTE = int(os.getenv("CLAIM_RATE_PER_MINUTE", "20"))
CLAIM_GLOBAL_RATE_PER_MINUTE = int(os.getenv("CLAIM_GLOBAL_RATE_PER_MINUTE", "600"))
CLAIM_RATE_MAX_KEYS = 10_000
TRUSTED_PROXIES = frozenset(
    p.strip() for p in os.getenv("TRUSTED_PROXIES", "").split(",") if p.strip()
)
_claim_rate: "OrderedDict[str, list]" = OrderedDict()
_claim_global: list = []
_claim_rate_lock = threading.Lock()


def _claim_addr_group(addr: str) -> str:
    """IPv6 clients are grouped by /64 (one subscriber's prefix: rotating
    through its addresses must not multiply the budget); IPv4 stays exact."""
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return addr
    if ip.version == 6:
        if ip.ipv4_mapped is not None:
            return str(ip.ipv4_mapped)
        return str(ipaddress.ip_network(f"{ip}/64", strict=False))
    return str(ip)


def _claim_client_key(request: Request) -> str:
    peer = request.client.host if request.client else "?"
    if peer in TRUSTED_PROXIES:
        hops = [h.strip() for h in request.headers.get("x-forwarded-for", "").split(",") if h.strip()]
        for hop in reversed(hops):
            if hop not in TRUSTED_PROXIES:
                return _claim_addr_group(hop)
    return _claim_addr_group(peer)


def _claim_decision(existing: bool, key: str) -> str:
    """What a claim-bearing create gets. Looking up a LIVE claim is always
    answered — a flood of new claims must never stop a partner finding the
    winner's room — and only creating a NEW claim spends the per-client and
    global budgets: 'existing' | 'create' | 'limited' (429; the client then
    creates its room without a claim)."""
    if existing:
        return "existing"
    return "create" if _claim_rate_ok(key) else "limited"


def _claim_rate_ok(key: str) -> bool:
    now = time.monotonic()
    with _claim_rate_lock:
        global _claim_global
        _claim_global = [t for t in _claim_global if now - t < 60.0]
        if len(_claim_global) >= CLAIM_GLOBAL_RATE_PER_MINUTE:
            return False
        stamps = [t for t in _claim_rate.pop(key, []) if now - t < 60.0]
        if len(stamps) >= CLAIM_RATE_PER_MINUTE:
            _claim_rate[key] = stamps  # re-inserted as newest
            return False
        stamps.append(now)
        _claim_rate[key] = stamps
        _claim_global.append(now)
        # Hard cap on tracked addresses: evict the least recently seen.
        while len(_claim_rate) > CLAIM_RATE_MAX_KEYS:
            _claim_rate.popitem(last=False)
        return True



def _claim_age_seconds(row: RelayDocumentClaim) -> float:
    return (datetime.utcnow() - row.created_at).total_seconds()


def _live_claim(db: Session, claim: str) -> Optional[RelayDocumentClaim]:
    """The claim row if it is still inside its TTL and points at a usable
    document room."""
    row = db.get(RelayDocumentClaim, claim)
    if row is None:
        return None
    if _claim_age_seconds(row) > CLAIM_TTL_SECONDS:
        return None
    doc = db.get(RelayDocument, row.doc_id)
    room = db.get(RelayRoom, doc.room_id) if doc is not None else None
    if doc is None or doc.archived or room is None or room.tombstoned:
        return None
    return row


def _claimed_response(db: Session, row: RelayDocumentClaim) -> JSONResponse:
    doc = db.get(RelayDocument, row.doc_id)
    return JSONResponse(
        {
            "docId": doc.id,
            "roomId": doc.room_id,
            "claimed": True,
            "wrappedKey": row.wrapped_key,
            "claimAgeMs": int(_claim_age_seconds(row) * 1000),
        },
        status_code=200,
    )


@app.post("/relay/docs", status_code=201, dependencies=[Depends(require_relay_token)])
def create_document_room(
    request: Request, raw: bytes = Depends(_raw_body), db: Session = Depends(get_db, scope="function")
) -> JSONResponse:
    """Create a PERSISTENT document room.

    Same update/snapshot/stream contract as a temporary room; the difference is
    lifetime — the sweeper skips it until it is archived or tombstoned, so a
    shared `.cmir` reopened days later still finds its history.

    Optional JSON body `{claim, wrappedKey}` (see RelayDocumentClaim): when a
    live claim (younger than CLAIM_TTL_SECONDS) with that id exists, nothing
    is created — the answer is 200 with the existing room, its wrapped key and
    the claim's age (`claimed: true`). Claim-bearing creates are rate-limited
    per client address.
    """
    claim: Optional[str] = None
    wrapped: Optional[str] = None
    if raw:
        try:
            body = json.loads(raw)
        except ValueError:
            raise HTTPException(400, "invalid JSON body")
        if isinstance(body, dict):
            c, w = body.get("claim"), body.get("wrappedKey")
            if isinstance(c, str) and _CLAIM_RE.match(c) and isinstance(w, str) and 0 < len(w) <= 1024:
                claim, wrapped = c, w
    if claim is not None:
        row = _live_claim(db, claim)
        decision = _claim_decision(row is not None, _claim_client_key(request))
        if decision == "existing":
            return _claimed_response(db, row)
        if decision == "limited":
            raise HTTPException(429, "too many document claims")
        stale = db.get(RelayDocumentClaim, claim)
        if stale is not None:
            db.delete(stale)
            db.flush()
    doc_id = uuid.uuid4().hex
    db.add(RelayRoom(id=doc_id))
    db.add(RelayDocument(id=doc_id, room_id=doc_id))
    if claim is not None:
        db.add(RelayDocumentClaim(claim=claim, doc_id=doc_id, wrapped_key=wrapped))
    try:
        db.commit()
    except IntegrityError:
        # A concurrent opener's claim landed first: theirs wins.
        db.rollback()
        row = _live_claim(db, claim) if claim is not None else None
        if row is None:
            raise HTTPException(503, "claim race, retry")
        return _claimed_response(db, row)
    logger.info("[relay] document room created %s…", doc_id[:8])
    return JSONResponse({"docId": doc_id, "roomId": doc_id}, status_code=201)


@app.delete(
    "/relay/doc-claims/{claim}",
    status_code=204,
    dependencies=[Depends(require_relay_token)],
)
def release_document_claim(claim: str, db: Session = Depends(get_db, scope="function")) -> Response:
    """The winner's pointer is in the file now: the claim has done its job.
    Only a holder of the file can name the claim id. Idempotent."""
    if not _CLAIM_RE.match(claim):
        raise HTTPException(400, "malformed claim")
    row = db.get(RelayDocumentClaim, claim)
    if row is not None:
        db.delete(row)
        db.commit()
    return Response(status_code=204)


def _sweep_expired_claims(db: Session) -> int:
    """Drop claims past their TTL (called from the room sweeper)."""
    cutoff = datetime.utcnow() - timedelta(seconds=CLAIM_TTL_SECONDS)
    n = (
        db.query(RelayDocumentClaim)
        .filter(RelayDocumentClaim.created_at < cutoff)
        .delete(synchronize_session=False)
    )
    db.commit()
    return int(n or 0)


@app.get("/relay/docs", dependencies=[Depends(require_relay_token)])
def list_document_rooms(
    include_archived: bool = Query(False, alias="includeArchived"),
    limit: int = Query(100, ge=1, le=500),
    db: Session = Depends(get_db, scope="function"),
) -> dict:
    q = db.query(RelayDocument)
    if not include_archived:
        q = q.filter(RelayDocument.archived == False)  # noqa: E712
    docs = q.order_by(RelayDocument.created_at.desc()).limit(limit).all()
    return {"docs": [_document_info(db, doc) for doc in docs]}


@app.get("/relay/docs/{doc_id}", dependencies=[Depends(require_relay_token)])
def get_document_room(doc_id: str, db: Session = Depends(get_db, scope="function")) -> dict:
    doc = db.get(RelayDocument, doc_id)
    if doc is None:
        raise HTTPException(404, "no such document")
    return _document_info(db, doc)


@app.delete(
    "/relay/docs/{doc_id}",
    status_code=204,
    dependencies=[Depends(require_relay_token)],
)
def delete_document_room(doc_id: str, db: Session = Depends(get_db, scope="function")) -> Response:
    """End a shared document for everyone: tombstone the room and archive it."""
    doc = db.get(RelayDocument, doc_id)
    if doc is None:
        raise HTTPException(404, "no such document")
    room = db.get(RelayRoom, doc.room_id)
    doc.archived = True
    pushed = False
    if room is not None and not room.tombstoned:
        room.tombstoned = True
        room.bytes_used = 0
        room.last_activity = datetime.utcnow()
        db.query(RelayRoomUpdate).filter(RelayRoomUpdate.room_id == room.id).delete(
            synchronize_session=False
        )
        db.query(RelayRoomSnapshot).filter(RelayRoomSnapshot.room_id == room.id).delete(
            synchronize_session=False
        )
        pushed = True
    db.commit()
    if pushed and _loop is not None:
        _loop.call_soon_threadsafe(_end_room, doc.room_id)
    return Response(status_code=204)


@app.post(
    "/relay/rooms/{room_id}/updates",
    status_code=202,
    dependencies=[Depends(require_relay_token)],
)
def post_room_update(
    room_id: str,
    raw: bytes = Depends(_raw_body),
    db: Session = Depends(get_db, scope="function"),
) -> JSONResponse:
    if not raw:
        raise HTTPException(400, "empty update")
    if len(raw) > MAX_UPDATE_BYTES:
        raise HTTPException(413, "update too large")
    room = _room_or_error(db, room_id)
    if room.bytes_used + len(raw) > ROOM_CAP_BYTES:
        raise HTTPException(413, "room storage cap reached")
    b64 = base64.b64encode(raw).decode("ascii")
    row = RelayRoomUpdate(room_id=room_id, blob=b64)
    db.add(row)
    room.bytes_used = room.bytes_used + len(raw)
    room.last_activity = datetime.utcnow()
    db.commit()
    seq = int(row.id)
    if _loop is not None:
        _loop.call_soon_threadsafe(_push_to_room, room_id, {"t": "u", "seq": seq, "blob": b64})
    return JSONResponse({"seq": seq}, status_code=202)


@app.get("/relay/rooms/{room_id}/updates", dependencies=[Depends(require_relay_token)])
def get_room_updates(
    request: Request,
    room_id: str,
    after: int = Query(0, ge=0),
    have_snap: Optional[int] = Query(None, alias="haveSnap", ge=0),
    db: Session = Depends(get_db, scope="function"),
) -> Response:
    # Share lock on the room row: a compaction committing between the
    # snapshot read and the tail read would hand the client an old snapshot
    # plus a tail that starts after the NEW covers — a gap it can't fill.
    _room_or_error(db, room_id, for_share=True)
    out: dict = {}
    snap = db.get(RelayRoomSnapshot, room_id)
    floor = after
    if snap is not None and after < snap.covers_through_seq:
        if have_snap is not None and have_snap == int(snap.covers_through_seq):
            # Conditional snapshot: client already holds this exact one.
            out["snapshotUnchanged"] = True
            out["snapshotCovers"] = int(snap.covers_through_seq)
        else:
            out["snapshot"] = {
                "blob": snap.blob,
                "coversThroughSeq": int(snap.covers_through_seq),
            }
        floor = int(snap.covers_through_seq)
    rows = (
        db.query(RelayRoomUpdate)
        .filter(RelayRoomUpdate.room_id == room_id, RelayRoomUpdate.id > floor)
        .order_by(RelayRoomUpdate.id.asc())
        .limit(MAX_UPDATES_PER_PAGE)
        .all()
    )
    # Compaction-epoch tag on every page (see the official relay: the
    # client's incremental audit keys off this).
    out["snapCovers"] = int(snap.covers_through_seq) if snap is not None else 0
    out["updates"] = [{"seq": int(r.id), "blob": r.blob} for r in rows]
    out["more"] = len(rows) == MAX_UPDATES_PER_PAGE
    out["lastSeq"] = int(rows[-1].id) if rows else floor
    return maybe_gzip_json(request, out)


@app.post(
    "/relay/rooms/{room_id}/snapshot",
    status_code=204,
    dependencies=[Depends(require_relay_token)],
)
def post_room_snapshot(
    room_id: str,
    raw: bytes = Depends(_raw_body),
    db: Session = Depends(get_db, scope="function"),
) -> Response:
    try:
        payload = json.loads(raw)
        blob = payload["blob"]
        covers = int(payload["coversThroughSeq"])
        if not isinstance(blob, str) or not blob or covers < 0:
            raise ValueError
    except Exception:
        raise HTTPException(400, "expected {blob, coversThroughSeq}")
    if len(blob) > MAX_UPDATE_BYTES * 8:
        raise HTTPException(413, "snapshot too large")
    # Row lock: two overlapping compactions (a slow uplink can let the host
    # start the next before the last lands) otherwise race read-then-write,
    # and the OLDER one could roll covers_through_seq back after the newer
    # already deleted its updates — a permanent hole in the log.
    room = _room_or_error(db, room_id, for_update=True)
    existing_covers = (
        db.query(RelayRoomSnapshot.covers_through_seq)
        .filter(RelayRoomSnapshot.room_id == room_id)
        .scalar()
    )
    if existing_covers is not None and covers <= existing_covers:
        # Stale or duplicate compaction (another client got there first).
        return Response(status_code=204)
    if existing_covers is None:
        db.add(RelayRoomSnapshot(room_id=room_id, blob=blob, covers_through_seq=covers))
    else:
        db.query(RelayRoomSnapshot).filter(
            RelayRoomSnapshot.room_id == room_id,
            RelayRoomSnapshot.covers_through_seq < covers,
        ).update(
            {"blob": blob, "covers_through_seq": covers, "created_at": datetime.utcnow()},
            synchronize_session=False,
        )
    db.query(RelayRoomUpdate).filter(
        RelayRoomUpdate.room_id == room_id, RelayRoomUpdate.id <= covers
    ).delete(synchronize_session=False)
    # Recompute stored size from what actually remains (base64 length is a
    # fine proxy for the cap's purpose).
    from sqlalchemy import func

    remaining = (
        db.query(func.coalesce(func.sum(func.length(RelayRoomUpdate.blob)), 0))
        .filter(RelayRoomUpdate.room_id == room_id)
        .scalar()
    )
    room.bytes_used = int(remaining) + len(blob)
    room.last_activity = datetime.utcnow()
    db.commit()
    return Response(status_code=204)


# room id -> recent presence frames [(monotonic_ts, base64_blob), ...], newest
# last. Presence is ephemeral by design (never persisted, never in the DB), but
# a stream-less peer has no other way to learn who is in the room, so keep a
# short in-memory tail that `GET /rooms/{id}/presence` can serve. Bounded by
# both age and count so a busy room cannot grow this without limit.
PRESENCE_TTL_SECONDS = 20
PRESENCE_MAX_PER_ROOM = 40
# Rooms with a live tail at once. Every tail expires PRESENCE_TTL_SECONDS
# after its last frame (see _prune_presence), so this only bounds a burst of
# posts to distinct room ids (the token is shared, and nothing checks that
# the room exists on this hot path).
PRESENCE_MAX_ROOMS = 10_000
_room_presence: dict[str, list[tuple[float, str]]] = {}
_presence_last_prune = 0.0


def _prune_presence(now: float) -> None:
    """Runs ON the loop, like every _room_presence change: drop tails whose
    newest frame has expired. Without it a room nobody polled kept its last
    frames for the life of the process."""
    for rid, tail in list(_room_presence.items()):
        if not tail or now - tail[-1][0] >= PRESENCE_TTL_SECONDS:
            _room_presence.pop(rid, None)


def _remember_presence(room_id: str, b64: str) -> None:
    global _presence_last_prune
    now = time.monotonic()
    if now - _presence_last_prune >= PRESENCE_TTL_SECONDS:
        _presence_last_prune = now
        _prune_presence(now)
    if room_id not in _room_presence and len(_room_presence) >= PRESENCE_MAX_ROOMS:
        _prune_presence(now)
        if len(_room_presence) >= PRESENCE_MAX_ROOMS:
            return  # the live fan-out still happens; only the poll tail is skipped
    tail = [e for e in _room_presence.get(room_id, []) if now - e[0] < PRESENCE_TTL_SECONDS]
    tail.append((now, b64))
    _room_presence[room_id] = tail[-PRESENCE_MAX_PER_ROOM:]


def _recent_presence(room_id: str) -> list[str]:
    now = time.monotonic()
    tail = [e for e in _room_presence.get(room_id, []) if now - e[0] < PRESENCE_TTL_SECONDS]
    if tail:
        _room_presence[room_id] = tail
    else:
        _room_presence.pop(room_id, None)
    return [b64 for _ts, b64 in tail]


@app.post(
    "/relay/rooms/{room_id}/presence",
    status_code=202,
    dependencies=[Depends(require_relay_token)],
)
async def post_room_presence(
    room_id: str,
    request: Request,
    sender: Optional[str] = Query(None, alias="from", max_length=64),
) -> JSONResponse:
    """Ephemeral fan-out — never in the DB (this is the hot path at
    cursor-move rates). Also kept in the short in-memory tail that
    stream-less peers poll; an unknown room has no open streams and its
    tail expires unread."""
    raw = await request.body()
    if not raw:
        raise HTTPException(400, "empty presence")
    if len(raw) > 64 * 1024:
        raise HTTPException(413, "presence too large")
    b64 = base64.b64encode(raw).decode("ascii")
    _remember_presence(room_id, b64)
    _push_to_room(room_id, {"t": "p", "blob": b64}, skip_sid=sender)
    return JSONResponse({}, status_code=202)


@app.get(
    "/relay/rooms/{room_id}/presence",
    dependencies=[Depends(require_relay_token)],
)
async def get_room_presence(room_id: str) -> JSONResponse:
    """Recent presence blobs for peers that cannot hold a stream.

    Presence is push-only over the stream, so a client whose stream was
    refused (room at the slot cap) or silently half-open receives document
    updates by polling but NEVER learns who else is in the room: no
    collaborator avatars, and each side can see the other as absent while
    edits still flow. The blobs stay opaque ciphertext; the relay only
    timestamps them."""
    return JSONResponse({"presence": _recent_presence(room_id)})


def _stream_room_open(room_id: str) -> int:
    """404 / 410, else touch the room's activity and return its cursor.
    Runs on a worker thread."""
    db = SessionLocal()
    try:
        room = _room_or_error(db, room_id, for_update=True)
        last_seq = _room_last_seq(db, room_id)
        room.last_activity = datetime.utcnow()
        db.commit()
        return last_seq
    finally:
        db.close()


@app.get("/relay/rooms/{room_id}/stream", dependencies=[Depends(require_relay_token)])
async def stream_room(
    request: Request,
    room_id: str,
    sid: Optional[str] = Query(None, max_length=64),
    cid: Optional[str] = Query(None, max_length=64),
) -> StreamingResponse:
    """SSE: `event: hello` with the current cursor, then update/presence
    frames. The participant cap is enforced here — holding a stream IS
    being in the room."""
    # Database work runs on a worker thread: waiting for a pooled connection
    # on the event loop would stall every open stream (and with SQLite's
    # single connection that wait is a real possibility under load). It all
    # happens BEFORE the slot logic below, which must not await anything.
    last_seq = await run_in_threadpool(_stream_room_open, room_id)

    # Per-client slot reclaim: if this client already holds a stream in the
    # room, evict that one FIRST — a reconnect must reclaim its own slot, not
    # stack a second onto it. From here to registration there are no awaits,
    # so concurrent connects cannot both pass the cap or both claim one slot.
    owner = cid or sid
    owners = _room_stream_owners.get(room_id)
    prev = owners.pop(owner, None) if owner and owners is not None else None
    if owners is not None and not owners:
        _room_stream_owners.pop(room_id, None)
    if prev is not None:
        _room_streams.get(room_id, {}).pop(prev, None)
        try:
            prev.put_nowait({"t": "__evict__"})  # wake its gen so it returns
        except asyncio.QueueFull:
            pass  # its disconnect check / lifetime cap still ends it

    open_count = len(_room_streams.get(room_id, {}))
    if open_count >= MAX_STREAMS_PER_ROOM:
        raise HTTPException(409, "room is full")

    queue: "asyncio.Queue[dict]" = asyncio.Queue(maxsize=STREAM_QUEUE_MAX)
    _room_streams.setdefault(room_id, {})[queue] = sid
    if owner:
        _room_stream_owners.setdefault(room_id, {})[owner] = queue
    if room_id in _recently_ended:
        # Ended while we were reading the database: deliver the "end" frame
        # this stream missed (gen() then closes after the hello).
        queue.put_nowait({"t": "end"})

    async def gen() -> AsyncIterator[str]:
        deadline = (
            time.monotonic() + MAX_STREAM_LIFETIME_SECONDS
            if MAX_STREAM_LIFETIME_SECONDS > 0
            else None
        )
        try:
            yield f'event: hello\ndata: {{"lastSeq":{last_seq}}}\n\n'
            while True:
                if await request.is_disconnected():
                    return
                # Reap-of-last-resort: a vanished client's orphan stops
                # occupying a slot even when the proxy hid its disconnect.
                # A live client just reconnects (and catches up).
                if deadline is not None and time.monotonic() >= deadline:
                    return
                try:
                    frame = await asyncio.wait_for(queue.get(), timeout=HEARTBEAT_SECONDS)
                    if frame.get("t") == "__evict__":
                        return  # a newer stream from the same client replaced us
                    yield f"data: {json.dumps(frame, separators=(',', ':'))}\n\n"
                    if frame.get("t") == "end":
                        return
                except asyncio.TimeoutError:
                    yield ": hb\n\n"
        finally:
            peers = _room_streams.get(room_id)
            if peers is not None:
                peers.pop(queue, None)
                if not peers:
                    _room_streams.pop(room_id, None)
            # Clear the owner slot only if it is still OURS — a reconnect
            # that replaced us already re-pointed it at the newer queue.
            owners = _room_stream_owners.get(room_id)
            if owner and owners is not None and owners.get(owner) is queue:
                owners.pop(owner, None)
                if not owners:
                    _room_stream_owners.pop(room_id, None)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.delete(
    "/relay/rooms/{room_id}",
    status_code=204,
    dependencies=[Depends(require_relay_token)],
)
def delete_room(room_id: str, db: Session = Depends(get_db, scope="function")) -> Response:
    room = db.get(RelayRoom, room_id)
    if room is None:
        raise HTTPException(404, "no such room")
    if not room.tombstoned:
        room.tombstoned = True
        room.bytes_used = 0
        room.last_activity = datetime.utcnow()
        db.query(RelayRoomUpdate).filter(RelayRoomUpdate.room_id == room_id).delete(
            synchronize_session=False
        )
        db.query(RelayRoomSnapshot).filter(RelayRoomSnapshot.room_id == room_id).delete(
            synchronize_session=False
        )
        db.commit()
        if _loop is not None:
            _loop.call_soon_threadsafe(_end_room, room_id)
    return Response(status_code=204)
