// @vitest-environment jsdom
/**
 * Meaning search setting wiring (renderer side): off by default, hidden in
 * Lite, sent to every newly connected service client and on change, and
 * never connects the service just to turn it off.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EvidenceIndexClient } from '../../src/editor/evidence-search-client.js';
import type { SemanticConfig, SemanticStatus } from '../../src/editor/evidence-index-protocol.js';

const state = vi.hoisted(() => ({
  sent: [] as SemanticConfig[],
  inits: [] as Array<(c: unknown) => void>,
  connected: false,
  connects: 0,
}));

vi.mock('../../src/editor/host/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/host/index.js')>();
  return { ...mod, getElectronHost: () => ({}) };
});

const fakeClient = {
  semantic: async (cfg: SemanticConfig): Promise<SemanticStatus | null> => {
    state.sent.push(cfg);
    return null;
  },
} as unknown as EvidenceIndexClient;

vi.mock('../../src/editor/evidence-search-client.js', () => ({
  getEvidenceIndexClient: async () => {
    state.connects++;
    if (!state.connected) {
      state.connected = true;
      for (const init of state.inits) init(fakeClient);
    }
    return fakeClient;
  },
  existingEvidenceIndexClient: () => (state.connected ? Promise.resolve(fakeClient) : null),
  onEvidenceClientConnected: (init: (c: unknown) => void) => {
    state.inits.push(init);
    return () => {};
  },
}));

import { settings, hiddenInLite, SETTING_METADATA } from '../../src/editor/settings.js';
import { __setLiteForTests } from '../../src/editor/lite.js';
import { applyMeaningSearch, meaningStatusText, startMeaningSearch } from '../../src/editor/meaning-search.js';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  state.sent = [];
});
afterEach(() => {
  __setLiteForTests(null);
});

describe('Meaning search setting', () => {
  it('is off by default and hidden in Lite', () => {
    expect(settings.get('meaningSearch')).toBe(false); // fresh profile
    const meta = SETTING_METADATA.find((m) => m.key === 'meaningSearch')!;
    expect(meta.electronOnly).toBe(true);
    __setLiteForTests(false);
    expect(hiddenInLite(meta)).toBe(false);
    __setLiteForTests(true);
    expect(hiddenInLite(meta)).toBe(true);
  });

  it('does not connect the service to turn it off', async () => {
    expect(await applyMeaningSearch(false)).toBeNull();
    expect(state.connects).toBe(0);
    expect(state.sent).toEqual([]);
  });

  it('sends the setting on connect and on change', async () => {
    settings.set('meaningSearch', false);
    startMeaningSearch(); // off: does not connect
    expect(state.connects).toBe(0);
    settings.set('meaningSearch', true);
    await flush();
    // The connect hook and the change both send "on" (idempotent).
    expect(state.sent.length).toBeGreaterThan(0);
    expect(state.sent.every((c) => c.enabled)).toBe(true);
    state.sent = [];
    settings.set('meaningSearch', false);
    await flush();
    expect(state.sent).toEqual([{ enabled: false }]);
  });

  it('describes each state in one line', () => {
    const base: SemanticStatus = { state: 'indexing', enabled: true, downloadPct: 100, embedded: 42, cards: 100, indexPct: 42, modelMB: 23 };
    expect(meaningStatusText(base)).toMatch(/^Meaning index 42%/);
    expect(meaningStatusText({ ...base, state: 'downloading', downloadPct: 7 })).toMatch(/7%/);
    expect(meaningStatusText({ ...base, state: 'error', error: 'boom' })).toMatch(/boom.*keywords only/);
    expect(meaningStatusText(null)).toMatch(/Not available/);
  });
});
