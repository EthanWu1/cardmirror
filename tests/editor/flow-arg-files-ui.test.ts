// @vitest-environment jsdom
/**
 * Flow "From your files" in the argument popover, against a fake evidence
 * index client (invented rows only): when the lookup runs, what the chip
 * and list show, keys, and the no-service / empty-index / superseded cases.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { configureArgHints, useArgLibrary, HINT_DELAY_MS } from '../../src/editor/flow/flow-arg-hints.js';
import { setArgFileOpener, setFileLookupSourceForTests } from '../../src/editor/flow/flow-arg-files.js';
import type { EvidenceIndexClient } from '../../src/editor/evidence-search-client.js';
import type { EvidenceHeadingHit, EvidenceHeadingsParams, EvidenceHeadingsResult } from '../../src/editor/evidence-headings-protocol.js';
import type { EvidenceRowKind } from '../../src/editor/file-search.js';

const LIMITS: ArgPattern = {
  id: 't-limits',
  name: 'Limits',
  family: 'topicality',
  side: 'neg',
  summary: 'Their interp explodes the topic.',
  sheetHints: ['t', 'topicality'],
  triggers: ['limits', 'explodes the topic', 'unlimited topic'],
  examples: ['limits - their interp explodes the topic, infinite affs'],
  answers: [
    { text: 'Our interp adds only a few predictable affs.', short: 'few affs, predictable' },
    { text: 'Over-limiting kills aff ground.', short: 'overlimits' },
  ],
};

const ROWS: Array<[EvidenceRowKind, string, string]> = [
  ['block', 'AT: Limits', 'T Answers'],
  ['block', 'Limits - 1NC', 'T Shells'],
  ['tag', 'Limits are key to clash - a smaller topic means deeper research', 'T Shells'],
  ['block', '2AC - Politics DA', 'Politics Answers'],
  ['block', 'Politics DA - 1NC', 'Politics'],
];

function hit(i: number, query: number): EvidenceHeadingHit {
  const [kind, text, fileName] = ROWS[i]!;
  return {
    kind,
    text,
    label: text,
    fileName,
    filePath: `/fake/${fileName}.docx`,
    relPath: `${fileName}.docx`,
    anchor: { quote: text, prefix: '', suffix: '', approxPos: i * 10 },
    from: i * 10,
    to: i * 10 + text.length,
    query,
  };
}

interface Fake {
  client: EvidenceIndexClient;
  calls: EvidenceHeadingsParams[];
  /** Resolve held requests (when `hold` is on). */
  release(): void;
  hold: boolean;
  rows: number;
}

function fakeClient(): Fake {
  const held: Array<() => void> = [];
  const fake: Fake = {
    calls: [],
    hold: false,
    rows: 5,
    release: () => held.splice(0).forEach((f) => f()),
    client: null as unknown as EvidenceIndexClient,
  };
  const answer = (params: EvidenceHeadingsParams): EvidenceHeadingsResult => {
    const hits: EvidenceHeadingHit[] = [];
    params.queries.forEach((q, qi) => {
      const tokens = q.toLowerCase().split(/\s+/);
      ROWS.forEach(([, text], i) => {
        if (tokens.every((t) => text.toLowerCase().includes(t)) && !hits.some((h) => h.text === text)) hits.push(hit(i, qi));
      });
    });
    return { qid: params.qid, cancelled: false, hits: fake.rows ? hits : [], rows: fake.rows, tookMs: 1 };
  };
  fake.client = {
    headings: (params: EvidenceHeadingsParams) => {
      fake.calls.push(params);
      if (!fake.hold) return Promise.resolve(answer(params));
      return new Promise<EvidenceHeadingsResult>((resolve) => held.push(() => resolve(answer(params))));
    },
    onChanged: () => () => {},
    onStatus: () => () => {},
  } as unknown as EvidenceIndexClient;
  return fake;
}

let ws: FlowWorkspace | null = null;
let mount: HTMLElement;

function open(rows: string[][]): FlowWorkspace {
  mount = document.createElement('div');
  document.body.appendChild(mount);
  const round = createRound({ format: 'policy' });
  const sheet = round.flows[1]!; // a Neg sheet: 1NC, 2AC, Block...
  sheet.title = 'Off case';
  sheet.rows = rows.map((row, r) => sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })));
  round.flows = [sheet];
  ws = createFlowWorkspace({ mount, round, onChange: vi.fn() });
  return ws;
}

const sink = () => mount.querySelector<HTMLElement>('.cm-flow-sink')!;
const chip = () => mount.querySelector<HTMLElement>('.cm-flow-arghint');
const pop = () => document.querySelector<HTMLElement>('.cm-flow-argpop');
const list = () => pop()!.querySelector<HTMLElement>('[role="listbox"]')!;
const key = (target: HTMLElement, k: string, mods: KeyboardEventInit = {}): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
};
const rest = (): void => {
  vi.advanceTimersByTime(HINT_DELAY_MS + 20);
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function cells(): string[] {
  const out: string[] = [];
  ws!.getRound().flows[0]!.rows.forEach((row, r) => row.forEach((cell, c) => cell.text && out.push(`${r},${c}:${cell.text}`)));
  return out;
}

let fake: Fake;

beforeAll(() => useArgLibrary([LIMITS]));
afterAll(() => {
  useArgLibrary(null);
  setFileLookupSourceForTests(null);
  setArgFileOpener(null);
});

beforeEach(() => {
  vi.useFakeTimers();
  configureArgHints({ enabled: true, fullText: false });
  fake = fakeClient();
  setFileLookupSourceForTests(() => Promise.resolve(fake.client));
});

afterEach(() => {
  ws?.destroy();
  ws = null;
  mount?.remove();
  document.querySelectorAll('.cm-flow-argpop').forEach((n) => n.remove());
  vi.useRealTimers();
  setArgFileOpener(null);
});

describe('From your files', () => {
  it('asks only after the rest delay, shows library answers at once and files when they come', async () => {
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    await flush();
    expect(fake.calls).toHaveLength(0);
    fake.hold = true;
    rest();
    await flush();
    expect(fake.calls).toHaveLength(1);
    expect(chip()!.textContent).toBe('Limits2 answers');
    key(sink(), ' ', { ctrlKey: true });
    expect(pop()!.querySelectorAll('[role="option"]')).toHaveLength(2);
    fake.release();
    await flush();
    expect(chip()!.textContent).toBe('Limits2 answers+1 in files');
    const items = pop()!.querySelectorAll('[role="option"]');
    expect(items).toHaveLength(3);
    expect(pop()!.querySelector('.cm-flow-argpop-section')!.textContent).toBe('From your files');
    expect(items[2]!.textContent).toContain('AT: Limits');
    expect(items[2]!.textContent).toContain('T Answers');
    // The neg's own shell and its card are not answers to the neg's limits.
    expect(pop()!.textContent).not.toContain('Limits - 1NC');
    expect(pop()!.textContent).not.toContain('smaller topic');
    // Number 3 continues the list: inserts the block heading as an answer.
    key(list(), '3');
    expect(cells()).toEqual(['0,0:Limits - their interp explodes the topic', '0,1:AT: Limits']);
  });

  it('no library match: a chip only for sure file answers', async () => {
    open([['Politics DA'], ['Warming causes extinction']]);
    sink().focus();
    rest();
    await flush();
    expect(chip()!.hidden).toBe(false);
    expect(chip()!.textContent).toBe('1 block in your files');
    key(sink(), ' ', { ctrlKey: true });
    expect(pop()!.querySelector('.cm-flow-argpop-title')!.textContent).toBe('From your files');
    expect(pop()!.querySelector('.cm-flow-argpop-section')).toBeNull();
    key(list(), 'Enter');
    expect(cells()).toEqual(['0,0:Politics DA', '0,1:2AC - Politics DA', '1,0:Warming causes extinction']);
    // An entry with nothing in the files: no chip.
    key(sink(), 'ArrowDown');
    rest();
    await flush();
    expect(chip()!.hidden).toBe(true);
  });

  it('Ctrl+Enter opens the block in the document', async () => {
    const opened = vi.fn();
    setArgFileOpener(opened);
    open([['Politics DA']]);
    sink().focus();
    rest();
    await flush();
    key(sink(), ' ', { ctrlKey: true });
    expect(pop()!.querySelector('.cm-flow-argpop-open')).not.toBeNull();
    expect(pop()!.querySelector('.cm-flow-argpop-foot')!.textContent).toContain('Ctrl+Enter opens it in the document');
    key(list(), 'Enter', { ctrlKey: true });
    expect(opened).toHaveBeenCalledWith('/fake/Politics Answers.docx', 'Politics Answers', expect.objectContaining({ quote: '2AC - Politics DA' }));
    expect(pop()).toBeNull();
    expect(cells()).toEqual(['0,0:Politics DA']);
  });

  it('never while editing, and a moved cursor drops the old answer', async () => {
    open([['Politics DA'], ['Limits - their interp explodes the topic']]);
    sink().focus();
    key(sink(), 'F2');
    rest();
    await flush();
    expect(fake.calls).toHaveLength(0);
    key(document.activeElement as HTMLElement, 'Escape');
    fake.hold = true;
    rest();
    await flush();
    expect(fake.calls).toHaveLength(1);
    key(sink(), 'ArrowDown'); // superseded before the answer came
    fake.release();
    await flush();
    expect(chip() === null || chip()!.hidden).toBe(true);
    // The service was told to drop it (a newer qid with no queries).
    expect(fake.calls[1]).toMatchObject({ queries: [], limit: 0 });
    rest();
    await flush();
    fake.release();
    await flush();
    expect(chip()!.textContent).toBe('Limits2 answers+1 in files');
  });

  it('no service (web, Lite, no search folders): no work at all', async () => {
    setFileLookupSourceForTests(() => null);
    open([['Politics DA']]);
    sink().focus();
    rest();
    await flush();
    expect(fake.calls).toHaveLength(0);
    expect(chip() === null || chip()!.hidden).toBe(true);
  });

  it('an empty index: one request learns it, later entries send none', async () => {
    fake.rows = 0;
    open([['Politics DA'], ['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    await flush();
    expect(fake.calls).toHaveLength(1);
    key(sink(), 'ArrowDown');
    rest();
    await flush();
    expect(fake.calls).toHaveLength(1);
    expect(chip()!.textContent).toBe('Limits2 answers');
  });
});
