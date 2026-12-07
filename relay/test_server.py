"""End-to-end tests for relay/server.py against a real database.

SQLite always runs. Postgres runs only when RELAY_TEST_PG_URL points at a
THROWAWAY database (its relay tables are dropped and recreated):

    cd relay
    python -m venv .venv && .venv/Scripts/pip install -r requirements.txt httpx pytest
    .venv/Scripts/python -m pytest -q test_server.py
    RELAY_TEST_PG_URL=postgresql://relay:relay@localhost:5432/relay_test .venv/Scripts/python -m pytest -q

The functional tests drive the app in-process (FastAPI TestClient). The
concurrency test starts a real uvicorn on a free port, because SSE streams
and the threadpool only behave like production in a real server.
"""

import base64
import gzip
import importlib.util
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import httpx
from fastapi.testclient import TestClient

HERE = pathlib.Path(__file__).resolve().parent
TOKEN = "test-token-" + uuid.uuid4().hex
AUTH = {"Authorization": f"Bearer {TOKEN}"}
PG_URL = os.getenv("RELAY_TEST_PG_URL", "").strip()
# The server reads RELAY_TOKEN on every request, so it stays set for the run.
os.environ["RELAY_TOKEN"] = TOKEN


def load_server(database_url: str | None, db_path: str | None = None):
    """Import a fresh copy of server.py with the given environment (the
    module reads its configuration at import time)."""
    env = {"DATABASE_URL": database_url, "RELAY_DB_PATH": db_path}
    old = {k: os.environ.get(k) for k in env}
    for k, v in env.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    try:
        name = f"relay_server_{uuid.uuid4().hex}"
        spec = importlib.util.spec_from_file_location(name, HERE / "server.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class RelayBehaviour:
    """Backend-independent tests. Subclasses set up self.srv / self.client."""

    srv = None
    client: TestClient

    # ── mailbox ──────────────────────────────────────────────────────

    def test_message_roundtrip_keeps_the_json_body(self):
        body = {"recipientCode": "rc-" + uuid.uuid4().hex, "payload": {"n": [1, 2, {"x": "é"}]}, "v": 3}
        r = self.client.post("/relay/messages", content=json.dumps(body), headers=AUTH)
        self.assertEqual(r.status_code, 202, r.text)
        msg_id = r.json()["msgId"]
        got = self.client.get("/relay/messages", params={"recipient": body["recipientCode"]}, headers=AUTH).json()
        self.assertEqual(len(got["messages"]), 1)
        m = got["messages"][0]
        self.assertEqual(m["msgId"], msg_id)
        self.assertEqual(m["payload"], body["payload"])
        self.assertIsInstance(m["receivedAt"], int)
        r = self.client.delete(f"/relay/messages/{msg_id}", headers=AUTH)
        self.assertEqual(r.status_code, 204)
        got = self.client.get("/relay/messages", params={"recipient": body["recipientCode"]}, headers=AUTH).json()
        self.assertEqual(got["messages"], [])

    def test_gzip_message_and_auth(self):
        rc = "rc-" + uuid.uuid4().hex
        raw = gzip.compress(json.dumps({"recipientCode": rc, "x": "y" * 2000}).encode())
        r = self.client.post("/relay/messages", content=raw, headers={**AUTH, "Content-Encoding": "gzip"})
        self.assertEqual(r.status_code, 202, r.text)
        r = self.client.get("/relay/messages", params={"recipient": rc}, headers={"Authorization": "Bearer nope"})
        self.assertEqual(r.status_code, 401)
        self.assertEqual(self.client.get("/relay/health").json(), {"ok": True})

    def test_messages_come_back_oldest_first(self):
        rc = "rc-" + uuid.uuid4().hex
        ids = []
        for i in range(5):
            r = self.client.post("/relay/messages", content=json.dumps({"recipientCode": rc, "i": i}), headers=AUTH)
            ids.append(r.json()["msgId"])
        got = self.client.get("/relay/messages", params={"recipient": rc}, headers=AUTH).json()["messages"]
        self.assertEqual([m["i"] for m in got], list(range(5)))

    # ── rooms ────────────────────────────────────────────────────────

    def _room(self) -> str:
        r = self.client.post("/relay/rooms", headers=AUTH)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["roomId"]

    def _update(self, room: str, data: bytes) -> int:
        r = self.client.post(f"/relay/rooms/{room}/updates", content=data, headers=AUTH)
        self.assertEqual(r.status_code, 202, r.text)
        return r.json()["seq"]

    def test_room_updates_snapshot_and_compaction(self):
        room = self._room()
        seqs = [self._update(room, f"u{i}".encode()) for i in range(5)]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(len(set(seqs)), 5)

        page = self.client.get(f"/relay/rooms/{room}/updates", params={"after": seqs[1]}, headers=AUTH).json()
        self.assertEqual([u["seq"] for u in page["updates"]], seqs[2:])
        self.assertEqual(base64.b64decode(page["updates"][0]["blob"]), b"u2")
        self.assertEqual(page["lastSeq"], seqs[-1])
        self.assertFalse(page["more"])

        r = self.client.post(
            f"/relay/rooms/{room}/snapshot",
            content=json.dumps({"blob": "SNAP", "coversThroughSeq": seqs[2]}),
            headers=AUTH,
        )
        self.assertEqual(r.status_code, 204, r.text)
        page = self.client.get(f"/relay/rooms/{room}/updates", params={"after": 0}, headers=AUTH).json()
        self.assertEqual(page["snapshot"], {"blob": "SNAP", "coversThroughSeq": seqs[2]})
        self.assertEqual([u["seq"] for u in page["updates"]], seqs[3:])
        self.assertEqual(page["snapCovers"], seqs[2])

        # A stale (older) compaction is ignored; it must not roll covers back.
        r = self.client.post(
            f"/relay/rooms/{room}/snapshot",
            content=json.dumps({"blob": "OLD", "coversThroughSeq": seqs[1]}),
            headers=AUTH,
        )
        self.assertEqual(r.status_code, 204)
        page = self.client.get(
            f"/relay/rooms/{room}/updates", params={"after": 0, "haveSnap": seqs[2]}, headers=AUTH
        ).json()
        self.assertTrue(page["snapshotUnchanged"])
        self.assertNotIn("snapshot", page)

        # bytes_used is recomputed from what remains.
        with self.srv.SessionLocal() as db:
            used = db.get(self.srv.RelayRoom, room).bytes_used
        self.assertEqual(used, len("SNAP") + 2 * len(base64.b64encode(b"u3")))

    def test_seq_is_never_reused_after_compaction_deletes_the_newest(self):
        room = self._room()
        seqs = [self._update(room, b"x") for _ in range(3)]
        r = self.client.post(
            f"/relay/rooms/{room}/snapshot",
            content=json.dumps({"blob": "S", "coversThroughSeq": seqs[-1]}),
            headers=AUTH,
        )
        self.assertEqual(r.status_code, 204)
        nxt = self._update(room, b"y")
        self.assertGreater(nxt, seqs[-1], "a new update must sort after the snapshot it follows")
        page = self.client.get(f"/relay/rooms/{room}/updates", params={"after": seqs[-1]}, headers=AUTH).json()
        self.assertEqual([u["seq"] for u in page["updates"]], [nxt])

    def test_ended_room_answers_410_and_unknown_404(self):
        room = self._room()
        self._update(room, b"a")
        self.assertEqual(self.client.delete(f"/relay/rooms/{room}", headers=AUTH).status_code, 204)
        self.assertEqual(self.client.post(f"/relay/rooms/{room}/updates", content=b"b", headers=AUTH).status_code, 410)
        self.assertEqual(self.client.get(f"/relay/rooms/{room}/updates", headers=AUTH).status_code, 410)
        self.assertEqual(self.client.get(f"/relay/rooms/{room}/stream", headers=AUTH).status_code, 410)
        self.assertEqual(self.client.get("/relay/rooms/nope/updates", headers=AUTH).status_code, 404)
        self.assertEqual(self.client.get("/relay/rooms/nope/stream", headers=AUTH).status_code, 404)

    def test_room_storage_cap(self):
        room = self._room()
        with self.srv.SessionLocal() as db:
            db.get(self.srv.RelayRoom, room).bytes_used = self.srv.ROOM_CAP_BYTES - 1
            db.commit()
        r = self.client.post(f"/relay/rooms/{room}/updates", content=b"ab", headers=AUTH)
        self.assertEqual(r.status_code, 413)

    # ── documents and claims ─────────────────────────────────────────

    def test_document_claims(self):
        claim = uuid.uuid4().hex * 2
        r1 = self.client.post("/relay/docs", content=json.dumps({"claim": claim, "wrappedKey": "K1"}), headers=AUTH)
        self.assertEqual(r1.status_code, 201, r1.text)
        doc = r1.json()["docId"]
        r2 = self.client.post("/relay/docs", content=json.dumps({"claim": claim, "wrappedKey": "K2"}), headers=AUTH)
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertEqual(r2.json()["roomId"], doc)
        self.assertEqual(r2.json()["wrappedKey"], "K1")
        self.assertTrue(r2.json()["claimed"])

        self.assertEqual(self.client.delete(f"/relay/doc-claims/{claim}", headers=AUTH).status_code, 204)
        r3 = self.client.post("/relay/docs", content=json.dumps({"claim": claim, "wrappedKey": "K3"}), headers=AUTH)
        self.assertEqual(r3.status_code, 201)
        self.assertNotEqual(r3.json()["docId"], doc)

        info = self.client.get(f"/relay/docs/{doc}", headers=AUTH).json()
        self.assertFalse(info["archived"])
        self.assertFalse(info["ended"])
        listed = {d["docId"] for d in self.client.get("/relay/docs", headers=AUTH).json()["docs"]}
        self.assertIn(doc, listed)

        self.assertEqual(self.client.delete(f"/relay/docs/{doc}", headers=AUTH).status_code, 204)
        info = self.client.get(f"/relay/docs/{doc}", headers=AUTH).json()
        self.assertTrue(info["archived"])
        self.assertTrue(info["ended"])

    def test_concurrent_claims_agree_on_one_room(self):
        claim = uuid.uuid4().hex * 2

        def go(i):
            return self.client.post(
                "/relay/docs", content=json.dumps({"claim": claim, "wrappedKey": f"K{i}"}), headers=AUTH
            )

        with ThreadPoolExecutor(8) as ex:
            results = list(ex.map(go, range(8)))
        codes = sorted(r.status_code for r in results)
        self.assertNotIn(500, codes)
        ok = [r for r in results if r.status_code in (200, 201)]
        self.assertEqual(sum(1 for r in ok if r.status_code == 201), 1, codes)
        self.assertEqual(len({r.json()["roomId"] for r in ok}), 1)

    # ── sweeper ──────────────────────────────────────────────────────

    def test_sweeper_expires_messages_rooms_and_claims(self):
        s = self.srv
        rc = "rc-" + uuid.uuid4().hex
        old_msg = self.client.post("/relay/messages", content=json.dumps({"recipientCode": rc, "o": 1}), headers=AUTH).json()["msgId"]
        new_msg = self.client.post("/relay/messages", content=json.dumps({"recipientCode": rc, "o": 2}), headers=AUTH).json()["msgId"]
        idle_room = self._room()
        self._update(idle_room, b"data")
        doc = self.client.post("/relay/docs", headers=AUTH).json()["docId"]
        claim = uuid.uuid4().hex * 2
        self.client.post("/relay/docs", content=json.dumps({"claim": claim, "wrappedKey": "K"}), headers=AUTH)

        long_ago = datetime.utcnow() - timedelta(days=30)
        with s.SessionLocal() as db:
            db.get(s.RelayMessage, old_msg).created_at = long_ago
            db.get(s.RelayRoom, idle_room).last_activity = long_ago
            db.get(s.RelayRoom, doc).last_activity = long_ago
            db.get(s.RelayDocumentClaim, claim).created_at = long_ago
            db.commit()

        with s.SessionLocal() as db:
            self.assertGreaterEqual(s._sweep(db), 1)
            self.assertGreaterEqual(s._sweep_expired_claims(db), 1)
        with s.SessionLocal() as db:
            self.assertIsNone(db.get(s.RelayMessage, old_msg))
            self.assertIsNotNone(db.get(s.RelayMessage, new_msg))
            room = db.get(s.RelayRoom, idle_room)
            self.assertTrue(room.tombstoned)
            self.assertEqual(room.bytes_used, 0)
            self.assertEqual(db.query(s.RelayRoomUpdate).filter_by(room_id=idle_room).count(), 0)
            self.assertFalse(db.get(s.RelayRoom, doc).tombstoned, "a live document room is kept")
            self.assertIsNone(db.get(s.RelayDocumentClaim, claim))

        # A second idle period drops the tombstone itself.
        with s.SessionLocal() as db:
            db.get(s.RelayRoom, idle_room).last_activity = long_ago
            db.commit()
            s._sweep(db)
        with s.SessionLocal() as db:
            self.assertIsNone(db.get(s.RelayRoom, idle_room))


class SQLiteRelayTest(RelayBehaviour, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="relay-sqlite-")
        # DATABASE_URL unset → RELAY_DB_PATH is used (the default mode).
        cls.db_path = os.path.join(cls.tmp, "nested", "relay.db")
        cls.srv = load_server(None, cls.db_path)
        cls._cm = TestClient(cls.srv.app)
        cls.client = cls._cm.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls._cm.__exit__(None, None, None)
        cls.srv.engine.dispose()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_sqlite_is_selected_and_configured(self):
        s = self.srv
        self.assertTrue(s.IS_SQLITE)
        self.assertTrue(os.path.exists(self.db_path), "parent folder created, file created")
        with s.engine.connect() as conn:
            self.assertEqual(conn.exec_driver_sql("PRAGMA journal_mode").scalar(), "wal")
            self.assertEqual(conn.exec_driver_sql("PRAGMA foreign_keys").scalar(), 1)
            self.assertEqual(conn.exec_driver_sql("PRAGMA busy_timeout").scalar(), 30000)
            ddl = conn.exec_driver_sql(
                "SELECT sql FROM sqlite_master WHERE name='relay_room_updates'"
            ).scalar()
        self.assertIn("AUTOINCREMENT", ddl)
        self.assertEqual(s.engine.pool.size(), 1)

    def test_connection_is_back_in_the_pool_before_the_body_is_sent(self):
        """With one pooled connection, a handler must not hold it while a
        (possibly slow) client downloads the response."""
        s = self.srv
        room = self._room()
        self._update(room, b"x" * 1000)
        rc = "rc-" + uuid.uuid4().hex
        self.client.post("/relay/messages", content=json.dumps({"recipientCode": rc}), headers=AUTH)
        seen: list[tuple[str, int]] = []
        inner = s.app

        async def probe(scope, receive, send):
            async def wrapped(msg):
                if msg["type"] == "http.response.body":
                    seen.append((scope["path"], s.engine.pool.checkedout()))
                await send(msg)
            await inner(scope, receive, wrapped)

        # No `with`: re-running the lifespan would re-point the server's loop.
        c = TestClient(probe)
        c.get(f"/relay/rooms/{room}/updates", headers=AUTH)
        c.post(f"/relay/rooms/{room}/updates", content=b"y", headers=AUTH)
        c.get("/relay/messages", params={"recipient": rc}, headers=AUTH)
        c.post("/relay/messages", content=json.dumps({"recipientCode": rc}), headers=AUTH)
        c.get("/relay/docs", headers=AUTH)
        self.assertTrue(seen)
        self.assertEqual([p for p, n in seen if n], [], seen)

    def test_sqlite_url_is_accepted(self):
        path = os.path.join(self.tmp, "explicit", "x.db").replace("\\", "/")
        mod = load_server("sqlite:///" + path)
        try:
            self.assertTrue(mod.IS_SQLITE)
            mod.Base.metadata.create_all(mod.engine)
            self.assertTrue(os.path.exists(path))
        finally:
            mod.engine.dispose()

    def test_transactions_hold_the_write_lock(self):
        """BEGIN IMMEDIATE: a second connection cannot write while a relay
        transaction is open (this is what replaces FOR UPDATE)."""
        import sqlite3

        other = sqlite3.connect(self.db_path, timeout=0.2, isolation_level=None)
        try:
            with self.srv.SessionLocal() as db:
                db.query(self.srv.RelayRoom).first()  # opens the transaction
                with self.assertRaises(sqlite3.OperationalError):
                    other.execute("BEGIN IMMEDIATE")
                db.rollback()
            other.execute("BEGIN IMMEDIATE")
            other.execute("ROLLBACK")
        finally:
            other.close()


@unittest.skipUnless(PG_URL, "set RELAY_TEST_PG_URL to a throwaway Postgres database to run")
class PostgresRelayTest(RelayBehaviour, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = load_server(PG_URL)
        cls.srv.Base.metadata.drop_all(cls.srv.engine)
        cls._cm = TestClient(cls.srv.app)
        cls.client = cls._cm.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls._cm.__exit__(None, None, None)
        cls.srv.engine.dispose()

    def test_postgres_keeps_native_types(self):
        from sqlalchemy import inspect

        self.assertFalse(self.srv.IS_SQLITE)
        cols = {c["name"]: c for c in inspect(self.srv.engine).get_columns("relay_messages")}
        self.assertEqual(type(cols["body"]["type"]).__name__, "JSONB")
        cols = {c["name"]: c for c in inspect(self.srv.engine).get_columns("relay_room_updates")}
        self.assertEqual(type(cols["id"]["type"]).__name__, "BIGINT")


# ── concurrency against a real server ───────────────────────────────


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _SSE(threading.Thread):
    """Reads one SSE stream, collecting `data:` frames."""

    def __init__(self, url: str):
        super().__init__(daemon=True)
        self.url = url
        self.frames: list[dict] = []
        self.hello = threading.Event()
        self.error: Exception | None = None

    def run(self):
        try:
            with httpx.stream("GET", self.url, headers=AUTH, timeout=httpx.Timeout(10, read=None)) as r:
                if r.status_code != 200:
                    raise RuntimeError(f"stream {r.status_code}")
                for line in r.iter_lines():
                    if line.startswith("event: hello"):
                        self.hello.set()
                    elif line.startswith("data: ") and self.hello.is_set():
                        frame = json.loads(line[6:])
                        if frame:
                            self.frames.append(frame)
        except Exception as e:  # server shut down at the end of the test
            self.error = e


class ConcurrencyTest(unittest.TestCase):
    """Many concurrent POSTs + open SSE streams on one SQLite file: nothing
    may fail with 'database is locked', a 5xx, a lost message or a reused
    seq. Runs uvicorn exactly as production does (single worker)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="relay-conc-")
        cls.port = _free_port()
        cls.log_path = os.path.join(cls.tmp, "server.log")
        env = {**os.environ, "RELAY_TOKEN": TOKEN, "RELAY_DB_PATH": os.path.join(cls.tmp, "relay.db")}
        env.pop("DATABASE_URL", None)
        cls.log = open(cls.log_path, "wb")
        cls.proc = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", str(cls.port),
             "--limit-concurrency", "4096", "--timeout-graceful-shutdown", "5"],
            cwd=HERE, env=env, stdout=cls.log, stderr=subprocess.STDOUT,
        )
        cls.base = f"http://127.0.0.1:{cls.port}"
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                if httpx.get(cls.base + "/relay/health", timeout=1).status_code == 200:
                    return
            except httpx.HTTPError:
                time.sleep(0.2)
        cls.tearDownClass()
        raise RuntimeError("relay did not start")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(15)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.log.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_concurrent_posts_and_streams(self):
        base = self.base
        http = httpx.Client(base_url=base, headers=AUTH, timeout=60)
        recipients = [f"rc-{i}-{uuid.uuid4().hex[:6]}" for i in range(8)]
        rooms = [http.post("/relay/rooms").json()["roomId"] for _ in range(3)]

        streams = [_SSE(f"{base}/relay/stream?recipient={rc}") for rc in recipients]
        room_streams = {
            room: [_SSE(f"{base}/relay/rooms/{room}/stream?sid=s{i}") for i in range(4)] for room in rooms
        }
        everyone = streams + [s for ss in room_streams.values() for s in ss]
        for s in everyone:
            s.start()
        for s in everyone:
            self.assertTrue(s.hello.wait(15), f"no hello on {s.url}: {s.error}")

        per_recipient = 25
        per_room = 60
        statuses: list[int] = []
        seqs: dict[str, list[int]] = {room: [] for room in rooms}
        lock = threading.Lock()

        def post_msg(job):
            rc, i = job
            r = http.post("/relay/messages", content=json.dumps({"recipientCode": rc, "i": i, "pad": "z" * 512}))
            with lock:
                statuses.append(r.status_code)

        def post_update(job):
            room, i = job
            r = http.post(f"/relay/rooms/{room}/updates", content=f"{room}:{i}".encode() * 20)
            with lock:
                statuses.append(r.status_code)
                if r.status_code == 202:
                    seqs[room].append(r.json()["seq"])
            # Readers and compactions interleaved with the writes.
            if i % 10 == 9:
                page = http.get(f"/relay/rooms/{room}/updates", params={"after": 0})
                with lock:
                    statuses.append(page.status_code)
                last = page.json().get("lastSeq", 0)
                snap = http.post(
                    f"/relay/rooms/{room}/snapshot",
                    content=json.dumps({"blob": f"snap{last}", "coversThroughSeq": last}),
                )
                with lock:
                    statuses.append(snap.status_code)
            if i % 7 == 0:
                g = http.get("/relay/messages", params={"recipient": recipients[i % len(recipients)]})
                with lock:
                    statuses.append(g.status_code)

        jobs = [(post_msg, (rc, i)) for i in range(per_recipient) for rc in recipients]
        jobs += [(post_update, (room, i)) for i in range(per_room) for room in rooms]
        jobs.sort(key=lambda j: hash(repr(j[1])))  # interleave the two kinds
        t0 = time.time()
        with ThreadPoolExecutor(48) as ex:
            list(ex.map(lambda j: j[0](j[1]), jobs))
        elapsed = time.time() - t0

        bad = sorted({c for c in statuses if c not in (200, 202, 204)})
        self.assertEqual(bad, [], f"unexpected statuses {bad}")
        self.assertEqual(statuses.count(202), len(jobs))

        # Every seq unique, across rooms too (one global sequence).
        all_seqs = [q for room in rooms for q in seqs[room]]
        self.assertEqual(len(all_seqs), len(set(all_seqs)))
        for room in rooms:
            self.assertEqual(len(seqs[room]), per_room)

        # Live push delivered everything (nothing shed, nothing lost).
        deadline = time.time() + 20
        def complete():
            ok = all(len(s.frames) >= per_recipient for s in streams)
            for room in rooms:
                ok = ok and all(
                    {f["seq"] for f in s.frames if f.get("t") == "u"} >= set(seqs[room])
                    for s in room_streams[room]
                )
            return ok
        while time.time() < deadline and not complete():
            time.sleep(0.2)
        for s, rc in zip(streams, recipients):
            self.assertEqual(sorted(f["i"] for f in s.frames), list(range(per_recipient)), rc)
        for room in rooms:
            for s in room_streams[room]:
                got = {f["seq"] for f in s.frames if f.get("t") == "u"}
                self.assertEqual(got, set(seqs[room]))

        # Durable too: catch-up GET returns every message.
        for rc in recipients:
            msgs = http.get("/relay/messages", params={"recipient": rc}).json()["messages"]
            self.assertEqual(len(msgs), per_recipient)
        http.close()

        log = pathlib.Path(self.log_path).read_text(encoding="utf-8", errors="replace")
        self.assertNotIn("database is locked", log)
        self.assertNotIn("Traceback", log)
        print(f"\n[concurrency] {len(jobs)} writes + reads/compactions with {len(everyone)} open streams in {elapsed:.1f}s")


if __name__ == "__main__":
    unittest.main()
