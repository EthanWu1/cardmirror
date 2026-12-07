// @vitest-environment jsdom
/**
 * Co-editing soak: three peers on one shared `.cmir`, random edits, and every
 * kind of trouble a real session meets — sleep/wake, wifi drops (half-open
 * sockets), relay restarts, room-full ghost slots, slow catch-up pages,
 * credential blips, and pastes landing above another peer's cursor.
 *
 * Asserts the things a user would notice:
 *   - every peer converges to the same document, with no lost or duplicated
 *     edit (each insert carries a unique token);
 *   - the user-facing peer never shows a popup (toast, dialog, notice) for
 *     any of it — the status chip alone tells the story;
 *   - after each fault heals, every peer is back to Live within a bound
 *     (never stuck "reconnecting");
 *   - a remote paste above the local cursor neither moves the local caret
 *     off its text nor asks the view to scroll.
 *
 * Peer A goes through the real UI flows (collab-ui: chip, notices, writer
 * election) — a window holds one session per room, so B and C are bare
 * CollabSessions, each with its own network "gate" (a fetch wrapper that can
 * drop new requests and silently stall open streams, like a dead socket).
 *
 * Short by default (part of the normal suite). Long runs:
 *   CM_COLLAB_SOAK=1            → 300 rounds
 *   CM_COLLAB_SOAK_ROUNDS=<n>   → n rounds
 *   CM_COLLAB_SOAK_SEED=<n>     → replay a seed (printed on failure)
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { collabPluginsFor, tagCollabTransaction, collabCloseKeepResumable } from '../../src/editor/collab/collab-hooks.js';
import { installCursorPresence } from '../../src/editor/collab/collab-cursors.js';
import { settings } from '../../src/editor/settings.js';
import { CollabSession } from '../../src/editor/collab/collab-session.js';
import * as collabUi from '../../src/editor/collab/collab-ui.js';
import { decodeShareCode } from '../../src/editor/collab/collab-crypto.js';
import { RoomsClient } from '../../src/editor/collab/room-client.js';
import { noticeCount, __resetNoticesForTests } from '../../src/editor/status-notices.js';
import type { SharedDocMetadata } from '../../src/native/index.js';
import { startRoomsMock, type RoomsMock } from './_rooms-mock.js';
import { sleep, mkView, docOf, para, docText } from './_loro-helpers.js';
import { schema } from '../../src/schema/index.js';

const LONG = process.env['CM_COLLAB_SOAK'] === '1';
const ROUNDS = Number(process.env['CM_COLLAB_SOAK_ROUNDS'] ?? (LONG ? 300 : 18));
const SEED = Number(process.env['CM_COLLAB_SOAK_SEED'] ?? Date.now() % 1_000_000);
/** After a fault heals, every peer must be Live again within this. */
const RECOVERY_BOUND_MS = 12_000;

/** Compressed timings: the same state machines, seconds instead of minutes. */
const TUNING = {
  flushMs: 25,
  minBackoffMs: 20,
  maxBackoffMs: 400,
  resetAfterMs: 1_000,
  catchUpMs: 1_000,
  stallMs: 700,
  authGraceMs: 6_000,
  crowdedAfterMs: 6_000,
  sendStuckMinMs: 6_000,
  auditDelayMs: 600_000,
};

// --- deterministic randomness ---------------------------------------------

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4_294_967_296;
  };
}

// --- per-peer network gate --------------------------------------------------

interface Gate {
  down: boolean;
  /** Bumped on every drop: streams opened before it go silent for good. */
  epoch: number;
}

function gatedFetch(real: typeof fetch, gate: Gate): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (gate.down) throw new TypeError('fetch failed (network down)');
    const res = await real(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes('/stream') || !res.body) return res;
    // A socket that dies under a sleep or a wifi change does not error: it
    // just stops delivering. Swallow everything once the gate drops.
    const epoch = gate.epoch;
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            ctrl.close();
            return;
          }
          if (gate.down || gate.epoch !== epoch) continue;
          ctrl.enqueue(value);
          return;
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, headers: res.headers });
  }) as typeof fetch;
}

// --- harness ----------------------------------------------------------------

let mock: RoomsMock;
let realFetch: typeof fetch;
const gateA: Gate = { down: false, epoch: 0 };

/** Popups the user would see: toasts and dialogs, as they reach the DOM. */
const popups: string[] = [];
let observer: MutationObserver | null = null;

beforeAll(async () => {
  mock = await startRoomsMock();
  mock.setHeartbeat(150);
  realFetch = globalThis.fetch;
  globalThis.fetch = gatedFetch(realFetch, gateA);
  // A desktop host whose session-history bridge works (in memory): a bare
  // stub made every history write throw, and a long run then (correctly)
  // raised the "history isn't being saved" notice.
  const histories = new Map<string, unknown>();
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    readHistory: async ({ roomId }: { roomId: string }) => histories.get(roomId) ?? null,
    writeHistory: async (env: { roomId: string }) => {
      histories.set(env.roomId, env);
    },
  };
  localStorage.setItem('pmd-collab', '1');
  settings.set('pairingRelayUrl', mock.url);
  settings.set('pairingRelayToken', mock.token);
  const chip = document.createElement('div');
  chip.id = 'collab-chip';
  chip.hidden = true;
  document.body.appendChild(chip);
  collabUi.__setSessionTuningForTests(TUNING);
  collabUi.__setOfflineLabelDelayMsForTests(1_500);
  collabUi.__setWriterSettleMsForTests(300);
  __resetNoticesForTests();
  observer = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.matches('.pmd-toast, .pmd-route-overlay') || n.querySelector('.pmd-route-dialog')) {
          popups.push(n.textContent ?? n.className);
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
});

afterAll(async () => {
  observer?.disconnect();
  globalThis.fetch = realFetch;
  collabUi.__setSessionTuningForTests(null);
  collabUi.__setOfflineLabelDelayMsForTests(null);
  collabUi.__setWriterSettleMsForTests(null);
  await mock.close();
  localStorage.removeItem('pmd-collab');
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

interface Peer {
  name: string;
  view: EditorView;
  gate: Gate;
  session: () => CollabSession | null;
  /** Bring the peer back from a sleep (the wake hooks). */
  wake: () => void;
  /** Tokens this peer inserted and has not deleted. */
  live: Set<string>;
  next: number;
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

function paragraphs(d: PMNode): { pos: number; node: PMNode }[] {
  const out: { pos: number; node: PMNode }[] = [];
  d.forEach((node, offset) => {
    if (node.type.name === 'paragraph') out.push({ pos: offset, node });
  });
  return out;
}

describe(`co-editing soak (${ROUNDS} rounds, seed ${SEED})`, () => {
  it('three peers through sleep, wifi drops, relay restarts, ghost slots, slow pages and auth blips: converge, lose nothing, no popups, never stuck', async () => {
    const rand = rng(SEED);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const log: string[] = [];
    const fail = (msg: string): never => {
      throw new Error(`${msg}\n(seed ${SEED}; replay with CM_COLLAB_SOAK_SEED=${SEED})\nlast events:\n${log.slice(-25).join('\n')}`);
    };

    // Peer A: the real UI. Hosts the shared document's room.
    const elA = document.createElement('div');
    document.body.appendChild(elA);
    let localA = false; // A's own edits (anything else on A is remote)
    const remoteScrolls: string[] = [];
    const viewA: EditorView = new EditorView(elA, {
      state: EditorState.create({
        doc: docOf(para('[seed0] shared prep doc'), para('[seed1] second block'), para('[seed2] third block')),
        plugins: collabPluginsFor('soak-A'),
      }),
      dispatchTransaction(tx: Transaction) {
        tagCollabTransaction(tx);
        if (!localA && tx.docChanged && tx.scrolledIntoView) remoteScrolls.push(log.at(-1) ?? '?');
        viewA.updateState(viewA.state.apply(tx));
      },
    });
    let pointer: SharedDocMetadata | null = null;
    const depsA = {
      getView: () => viewA,
      getViewForUid: (u: string) => (u === 'soak-A' ? viewA : null),
      getOwnerUid: () => 'soak-A',
      refreshPlugins: () => viewA.updateState(viewA.state.reconfigure({ plugins: collabPluginsFor('soak-A') })),
      refreshPluginsForUid: (u: string) => {
        if (u === 'soak-A') viewA.updateState(viewA.state.reconfigure({ plugins: collabPluginsFor('soak-A') }));
      },
      newSessionDoc: () => false,
      setSharedDocForUid: (_u: string, p: SharedDocMetadata | null) => {
        pointer = p;
      },
      persistSharedDocForUid: () => {},
      detachSharedDocForUid: () => fail('peer A was detached from its room'),
    };
    expect(await collabUi.autoStartSharedDocFlow(depsA)).toBe(true);
    expect(pointer).not.toBeNull();
    const sharedDoc = pointer as unknown as SharedDocMetadata;
    const chip = document.getElementById('collab-chip')!;

    // Peers B and C: other machines joining from the file's pointer.
    const cleanups: (() => Promise<unknown> | unknown)[] = [];
    const rawPeer = async (name: string): Promise<Peer> => {
      const gate: Gate = { down: false, epoch: 0 };
      const client = new RoomsClient({
        baseUrl: () => mock.url,
        token: () => mock.token,
        fetchImpl: gatedFetch(realFetch, gate),
      });
      const session = await CollabSession.join({
        ...decodeShareCode(sharedDoc.shareCode)!,
        client,
        durableRoom: true,
        ...TUNING,
      });
      const view = mkView(session.plugins());
      const cursors = installCursorPresence(session, () => view);
      session.start();
      cleanups.push(async () => {
        cursors.dispose();
        await session.stop();
      });
      return { name, view, gate, session: () => session, wake: () => session.restart(), live: new Set(), next: 0 };
    };
    const A: Peer = {
      name: 'A',
      view: viewA,
      gate: gateA,
      session: () => collabUi.activeSession(),
      wake: () => window.dispatchEvent(new Event('online')),
      live: new Set(),
      next: 0,
    };
    const B = await rawPeer('B');
    const C = await rawPeer('C');
    const peers = [A, B, C];
    const seedTokens = ['[seed0]', '[seed1]', '[seed2]'];

    // Chip sampling: how long A has read "Offline — reconnecting" in a row.
    const states = new Set<string>();
    let offlineSince: number | null = null;
    let longestOffline = 0;
    const sampler = setInterval(() => {
      const s = chip.dataset['collabState'] ?? '';
      states.add(s);
      if (s === 'Offline — reconnecting') {
        offlineSince ??= Date.now();
        longestOffline = Math.max(longestOffline, Date.now() - offlineSince);
      } else offlineSince = null;
    }, 50);

    const dispatchOn = (p: Peer, tr: Transaction): void => {
      if (p === A) localA = true;
      try {
        p.view.dispatch(tr);
      } finally {
        if (p === A) localA = false;
      }
    };
    const token = (p: Peer): string => `[${p.name}${p.next++}]`;

    // --- edit operations (inserts only at token boundaries, so concurrent
    // edits never split a token; deletes only remove a peer's own token) ---
    const edit = (p: Peer): void => {
      const d = p.view.state.doc;
      const ps = paragraphs(d);
      if (ps.length === 0) return;
      const target = pick(ps);
      const r = rand();
      if (r < 0.35) {
        const t = token(p);
        dispatchOn(p, p.view.state.tr.insertText(` ${t}`, target.pos + 1 + target.node.content.size));
        p.live.add(t);
        log.push(`${p.name} append ${t}`);
      } else if (r < 0.55) {
        const t = token(p);
        dispatchOn(p, p.view.state.tr.insertText(`${t} `, target.pos + 1));
        p.live.add(t);
        log.push(`${p.name} prepend ${t}`);
      } else if (r < 0.75) {
        const t = token(p);
        dispatchOn(p, p.view.state.tr.insert(target.pos + target.node.nodeSize, para(`${t} new paragraph`)));
        p.live.add(t);
        log.push(`${p.name} paragraph ${t}`);
      } else if (p.live.size > 0) {
        const t = pick([...p.live]);
        const text = docText(d);
        if (!text.includes(t)) return; // not arrived here yet (or lost — the final check says)
        let from = -1;
        d.descendants((node, pos) => {
          if (from >= 0 || !node.isTextblock) return from < 0;
          const i = node.textContent.indexOf(t);
          if (i >= 0) from = pos + 1 + i;
          return false;
        });
        if (from < 0) return;
        dispatchOn(p, p.view.state.tr.delete(from, from + t.length));
        p.live.delete(t);
        log.push(`${p.name} delete ${t}`);
      }
    };

    /** Another peer pastes a few paragraphs right above the paragraph A's
     *  caret is in: A's caret must stay on its text and nothing may scroll. */
    const pasteAboveA = async (): Promise<void> => {
      // Quiesce first. A 'typing' round ends without a recover(), and even
      // recover() only proves every queue is SENT, not received — so the
      // last appends/deletes from B and C can still be in flight to A. One
      // landing in the caret's paragraph (an append arrives exactly at the
      // caret; a delete of a token inside the checked text) legitimately
      // moves the text before the caret, and read as "the paste moved the
      // caret" — the intermittent failure (e.g. seed 732703). With every
      // peer showing the same document, the paste is the only remote
      // change between placing the caret and checking it.
      if (!(await until(() => peers.every((p) => p.view.state.doc.eq(viewA.state.doc)), RECOVERY_BOUND_MS))) {
        fail('peers did not converge before the paste-above check');
      }
      const ps = paragraphs(viewA.state.doc).filter((x) => /\[[A-Z]?\w*\d+\]/.test(x.node.textContent));
      if (ps.length < 2) return;
      const mine = pick(ps.slice(1));
      const caret = mine.pos + 1 + mine.node.content.size; // end of that paragraph
      localA = true;
      viewA.dispatch(viewA.state.tr.setSelection(TextSelection.create(viewA.state.doc, caret)));
      localA = false;
      const before = viewA.state.doc.textBetween(Math.max(mine.pos + 1, caret - 12), caret);
      const paster = pick([B, C]);
      if (paster.gate.down) return;
      // The paragraph as the paster sees it (same text, found by content).
      const at = paragraphs(paster.view.state.doc).find((x) => x.node.textContent === mine.node.textContent);
      if (!at) return;
      const toks = [token(paster), token(paster), token(paster)];
      dispatchOn(
        paster,
        paster.view.state.tr
          .insert(at.pos, toks.map((t) => para(`${t} pasted line`)))
          .setMeta('uiEvent', 'paste'),
      );
      toks.forEach((t) => paster.live.add(t));
      log.push(`${paster.name} paste-above-A ${toks.join(' ')}`);
      if (!(await until(() => toks.every((t) => docText(viewA.state.doc).includes(t)), RECOVERY_BOUND_MS))) {
        fail('a remote paste never reached A');
      }
      const head = viewA.state.selection.head;
      const after = viewA.state.doc.textBetween(Math.max(0, head - before.length), head);
      if (after !== before) fail(`remote paste moved A's caret: was after "${before}", now after "${after}"`);
    };

    const allLive = (): boolean =>
      chip.dataset['collabState'] === 'Live' &&
      peers.every((p) => {
        const s = p.session();
        const st = s?.debugState();
        return !!st && st.streamConnected && st.queued === 0;
      });

    const recover = async (what: string): Promise<void> => {
      const t0 = Date.now();
      if (!(await until(allLive, RECOVERY_BOUND_MS))) {
        const st = peers.map((p) => `${p.name}:${JSON.stringify(p.session()?.debugState() ? { c: p.session()!.debugState().streamConnected, q: p.session()!.debugState().queued } : null)}`);
        fail(`not Live ${RECOVERY_BOUND_MS}ms after "${what}" healed (chip: ${chip.dataset['collabState']}; ${st.join(' ')})`);
      }
      log.push(`  recovered from ${what} in ${Date.now() - t0}ms`);
    };

    const typeFor = async (ms: number, who: readonly Peer[] = peers): Promise<void> => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        edit(pick(who));
        await sleep(15 + rand() * 60);
      }
    };

    const faults = [
      'typing',
      'sleep-wake',
      'wifi-drop',
      'relay-restart',
      'ghost-409',
      'slow-pages',
      'auth-blip',
      'paste-above',
    ] as const;

    try {
      expect(await until(allLive, RECOVERY_BOUND_MS)).toBe(true);
      for (let round = 0; round < ROUNDS; round++) {
        // Every fault appears in a short run; random after that.
        const f = round < faults.length ? faults[round]! : pick(faults);
        log.push(`round ${round}: ${f}`);
        switch (f) {
          case 'typing':
            await typeFor(400);
            break;
          case 'sleep-wake':
          case 'wifi-drop': {
            const p = pick(peers);
            p.gate.down = true;
            p.gate.epoch++;
            log.push(`  ${p.name} ${f === 'sleep-wake' ? 'sleeps' : 'loses wifi'}`);
            // Everyone keeps typing — the cut-off peer offline, into its queue.
            await typeFor(300 + rand() * (LONG ? 3_000 : 1_200));
            p.gate.down = false;
            if (f === 'sleep-wake') p.wake(); // a wifi drop gets no event: the stall watchdog must notice
            await recover(`${p.name} ${f}`);
            break;
          }
          case 'relay-restart': {
            mock.restart(200 + rand() * 800);
            log.push('  relay restarts');
            await typeFor(500 + rand() * 800);
            await recover('relay restart');
            break;
          }
          case 'ghost-409': {
            // The relay still counts streams from before a sleep: every seat
            // looks taken for a moment after everyone reconnects.
            mock.setMaxStreams(3);
            mock.addGhostStreams(sharedDoc.roomId, 3, 1_200);
            mock.restart(0);
            log.push('  ghost slots fill the room');
            await typeFor(800);
            await recover('ghost slots');
            mock.setMaxStreams(10);
            break;
          }
          case 'slow-pages': {
            mock.setUpdatesFetchDelay(250 + rand() * 400);
            await typeFor(800);
            mock.setUpdatesFetchDelay(0);
            await recover('slow pages');
            break;
          }
          case 'auth-blip': {
            mock.setRejectAuth(true);
            log.push('  credentials refused (renewal)');
            await typeFor(300 + rand() * 300);
            mock.setRejectAuth(false);
            await recover('auth blip');
            break;
          }
          case 'paste-above':
            await pasteAboveA();
            await recover('paste above');
            break;
        }
      }

      // --- final: converge, nothing lost, nothing duplicated ---
      const converged = await until(() => {
        const a = viewA.state.doc;
        return peers.every((p) => p.view.state.doc.eq(a));
      }, RECOVERY_BOUND_MS);
      if (!converged) {
        fail(`peers did not converge:\n${peers.map((p) => `${p.name}: ${docText(p.view.state.doc).slice(0, 400)}`).join('\n')}`);
      }
      const finalText = docText(viewA.state.doc);
      const count = (t: string): number => finalText.split(t).length - 1;
      const expected = [...seedTokens, ...peers.flatMap((p) => [...p.live])];
      const lost = expected.filter((t) => count(t) === 0);
      const duped = expected.filter((t) => count(t) > 1);
      const resurrected = peers.flatMap((p) =>
        Array.from({ length: p.next }, (_, i) => `[${p.name}${i}]`).filter((t) => !p.live.has(t) && count(t) > 0),
      );
      if (lost.length) fail(`lost edits: ${lost.join(' ')}`);
      if (duped.length) fail(`duplicated edits: ${duped.join(' ')}`);
      if (resurrected.length) fail(`deleted edits came back: ${resurrected.join(' ')}`);

      // --- what the user saw ---
      if (popups.length) fail(`popups shown: ${popups.join(' | ')}`);
      expect(noticeCount(), 'no status-bar notices').toBe(0);
      expect(remoteScrolls, 'remote edits never scroll the local view').toEqual([]);
      for (const s of states) {
        expect(['Live', 'Syncing…', 'Offline — reconnecting', '']).toContain(s);
      }
      expect(longestOffline, 'never stuck on "Offline — reconnecting"').toBeLessThan(RECOVERY_BOUND_MS);
      // Ends Live — within the same bound as every other recovery. Docs
      // can converge a beat before the last ack flips the chip from
      // "Syncing…" (a final 'typing' round has no recover() of its own),
      // so a snapshot read here flaked (seen with seed 440377).
      expect(await until(allLive, RECOVERY_BOUND_MS), `ends Live (chip: ${chip.dataset['collabState']})`).toBe(true);
      console.info(
        `[soak] seed ${SEED}: ${ROUNDS} rounds, ${expected.length} live edits, longest Offline ${longestOffline}ms, states ${[...states].join('/')}`,
      );
    } finally {
      clearInterval(sampler);
      mock.setRejectAuth(false);
      mock.setUpdatesFetchDelay(0);
      mock.setMaxStreams(10);
      for (const p of peers) p.gate.down = false;
      while (cleanups.length) await cleanups.pop()!();
      await collabCloseKeepResumable('soak-A');
    }
  }, LONG || ROUNDS > 40 ? 3_600_000 : 120_000);
});

void schema;
