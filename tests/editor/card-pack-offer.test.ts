// @vitest-environment jsdom

/**
 * First-run "Download the card library?" offer. Pinned:
 *  - asked once: the answer is remembered either way, and "Not now"
 *    never asks again (the Settings button stays);
 *  - no link built in: no prompt, and the card library is not even asked;
 *  - a pack already in the library: recorded as answered, no prompt;
 *  - Download starts the pack download and says so;
 *  - the dialog text names the size and card count.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { settings } from '../../src/editor/settings.js';
import {
  cardPackOfferDecision,
  cardPackOfferText,
  runCardPackOffer,
  type CardPackOfferDeps,
} from '../../src/editor/card-pack-offer.js';
import type { CardLibraryClient } from '../../src/editor/card-library-client.js';
import type { CardLibrarySourceInfo, CardLibraryStatus } from '../../src/editor/card-library-protocol.js';

const PACK = { sizeBytes: Math.round(1.4 * 1024 ** 3), cards: 912_345 };

function status(over: Partial<CardLibraryStatus> = {}): CardLibraryStatus {
  return { ready: true, paused: false, busy: false, sources: [], cards: 0, unique: 0, diskBytes: 0, builtInPack: PACK, ...over };
}

function packSource(status: CardLibrarySourceInfo['status']): CardLibrarySourceInfo {
  return { id: 1, kind: 'pack', label: 'Shared library pack', season: 0, status, files: 1, filesDone: 1, filesFailed: 0, cards: 3, bytes: 10, addedAt: 0 };
}

function fakeClient(st: CardLibraryStatus, calls: string[]): CardLibraryClient {
  return {
    status: async () => {
      calls.push('status');
      return st;
    },
    query: async () => ({ qid: 0, cancelled: true, total: 0, offset: 0, hits: [], tookMs: 0 }),
    page: async () => ({ qid: 0, cancelled: true, total: 0, offset: 0, hits: [], tookMs: 0 }),
    cancel: () => {},
    card: async () => ({ json: null }),
    download: async () => ({ started: false }),
    cancelDownload: async () => {},
    remove: async () => {},
    rebuild: async () => {},
    pause: async () => {},
    downloadPack: async () => {
      calls.push('downloadPack');
      return { started: true };
    },
    cancelExport: async () => {},
    stance: async () => ({ qid: 0, cancelled: true, state: 'ok', hits: [], total: 0, scored: 0, hidden: 0, tookMs: 0 }),
    stanceStatus: async () => ({ installed: false, downloading: false, got: 0, total: 0, bytes: 0 }),
    stanceDownload: async () => ({ started: false }),
    sources: async (p) => ({ qid: p.qid, cancelled: true, sources: [], total: 0, scanned: 0, capped: false, tookMs: 0 }),
    sourceCards: async (p) => ({ qid: p.qid, cancelled: true, total: 0, offset: 0, hits: [], tookMs: 0 }),
    onChanged: () => () => {},
    onStatus: () => () => {},
  };
}

function deps(st: CardLibraryStatus, answer: boolean, opts: { hasLink?: boolean } = {}) {
  const calls: string[] = [];
  const toasts: string[] = [];
  const prompts: Array<{ title: string; message: string }> = [];
  const d: CardPackOfferDeps = {
    hasLink: async () => opts.hasLink ?? true,
    getClient: async () => {
      calls.push('client');
      return fakeClient(st, calls);
    },
    prompt: async (t) => {
      prompts.push(t);
      return answer;
    },
    toast: (m) => toasts.push(m),
  };
  return { d, calls, toasts, prompts };
}

beforeEach(() => {
  settings.set('cardPackOfferAnswered', false);
});

describe('card pack first-run offer', () => {
  it('asks once; "Not now" is remembered and never asks again', async () => {
    const a = deps(status(), false);
    expect(await runCardPackOffer(a.d)).toBe('not-now');
    expect(a.prompts).toHaveLength(1);
    expect(a.prompts[0]!.title).toBe('Download the card library?');
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
    expect(a.calls).not.toContain('downloadPack');
    const b = deps(status(), true);
    expect(await runCardPackOffer(b.d)).toBe('not-asked');
    expect(b.prompts).toHaveLength(0);
  });

  it('Download starts the pack download and says so', async () => {
    const a = deps(status(), true);
    expect(await runCardPackOffer(a.d)).toBe('downloading');
    expect(a.calls).toContain('downloadPack');
    expect(a.toasts.join(' ')).toMatch(/Downloading the card library/);
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
  });

  it('no built-in link: no prompt, and the library service is never asked', async () => {
    const a = deps(status({ builtInPack: undefined }), true, { hasLink: false });
    expect(await runCardPackOffer(a.d)).toBe('not-asked');
    expect(a.prompts).toHaveLength(0);
    expect(a.calls).toHaveLength(0);
    expect(settings.get('cardPackOfferAnswered')).toBe(false);
    // The service without a link (main says yes, the service says no).
    const b = deps(status({ builtInPack: undefined }), true);
    expect(await runCardPackOffer(b.d)).toBe('not-asked');
    expect(b.prompts).toHaveLength(0);
  });

  it('a pack already in the library: recorded as answered, no prompt', async () => {
    const a = deps(status({ sources: [packSource('done')] }), true);
    expect(await runCardPackOffer(a.d)).toBe('not-asked');
    expect(a.prompts).toHaveLength(0);
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
  });

  it('decision policy and dialog text', () => {
    expect(cardPackOfferDecision({ answered: true, status: status() })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: null })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: status({ ready: false }) })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: status() })).toBe('ask');
    expect(cardPackOfferDecision({ answered: false, status: status({ sources: [packSource('downloading')] }) })).toBe('mark-answered');
    const t = cardPackOfferText(PACK);
    expect(t.message).toBe('About 1.4 GB · 912,345 cards. CardMirror sets it up in the background.');
    expect(cardPackOfferText({ sizeBytes: 0, cards: 0 }).message).toBe('CardMirror sets it up in the background.');
  });
});
