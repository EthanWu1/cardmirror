/**
 * parseNative skips the deep repair passes when a one-walk pre-scan says
 * they can't change anything. The result must equal the full, unconditional
 * chain on every kind of repair, and a clean doc must not run the deep
 * passes at all.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { parseNative } from '../../src/native/index.js';
import { stampMissingHeadingIds, dedupeHeadingIds } from '../../src/schema/ids.js';
import {
  splitInCardAnalytics,
  flattenNestedZones,
  healAnalyticUnits,
  healCards,
  healTables,
  dropEmptyZones,
  stripImageVisualMarks,
} from '../../src/schema/migrate.js';
import { normalizeReadingMarkers } from '../../src/schema/reading-marker.js';

// Wrap the deep passes so the tests can see whether the loader called them.
// They still run the real code.
vi.mock('../../src/schema/ids.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/schema/ids.js')>();
  return {
    ...real,
    stampMissingHeadingIds: vi.fn(real.stampMissingHeadingIds),
    dedupeHeadingIds: vi.fn(real.dedupeHeadingIds),
  };
});
vi.mock('../../src/schema/migrate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/schema/migrate.js')>();
  return {
    ...real,
    healTables: vi.fn(real.healTables),
    stripImageVisualMarks: vi.fn(real.stripImageVisualMarks),
  };
});
vi.mock('../../src/schema/reading-marker.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/schema/reading-marker.js')>();
  return { ...real, normalizeReadingMarkers: vi.fn(real.normalizeReadingMarkers) };
});

/** The chain as it was before the pre-scan: every pass, always. */
function fullChain(json: unknown): PMNode {
  return normalizeReadingMarkers(
    stripImageVisualMarks(
      dropEmptyZones(
        healTables(
          healCards(
            healAnalyticUnits(
              flattenNestedZones(
                splitInCardAnalytics(dedupeHeadingIds(stampMissingHeadingIds(schema.nodeFromJSON(json)))),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function bytesFor(docJson: unknown): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ format: 'cardmirror-doc', formatVersion: 1, createdBy: '', createdAt: '', doc: docJson }),
  );
}

/** Deterministic ids so re-minted headings compare equal across the two runs. */
function seqIds(): void {
  let n = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-4000-8000-${(++n).toString().padStart(12, '0')}` as `${string}-${string}-${string}-${string}-${string}`,
  );
}

function expectSame(docJson: unknown): void {
  seqIds();
  const expected = fullChain(docJson).toJSON();
  vi.restoreAllMocks();
  seqIds();
  const got = parseNative(bytesFor(docJson)).doc.toJSON();
  vi.restoreAllMocks();
  expect(got).toEqual(expected);
}

const t = (text: string, marks: unknown[] = []) => ({ type: 'text', text, marks });
const tag = (id: string | null, text = 'tag') => ({ type: 'tag', attrs: { id }, content: [t(text)] });
const body = (...content: unknown[]) => ({ type: 'card_body', content });
const card = (id: string | null, ...rest: unknown[]) => ({ type: 'card', content: [tag(id), ...rest] });
const doc = (...content: unknown[]) => ({ type: 'doc', content });

describe('load pre-scan gives the same doc as the full repair chain', () => {
  afterEach(() => vi.restoreAllMocks());

  it('clean doc (no pass needed)', () => {
    expectSame(doc({ type: 'pocket', attrs: { id: 'p' }, content: [t('P')] }, card('a', body(t('x')))));
  });

  it('missing heading id', () => {
    expectSame(doc(card(null, body(t('x'))), card('b')));
  });

  it('duplicate heading ids, including inside a zone', () => {
    expectSame(
      doc(
        { type: 'block', attrs: { id: 'dup' }, content: [t('B')] },
        card('dup'),
        { type: 'transclusion_ref', content: [card('dup'), card('z')] },
      ),
    );
  });

  it('empty table and empty cell (in a card and at the root)', () => {
    expectSame(
      doc(
        { type: 'table', content: [] },
        card('a', {
          type: 'table',
          content: [{ type: 'table_row', content: [{ type: 'table_cell', content: [] }, { type: 'table_header', content: [] }] }],
        }),
      ),
    );
  });

  it('image with visual marks', () => {
    expectSame(
      doc(
        card(
          'a',
          body(t('x'), {
            type: 'image',
            attrs: { src: 'data:image/png;base64,AAAA' },
            marks: [{ type: 'underline_mark' }, { type: 'highlight', attrs: { color: 'cyan' } }],
          }),
        ),
      ),
    );
  });

  it('legacy red marker text and a mangled role-bearing run', () => {
    expectSame(
      doc(
        card(
          'a',
          body(t('Marked 3:07', [{ type: 'font_color', attrs: { color: 'FF0000' } }])),
          body(t('Marked 3:0x typed', [{ type: 'font_color', attrs: { color: 'FF0000', role: 'marker' } }])),
          body(t('blue', [{ type: 'font_color', attrs: { color: '0000FF' } }])),
        ),
      ),
    );
  });

  it('everything at once, with a nested zone and an in-card analytic', () => {
    expectSame(
      doc(
        card(null, body(t('a')), { type: 'analytic', attrs: { id: 'an' }, content: [t('an')] }, body(t('b'))),
        {
          type: 'transclusion_ref',
          content: [{ type: 'transclusion_ref', content: [card('dup')] }, card('dup'), { type: 'table', content: [] }],
        },
        { type: 'transclusion_ref', content: [] },
        card('m', body(t('Marked 9:59', [{ type: 'font_color', attrs: { color: 'ff0000' } }]))),
      ),
    );
  });
});

describe('load pre-scan skips deep passes that have nothing to do', () => {
  const deep = {
    stampMissingHeadingIds,
    dedupeHeadingIds,
    healTables,
    stripImageVisualMarks,
    normalizeReadingMarkers,
  } as const;
  const calls = (): Record<keyof typeof deep, number> =>
    Object.fromEntries(
      Object.entries(deep).map(([k, fn]) => [k, vi.mocked(fn).mock.calls.length]),
    ) as Record<keyof typeof deep, number>;

  beforeEach(() => {
    for (const fn of Object.values(deep)) vi.mocked(fn).mockClear();
  });

  it('a clean doc runs none of them', () => {
    parseNative(
      bytesFor(
        doc(
          { type: 'pocket', attrs: { id: 'p' }, content: [t('P')] },
          card('a', body(t('x', [{ type: 'font_color', attrs: { color: '0000FF' } }]))),
          card('b', { type: 'table', content: [{ type: 'table_row', content: [{ type: 'table_cell', content: [{ type: 'paragraph' }] }] }] }),
        ),
      ),
    );
    expect(calls()).toEqual({
      stampMissingHeadingIds: 0,
      dedupeHeadingIds: 0,
      healTables: 0,
      stripImageVisualMarks: 0,
      normalizeReadingMarkers: 0,
    });
  });

  it('each pass still runs when its repair is needed', () => {
    parseNative(bytesFor(doc(card('a'), card('a'))));
    expect(calls()).toMatchObject({ stampMissingHeadingIds: 1, dedupeHeadingIds: 1, healTables: 0 });
    parseNative(bytesFor(doc(card('a', { type: 'table', content: [] }))));
    expect(calls()).toMatchObject({ healTables: 1, stripImageVisualMarks: 0 });
    parseNative(
      bytesFor(doc(card('a', body(t('Marked 1:00', [{ type: 'font_color', attrs: { color: 'FF0000' } }]))))),
    );
    expect(calls()).toMatchObject({ normalizeReadingMarkers: 1, stripImageVisualMarks: 0 });
  });
});
