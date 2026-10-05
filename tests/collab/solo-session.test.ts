/**
 * Solo auto-end: a session ends itself only after its partners LEFT. A
 * partner that merely went quiet (laptop lid, Wi-Fi drop, reload) expires
 * from the presence store exactly like one that left, and treating that as
 * a departure ended live sessions for both users about a minute into every
 * sleep.
 */

import { describe, it, expect } from 'vitest';
import {
  createSoloSessionWatch,
  observeSoloSessionPresence,
  SOLO_SESSION_END_MS,
} from '../../src/editor/collab/solo-session.js';

const self = { self: true };
const partner = { self: false };
const up = { connected: true, queuedUpdates: 0 };

describe('observeSoloSessionPresence', () => {
  it('ends after the grace window once the partner explicitly left', () => {
    const w = createSoloSessionWatch();
    expect(observeSoloSessionPresence(w, [self, partner], up, false, 0)).toBe(false);
    expect(observeSoloSessionPresence(w, [self], up, true, 1_000)).toBe(false);
    expect(observeSoloSessionPresence(w, [self], up, true, 1_000 + SOLO_SESSION_END_MS - 1)).toBe(false);
    expect(observeSoloSessionPresence(w, [self], up, true, 1_000 + SOLO_SESSION_END_MS)).toBe(true);
  });

  it('never ends when the partner only vanished from presence (sleep, Wi-Fi, reload)', () => {
    const w = createSoloSessionWatch();
    observeSoloSessionPresence(w, [self, partner], up, false, 0);
    for (let t = 3_000; t <= 10 * 60_000; t += 3_000) {
      expect(observeSoloSessionPresence(w, [self], up, false, t)).toBe(false);
    }
    expect(w.soloSince).toBeNull();
  });

  it('a silent or disconnected stream, or unsent edits, disarm the countdown', () => {
    const w = createSoloSessionWatch();
    observeSoloSessionPresence(w, [self, partner], up, false, 0);
    observeSoloSessionPresence(w, [self], up, true, 1_000);
    expect(observeSoloSessionPresence(w, [self], { connected: false, queuedUpdates: 0 }, true, 2_000)).toBe(false);
    expect(w.soloSince).toBeNull();
    observeSoloSessionPresence(w, [self], up, true, 3_000);
    expect(observeSoloSessionPresence(w, [self], { connected: true, queuedUpdates: 2 }, true, 20_000)).toBe(false);
    expect(w.soloSince).toBeNull();
  });

  it('never ends a session that never had a partner', () => {
    const w = createSoloSessionWatch();
    expect(observeSoloSessionPresence(w, [self], up, true, 0)).toBe(false);
    expect(observeSoloSessionPresence(w, [self], up, true, 60_000)).toBe(false);
  });
});
