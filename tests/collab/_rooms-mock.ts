/**
 * In-process rooms relay for collab tests: the same wire contract as
 * `relay/server.py`'s rooms endpoints, in-memory, on an ephemeral port.
 * `pause()`/`resume()` simulate the relay being unreachable (every
 * request 503s) so offline-queue behavior is testable. Prefixed `_` so
 * the vitest glob skips it.
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

interface Room {
  updates: Array<{ seq: number; blob: string }>;
  snapshot: { blob: string; coversThroughSeq: number } | null;
  tombstoned: boolean;
  streams: Set<http.ServerResponse>;
  /** Recent presence frames [ts, base64], newest last (see relay/server.py). */
  presence: Array<[number, string]>;
  /** Subset of `streams` held by view-pass (spectator) bearers. */
  viewers: Set<http.ServerResponse>;
}

export interface RoomsMock {
  /** Base URL including the `/relay` prefix. */
  url: string;
  token: string;
  pause(): void;
  resume(): void;
  /** Delay before the stream's hello frame (simulates handshake latency
   *  so restart-thrash bugs are reproducible). 0 disables. */
  setHelloDelay(ms: number): void;
  /** When set, createRoom responses carry this guestPass — simulates
   *  the relay's guest_pass flip for web-collab tests. */
  setGuestPass(value: string | null): void;
  /** When set, the mock mints spectators: createRoom and GET view-pass
   *  carry this viewPass, a bearer equal to it may stream and read but
   *  every write is 403, viewers count against their own cap and are
   *  broadcast as `w` frames, and an editor's 409 carries the pass. */
  setViewPass(value: string | null): void;
  viewerCount(roomId: string): number;
  close(): Promise<void>;
  streamCount(roomId: string): number;
  updateCount(roomId: string): number;
  /** Total stream CONNECT attempts (incl. ones that never helloed). */
  streamAttempts(): number;
  /** Make the relay forget a room entirely (restart / replica lag). */
  forgetRoom(roomId: string): void;
  /** Cap on concurrent streams per room. Drop it to 1 to make the NEXT peer
   *  genuinely stream-less (the relay answers 409), which is the real
   *  condition presence-over-REST exists for. */
  setMaxStreams(n: number): void;
  /** Zombie-instance simulation: store + ack posts but skip stream
   *  fan-out (streams stay open with heartbeats, receiving nothing). */
  mutePush(on: boolean): void;
  /** Captive-portal simulation: EVERY request (any path, any token)
   *  answers 401 with an HTML login page — the not-the-relay 401 shape
   *  the stream's auth-dead detection must ignore. */
  setPortalMode(on: boolean): void;
  /** Broken-paging simulation: every updates GET answers `more: true`
   *  with a NON-advancing lastSeq and no rows (a proxy-mangled body, a
   *  half-deployed relay). A client that trusts `more` alone hot-loops. */
  setStuckPaging(on: boolean): void;
  /** Total updates-GET requests served (paging-loop cost probe). */
  updateFetches(): number;
  /** Fail every update POST with this status + FastAPI-shaped body
   *  (`{detail}`) — the relay's real 413 texts differ ('update too
   *  large' vs 'room storage cap reached') and must reach the caller. */
  setUpdateFailure(f: { status: number; detail: string } | null): void;
  /** Half-open socket simulation: the next `n` update POSTs are read
   *  and then NEVER answered — the sockets stay open until the mock
   *  closes (a real half-open connection never errors out). 0 = off. */
  hangNextUpdates(n: number): void;
  /** Delay the next updates-page GET by `ms` before answering (a slow
   *  link on a big page); one-shot. */
  delayNextUpdatesFetch(ms: number): void;
  /** SSE heartbeat comments (`: hb`) every `ms` on every open stream;
   *  0 disables (the default — the real relay sends them every 25s). */
  setHeartbeat(ms: number): void;
  /** Silent-dead-socket simulation: streams stay open but stop
   *  receiving heartbeats and frames. */
  freezeStreams(on: boolean): void;
  /** Wifi-drop simulation: every new request's socket is destroyed before
   *  an answer (the client sees a network error, not an HTTP status), and
   *  open streams go silent like half-open sockets. */
  setNetworkDown(on: boolean): void;
  /** Relay-restart simulation: every open stream is cut server-side, and
   *  for `downMs` every request answers 503 (the process coming back).
   *  Room data survives, as it does in the relay's database. */
  restart(downMs: number): void;
  /** Credential-refusal simulation: every request answers a relay-shaped
   *  (JSON) 401 — a token mid-renewal, or a really bad credential. */
  setRejectAuth(on: boolean): void;
  /** Ghost-slot simulation: `n` phantom streams hold seats in `roomId` (a
   *  peer's stream from before a sleep the relay hasn't reaped yet) and are
   *  reaped after `ttlMs`. */
  addGhostStreams(roomId: string, n: number, ttlMs: number): void;
  /** Slow-link simulation: every updates GET waits `ms` first. 0 = off. */
  setUpdatesFetchDelay(ms: number): void;
  /** Off = an older relay that ignores first-opener claims (every POST
   *  /docs creates a new room). Default on. */
  setClaimsHonored(on: boolean): void;
  /** Refuse every claim-bearing create with 429 (the relay's rate limit). */
  setClaimRateLimited(on: boolean): void;
  /** Claim lifetime (default 120s, as on the relay). */
  setClaimTtl(ms: number): void;
  /** Claims released by their winners (DELETE /doc-claims). */
  claimReleases(): number;
}

let maxStreamsPerRoom = 10;
const MAX_VIEW_STREAMS_PER_ROOM = 100;
const PAGE = 200;

export function startRoomsMock(): Promise<RoomsMock> {
  const token = 'mock-token';
  const streamSids = new WeakMap<object, string>();
  const rooms = new Map<string, Room>();
  let seqCounter = 0;
  let paused = false;
  let helloDelayMs = 0;
  let guestPassValue: string | null = null;
  let viewPassValue: string | null = null;
  let streamAttempts = 0;
  const END_FRAME = `data: ${JSON.stringify({ t: 'end' })}

`;
  let pushMuted = false;
  const persistentDocs = new Set<string>();
  const claims = new Map<string, { docId: string; wrappedKey: string; at: number }>();
  let claimsHonored = true;
  let claimTtlMs = 120_000;
  let claimRateLimited = false;
  let claimReleases = 0;
  let portalMode = false;
  let stuckPaging = false;
  let updateFetches = 0;
  let updateFailure: { status: number; detail: string } | null = null;
  let hangRemaining = 0;
  let fetchDelayMs = 0;
  const hung = new Set<http.ServerResponse>();
  let heartbeatMs = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let frozen = false;
  let networkDown = false;
  let rejectAuth = false;
  let pausedUntil = 0;
  let slowFetchMs = 0;
  /** Phantom seats per room: expiry timestamps. */
  const ghosts = new Map<string, number[]>();
  const ghostCount = (roomId: string): number => {
    const now = Date.now();
    const live = (ghosts.get(roomId) ?? []).filter((t) => t > now);
    ghosts.set(roomId, live);
    return live.length;
  };
  const restartHeartbeat = (): void => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (frozen || networkDown) return;
        for (const room of rooms.values()) for (const st of room.streams) st.write(': hb\n\n');
      }, heartbeatMs);
    }
  };

  const json = (res: http.ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

  const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  const roomOr = (res: http.ServerResponse, id: string): Room | null => {
    const room = rooms.get(id);
    if (!room) {
      json(res, 404, { error: 'no such room' });
      return null;
    }
    if (room.tombstoned) {
      json(res, 410, { error: 'session ended' });
      return null;
    }
    return room;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname;
    if (networkDown) {
      req.socket.destroy();
      return;
    }
    if (paused || Date.now() < pausedUntil) return json(res, 503, { error: 'paused' });
    // Unauthenticated, like the real relay's health check.
    if (req.method === 'GET' && path === '/relay/health') return json(res, 200, { ok: true });
    if (rejectAuth) return json(res, 401, { detail: 'invalid token' });
    if (portalMode) {
      res.writeHead(401, { 'Content-Type': 'text/html' });
      res.end('<html><body>Please sign in to campus wifi</body></html>');
      return;
    }
    // A view-pass bearer is a SPECTATOR: room-data reads only.
    const isViewer =
      viewPassValue !== null && req.headers.authorization === `Bearer ${viewPassValue}`;
    if (!isViewer && req.headers.authorization !== `Bearer ${token}`) {
      return json(res, 401, { error: 'unauthorized' });
    }
    // A winner releasing its first-opener claim (pointer now in the file).
    const claimMatch = /^\/relay\/doc-claims\/([0-9a-f]{64})$/.exec(path);
    if (claimMatch && req.method === 'DELETE') {
      claims.delete(claimMatch[1]!);
      claimReleases++;
      return json(res, 204);
    }
    // Persistent document rooms: same room transport, different lifetime.
    const docsMatch = /^\/relay\/docs(?:\/([^/]+))?$/.exec(path);
    if (docsMatch) {
      if (isViewer) return json(res, 403, { detail: 'view-only session: this pass cannot write' });
      const docId = docsMatch[1];
      if (req.method === 'POST' && !docId) {
        // First-opener claims (relay/server.py RelayDocumentClaim).
        let claim: string | null = null;
        let wrappedKey: string | null = null;
        const raw = await readBody(req);
        if (raw.length > 0) {
          try {
            const body = JSON.parse(raw.toString('utf8')) as { claim?: unknown; wrappedKey?: unknown };
            if (typeof body.claim === 'string' && /^[0-9a-f]{64}$/.test(body.claim) && typeof body.wrappedKey === 'string') {
              claim = body.claim;
              wrappedKey = body.wrappedKey;
            }
          } catch {
            return json(res, 400, { detail: 'invalid JSON body' });
          }
        }
        if (claim && claimRateLimited) return json(res, 429, { detail: 'too many document claims' });
        if (claim && claimsHonored) {
          const prev = claims.get(claim);
          const room = prev ? rooms.get(prev.docId) : undefined;
          // Short-lived, as on the relay: a claim lapses after its TTL
          // whatever state its room is in.
          if (
            prev &&
            room &&
            !room.tombstoned &&
            persistentDocs.has(prev.docId) &&
            Date.now() - prev.at <= claimTtlMs
          ) {
            return json(res, 200, {
              docId: prev.docId,
              roomId: prev.docId,
              claimed: true,
              wrappedKey: prev.wrappedKey,
              claimAgeMs: Date.now() - prev.at,
            });
          }
        }
        const id = randomUUID().replace(/-/g, '');
        rooms.set(id, { updates: [], snapshot: null, tombstoned: false, streams: new Set(), presence: [], viewers: new Set() });
        persistentDocs.add(id);
        if (claim && wrappedKey && claimsHonored) claims.set(claim, { docId: id, wrappedKey, at: Date.now() });
        return json(res, 201, { docId: id, roomId: id });
      }
      if (req.method === 'GET' && docId) {
        if (!persistentDocs.has(docId)) return json(res, 404, { error: 'no such document' });
        const room = rooms.get(docId);
        return json(res, 200, {
          docId,
          roomId: docId,
          archived: false,
          ended: !room || room.tombstoned,
        });
      }
      if (req.method === 'DELETE' && docId) {
        if (!persistentDocs.has(docId)) return json(res, 404, { error: 'no such document' });
        const room = rooms.get(docId);
        if (room && !room.tombstoned) {
          room.tombstoned = true;
          room.updates = [];
          room.snapshot = null;
          for (const st of room.streams) st.write(END_FRAME);
        }
        persistentDocs.delete(docId);
        return json(res, 204);
      }
      return json(res, 404, { error: 'not found' });
    }

    const m = /^\/relay\/rooms(?:\/([^/]+)(?:\/([a-z-]+))?)?$/.exec(path);
    if (!m) return json(res, 404, { error: 'not found' });
    const [, roomId, sub] = m;
    if (isViewer) {
      const readOnlyOk =
        (req.method === 'GET' && (sub === 'stream' || sub === 'updates' || sub === 'view-pass'));
      if (!readOnlyOk) return json(res, 403, { detail: 'view-only session: this pass cannot write' });
    }
    const pushWatchers = (room: Room): void => {
      const frame = `data: {"t":"w","n":${room.viewers.size}}\n\n`;
      for (const s of room.streams) s.write(frame);
    };

    if (req.method === 'POST' && !roomId) {
      const id = randomUUID().replace(/-/g, '');
      rooms.set(id, { updates: [], snapshot: null, tombstoned: false, streams: new Set(), presence: [], viewers: new Set() });
      return json(res, 201, {
        roomId: id,
        ...(guestPassValue ? { guestPass: guestPassValue } : {}),
        ...(viewPassValue ? { viewPass: viewPassValue } : {}),
      });
    }
    if (!roomId) return json(res, 404, { error: 'not found' });

    if (req.method === 'GET' && sub === 'view-pass') {
      if (!viewPassValue) return json(res, 404, { detail: 'no such room' });
      if (!roomOr(res, roomId)) return;
      return json(res, 200, { viewPass: viewPassValue });
    }

    if (req.method === 'DELETE' && !sub) {
      const room = rooms.get(roomId);
      if (!room) return json(res, 404, { error: 'no such room' });
      if (!room.tombstoned) {
        room.tombstoned = true;
        room.updates = [];
        room.snapshot = null;
        const frame = `data: {"t":"end"}\n\n`;
        for (const s of room.streams) {
          s.write(frame);
          s.end();
        }
        room.streams.clear();
      }
      return json(res, 204);
    }

    if (req.method === 'POST' && sub === 'updates') {
      const room = roomOr(res, roomId);
      if (!room) return;
      const raw = await readBody(req);
      if (hangRemaining > 0) {
        hangRemaining--;
        hung.add(res); // never answered; destroyed only at close()
        return;
      }
      if (updateFailure) return json(res, updateFailure.status, { detail: updateFailure.detail });
      if (raw.length === 0) return json(res, 400, { error: 'empty update' });
      const seq = ++seqCounter;
      const blob = raw.toString('base64');
      room.updates.push({ seq, blob });
      if (!pushMuted && !frozen && !networkDown) {
        const frame = `data: ${JSON.stringify({ t: 'u', seq, blob })}\n\n`;
        for (const s of room.streams) s.write(frame);
      }
      return json(res, 202, { seq });
    }

    if (req.method === 'GET' && sub === 'updates') {
      if (slowFetchMs > 0) await new Promise((r) => setTimeout(r, slowFetchMs));
      if (fetchDelayMs > 0) {
        const d = fetchDelayMs;
        fetchDelayMs = 0;
        await new Promise((r) => setTimeout(r, d));
      }
      const room = roomOr(res, roomId);
      if (!room) return;
      updateFetches++;
      const after = parseInt(url.searchParams.get('after') ?? '0', 10);
      if (stuckPaging) {
        return json(res, 200, { updates: [], more: true, lastSeq: after, snapCovers: 0 });
      }
      const haveSnapRaw = url.searchParams.get('haveSnap');
      const haveSnap = haveSnapRaw === null ? null : parseInt(haveSnapRaw, 10);
      const out: Record<string, unknown> = {};
      let floor = after;
      if (room.snapshot && after < room.snapshot.coversThroughSeq) {
        if (haveSnap !== null && haveSnap === room.snapshot.coversThroughSeq) {
          // Conditional snapshot (mirrors the real relay): the caller
          // already holds this exact snapshot — ship only the tail.
          out['snapshotUnchanged'] = true;
          out['snapshotCovers'] = room.snapshot.coversThroughSeq;
        } else {
          out['snapshot'] = room.snapshot;
        }
        floor = room.snapshot.coversThroughSeq;
      }
      out['snapCovers'] = room.snapshot?.coversThroughSeq ?? 0;
      const rows = room.updates.filter((u) => u.seq > floor).slice(0, PAGE);
      out['updates'] = rows;
      out['more'] = rows.length === PAGE;
      out['lastSeq'] = rows.length ? rows[rows.length - 1]!.seq : floor;
      return json(res, 200, out);
    }

    if (req.method === 'POST' && sub === 'snapshot') {
      const room = roomOr(res, roomId);
      if (!room) return;
      const body = JSON.parse((await readBody(req)).toString('utf8')) as {
        blob: string;
        coversThroughSeq: number;
      };
      if (!room.snapshot || body.coversThroughSeq > room.snapshot.coversThroughSeq) {
        room.snapshot = { blob: body.blob, coversThroughSeq: body.coversThroughSeq };
        room.updates = room.updates.filter((u) => u.seq > body.coversThroughSeq);
      }
      return json(res, 204);
    }

    if (req.method === 'GET' && sub === 'presence') {
      const room = rooms.get(roomId);
      const now = Date.now();
      const tail = (room?.presence ?? []).filter(([ts]) => now - ts < 20_000);
      if (room) room.presence = tail;
      return json(res, 200, { presence: tail.map(([, b64]) => b64) });
    }

    if (req.method === 'POST' && sub === 'presence') {
      const raw = await readBody(req);
      const from = url.searchParams.get('from');
      const room = rooms.get(roomId);
      if (room && !room.tombstoned) {
        room.presence = [
          ...room.presence.filter(([ts]) => Date.now() - ts < 20_000),
          [Date.now(), raw.toString('base64')] as [number, string],
        ].slice(-40);
        const frame = `data: ${JSON.stringify({ t: 'p', blob: raw.toString('base64') })}\n\n`;
        for (const s of room.streams) {
          if (from !== null && streamSids.get(s) === from) continue; // no self-echo
          s.write(frame);
        }
      }
      return json(res, 202, {});
    }

    if (req.method === 'GET' && sub === 'stream') {
      streamAttempts++;
      const room = roomOr(res, roomId);
      if (!room) return;
      if (isViewer) {
        if (room.viewers.size >= MAX_VIEW_STREAMS_PER_ROOM) return json(res, 409, { detail: 'room is full for viewers' });
      } else if (room.streams.size - room.viewers.size + ghostCount(roomId) >= maxStreamsPerRoom) {
        return json(res, 409, {
          error: 'room is full',
          detail: 'room is full',
          ...(viewPassValue ? { viewPass: viewPassValue } : {}),
        });
      }
      const lastSeq = room.updates.length
        ? room.updates[room.updates.length - 1]!.seq
        : (room.snapshot?.coversThroughSeq ?? 0);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const sid = url.searchParams.get('sid');
      const sendHello = () => {
        if (res.writableEnded || res.destroyed) return;
        if (isViewer) room.viewers.add(res);
        res.write(`event: hello\ndata: {"lastSeq":${lastSeq},"watchers":${room.viewers.size}}\n\n`);
        room.streams.add(res);
        if (sid !== null) streamSids.set(res, sid);
        if (isViewer) pushWatchers(room);
      };
      if (helloDelayMs > 0) setTimeout(sendHello, helloDelayMs);
      else sendHello();
      req.on('close', () => {
        room.streams.delete(res);
        if (room.viewers.delete(res)) pushWatchers(room);
      });
      return;
    }

    return json(res, 404, { error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/relay`,
        token,
        pause: () => {
          paused = true;
        },
        resume: () => {
          paused = false;
        },
        setHelloDelay: (ms) => {
          helloDelayMs = ms;
        },
        setGuestPass: (value) => {
          guestPassValue = value;
        },
        setViewPass: (value) => {
          viewPassValue = value;
        },
        viewerCount: (roomId) => rooms.get(roomId)?.viewers.size ?? 0,
        mutePush: (on) => {
          pushMuted = on;
        },
        setPortalMode: (on) => {
          portalMode = on;
        },
        setStuckPaging: (on) => {
          stuckPaging = on;
        },
        updateFetches: () => updateFetches,
        setUpdateFailure: (f) => {
          updateFailure = f;
        },
        hangNextUpdates: (n) => {
          hangRemaining = n;
        },
        delayNextUpdatesFetch: (ms) => {
          fetchDelayMs = ms;
        },
        setHeartbeat: (ms) => {
          heartbeatMs = ms;
          restartHeartbeat();
        },
        setNetworkDown: (on) => {
          networkDown = on;
        },
        restart: (downMs) => {
          pausedUntil = Date.now() + downMs;
          for (const room of rooms.values()) {
            for (const st of room.streams) st.destroy();
            room.streams.clear();
            room.viewers.clear();
          }
        },
        setRejectAuth: (on) => {
          rejectAuth = on;
        },
        addGhostStreams: (roomId, n, ttlMs) => {
          const until = Date.now() + ttlMs;
          ghosts.set(roomId, [...(ghosts.get(roomId) ?? []), ...Array.from({ length: n }, () => until)]);
        },
        setClaimRateLimited: (on) => {
          claimRateLimited = on;
        },
        setClaimTtl: (ms) => {
          claimTtlMs = ms;
        },
        claimReleases: () => claimReleases,
        setClaimsHonored: (on) => {
          claimsHonored = on;
        },
        setUpdatesFetchDelay: (ms) => {
          slowFetchMs = ms;
        },
        freezeStreams: (on) => {
          frozen = on;
        },
        close: () =>
          new Promise<void>((r) => {
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            for (const h of hung) h.destroy();
            for (const room of rooms.values()) for (const s of room.streams) s.destroy();
            server.close(() => r());
            server.closeAllConnections?.();
          }),
        streamCount: (id) => rooms.get(id)?.streams.size ?? 0,
        forgetRoom: (id: string) => {
          const room = rooms.get(id);
          if (room) for (const st of room.streams) st.end();
          rooms.delete(id);
        },
        setMaxStreams: (n: number) => {
          maxStreamsPerRoom = n;
        },
        streamAttempts: () => streamAttempts,
        updateCount: (id) => rooms.get(id)?.updates.length ?? 0,
      });
    });
  });
}
