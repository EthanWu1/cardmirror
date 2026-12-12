// @vitest-environment jsdom

/**
 * First-run "Download the card library?" offer, and the Sources tab's
 * library pack rows. Pinned:
 *  - no link built in: no prompt, and the card library is not even asked;
 *  - asked once: the answer is remembered either way;
 *  - a pack already in the library: recorded as answered, no prompt;
 *  - Download starts the pack download;
 *  - the Shared card library row shows only when the build links to a pack;
 *  - Export and Import are always there; Import opens the pack picker.
 * Everything here is fake; nothing goes online.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { settings } from '../../src/editor/settings.js';
import { cardPackOfferDecision, cardPackOfferText, runCardPackOffer, type CardPackOfferDeps } from '../../src/editor/card-pack-offer.js';
import { mountCardLibrarySources } from '../../src/editor/card-library-ui.js';
import type { CardLibraryClient } from '../../src/editor/card-library-client.js';
import type { CardLibrarySourceInfo, CardLibraryStatus } from '../../src/editor/card-library-protocol.js';

const PACK = { sizeBytes: Math.round(1.4 * 1024 ** 3), cards: 912_345 };

function status(over: Partial<CardLibraryStatus> = {}): CardLibraryStatus {
  return { ready: true, paused: false, busy: false, sources: [], cards: 0, unique: 0, diskBytes: 0, builtInPack: PACK, ...over };
}

function packSource(st: CardLibrarySourceInfo['status'], builtIn = true): CardLibrarySourceInfo {
  return { id: 1, kind: 'pack', label: 'Shared card library', status: st, files: 1, filesDone: 1, filesFailed: 0, cards: 3, bytes: 10, addedAt: 0, ...(builtIn ? { builtIn } : {}) };
}

function fakeClient(st: CardLibraryStatus, calls: string[]): CardLibraryClient {
  return {
    status: async () => {
      calls.push('status');
      return st;
    },
    query: async () => ({ qid: 0, cancelled: true, total: 0, offset: 0, hits: [], tookMs: 0 }),
    page: async () => ({ qid: 0, cancelled: true, total: 0, offset: 0, hits: [], tookMs: 0 }),
    card: async () => ({ json: null }),
    remove: async () => {},
    rebuild: async () => {},
    pause: async () => {},
    add: async (kind) => {
      calls.push(`add ${kind}`);
      return { added: 1, errors: [] };
    },
    download: async () => ({ started: false }),
    cancelDownload: async () => {},
    exportPack: async () => {
      calls.push('exportPack');
      return { started: true };
    },
    cancelExport: async () => {
      calls.push('cancelExport');
    },
    downloadPack: async () => {
      calls.push('downloadPack');
      return { started: true };
    },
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

describe('card pack offer', () => {
  it('decides: no link or not loaded means skip; a pack already in means answered', () => {
    expect(cardPackOfferDecision({ answered: false, status: null })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: status({ builtInPack: undefined }) })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: status({ ready: false }) })).toBe('skip');
    expect(cardPackOfferDecision({ answered: true, status: status() })).toBe('skip');
    expect(cardPackOfferDecision({ answered: false, status: status({ sources: [packSource('done')] }) })).toBe('mark-answered');
    expect(cardPackOfferDecision({ answered: false, status: status() })).toBe('ask');
  });

  it('with no link built in, never prompts and never starts the library', async () => {
    const { d, calls, prompts } = deps(status(), true, { hasLink: false });
    expect(await runCardPackOffer(d)).toBe('not-asked');
    expect(prompts).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(settings.get('cardPackOfferAnswered')).toBe(false);
  });

  it('with a link the service does not confirm, does not prompt', async () => {
    const { d, prompts } = deps(status({ builtInPack: undefined }), true);
    expect(await runCardPackOffer(d)).toBe('not-asked');
    expect(prompts).toHaveLength(0);
  });

  it('asks once; Download starts the pack download', async () => {
    const { d, calls, prompts, toasts } = deps(status(), true);
    expect(await runCardPackOffer(d)).toBe('downloading');
    expect(prompts).toEqual([cardPackOfferText(PACK)]);
    expect(prompts[0]!.message).toContain('912,345 cards');
    expect(calls).toContain('downloadPack');
    expect(toasts[0]).toMatch(/Downloading the card library/);
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
    // Never again.
    const again = deps(status(), true);
    expect(await runCardPackOffer(again.d)).toBe('not-asked');
    expect(again.prompts).toHaveLength(0);
  });

  it('Not now is remembered too', async () => {
    const { d, calls } = deps(status(), false);
    expect(await runCardPackOffer(d)).toBe('not-now');
    expect(calls).not.toContain('downloadPack');
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
  });

  it('a pack already in the library is recorded as answered without asking', async () => {
    const { d, prompts } = deps(status({ sources: [packSource('done')] }), true);
    expect(await runCardPackOffer(d)).toBe('not-asked');
    expect(prompts).toHaveLength(0);
    expect(settings.get('cardPackOfferAnswered')).toBe(true);
  });
});

describe('Sources tab: library pack rows', () => {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('hides the shared library row when the build has no link', async () => {
    const calls: string[] = [];
    const s = mountCardLibrarySources({ client: async () => fakeClient(status({ builtInPack: undefined, unique: 2 }), calls) });
    document.body.append(s.el);
    await settle();
    expect(s.el.querySelector<HTMLElement>('.pmd-card-library-shared')!.hidden).toBe(true);
    expect(s.el.querySelector('.pmd-card-library-shared-download')).toBeNull();
    // Export and Import are always there.
    s.el.querySelector<HTMLButtonElement>('.pmd-card-library-import')!.click();
    s.el.querySelector<HTMLButtonElement>('.pmd-card-library-export')!.click();
    await settle();
    expect(calls).toContain('add pack');
    expect(calls).toContain('exportPack');
    s.destroy();
  });

  it('shows the shared library row with Download when the build links to a pack', async () => {
    const calls: string[] = [];
    const s = mountCardLibrarySources({ client: async () => fakeClient(status(), calls) });
    document.body.append(s.el);
    await settle();
    const row = s.el.querySelector<HTMLElement>('.pmd-card-library-shared')!;
    expect(row.hidden).toBe(false);
    expect(row.textContent).toContain('Shared card library');
    expect(row.textContent).toContain('912,345 cards');
    row.querySelector<HTMLButtonElement>('.pmd-card-library-shared-download')!.click();
    await settle();
    expect(calls).toContain('downloadPack');
    // Export is off with nothing to export.
    expect(s.el.querySelector<HTMLButtonElement>('.pmd-card-library-export')!.disabled).toBe(true);
    s.destroy();
  });

  it('shows export progress with Cancel', async () => {
    const calls: string[] = [];
    const st = status({
      unique: 5,
      export: { state: 'running', files: 4, filesDone: 1, cards: 10, skipped: 0, bytes: 100, fileName: 'library.cmpack', tookMs: 5 },
    });
    const s = mountCardLibrarySources({ client: async () => fakeClient(st, calls) });
    document.body.append(s.el);
    await settle();
    const row = s.el.querySelector<HTMLElement>('.pmd-card-library-pack')!;
    expect(row.textContent).toContain('Exporting library.cmpack: 1 of 4 files');
    row.querySelector<HTMLButtonElement>('.pmd-card-library-export-cancel')!.click();
    await settle();
    expect(calls).toContain('cancelExport');
    s.destroy();
  });
});
