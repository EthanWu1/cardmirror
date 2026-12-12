/**
 * The incremental save (cached per-unit JSON bytes + cached check()) must
 * write exactly the bytes the whole-doc path wrote:
 * `JSON.stringify({ format, formatVersion, createdBy, createdAt, doc: doc.toJSON(), threads?, docId? })`,
 * and must only serialize the nodes an edit replaced.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { Node as PMNodeClass, type Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import {
  buildNativeEnvelope,
  setSaveHealListener,
  type SerializeNativeOptions,
  type SaveHealReport,
} from '../../src/native/index.js';
import type { Thread } from '../../src/editor/comments-plugin.js';

const { nodes } = schema;

/** The whole-doc envelope, byte for byte. */
function referenceEnvelope(doc: PMNode, opts: SerializeNativeOptions, createdAt: string): string {
  const file: Record<string, unknown> = {
    format: 'cardmirror-doc',
    formatVersion: 1,
    createdBy: opts.appVersion ?? 'CardMirror',
    createdAt,
    doc: doc.toJSON(),
  };
  if (opts.threads && opts.threads.length > 0) file['threads'] = [...opts.threads];
  if (opts.docId) file['docId'] = opts.docId;
  return JSON.stringify(file);
}

function expectSameAsReference(doc: PMNode, opts: SerializeNativeOptions = {}): void {
  const bytes = buildNativeEnvelope(doc, opts);
  const text = new TextDecoder().decode(bytes);
  const createdAt = (JSON.parse(text) as { createdAt: string }).createdAt;
  const expected = referenceEnvelope(doc, opts, createdAt);
  expect(text).toBe(expected);
  expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode(expected)));
}

const t = (text: string, marks: Record<string, unknown>[] = []) => ({ type: 'text', text, marks });
const card = (tag: string, extra: unknown[] = []) => ({
  type: 'card',
  content: [
    { type: 'tag', attrs: { id: `id-${tag}` }, content: [t(tag)] },
    { type: 'cite_paragraph', content: [t('Author 24', [{ type: 'cite_mark' }]), t(', a title')] },
    ...extra,
  ],
});

function variedDoc(): PMNode {
  const json = {
    type: 'doc',
    content: [
      { type: 'pocket', attrs: { id: 'p1' }, content: [t('Pocket “one” — 😀')] },
      { type: 'paragraph' }, // empty top-level paragraph
      { type: 'hat', attrs: { id: 'h1' }, content: [t('Hat')] },
      { type: 'block', attrs: { id: 'b1' }, content: [t('Block "quoted" \\ back\nslash sep')] },
      card('alpha', [
        {
          type: 'card_body',
          content: [
            t('plain '),
            t('under', [{ type: 'underline_mark' }]),
            t(' hi', [{ type: 'highlight', attrs: { color: 'cyan' } }]),
            { type: 'image', attrs: { src: 'data:image/png;base64,AAAA', width: 10, height: 20 } },
            { type: 'footnote', attrs: { content: [{ type: 'paragraph', content: [t('note')] }] } },
            { type: 'reading_marker', attrs: { time: '1:05' } },
          ],
        },
        { type: 'card_body' }, // empty body
      ]),
      {
        type: 'table',
        content: [
          {
            type: 'table_row',
            content: [
              { type: 'table_header', content: [{ type: 'paragraph', content: [t('H')] }] },
              { type: 'table_cell', attrs: { colspan: 2 }, content: [{ type: 'paragraph' }] },
            ],
          },
        ],
      },
      {
        type: 'analytic_unit',
        content: [{ type: 'analytic', content: [t('An analytic')] }],
      },
      { type: 'undertag', content: [t('undertag')] },
      {
        type: 'transclusion_ref',
        attrs: { source_heading_id: 'h1' },
        content: [card('zoned'), { type: 'paragraph', content: [t('in zone')] }],
      },
      { type: 'transclusion_ref' }, // empty zone
      { type: 'self_ref', attrs: { source_heading_id: 'b1' }, content: [card('mirrored')] },
    ],
  };
  const doc = schema.nodeFromJSON(json);
  doc.check();
  return doc;
}

function indexOfType(doc: PMNode, type: string, pred: (n: PMNode) => boolean = () => true): number {
  let idx = -1;
  doc.forEach((c, _o, i) => {
    if (idx < 0 && c.type.name === type && pred(c)) idx = i;
  });
  return idx;
}

/** A new tag on the top-level card at `idx`; every other top-level node is shared. */
function retag(doc: PMNode, idx: number, text: string): PMNode {
  const oldCard = doc.child(idx);
  const newTag = nodes['tag']!.create({ id: oldCard.child(0).attrs['id'] }, schema.text(text));
  return doc.copy(doc.content.replaceChild(idx, oldCard.copy(oldCard.content.replaceChild(0, newTag))));
}

describe('incremental save writes the same bytes as the whole-doc path', () => {
  afterEach(() => setSaveHealListener(null));

  it('varied doc: marks, attrs, tables, images, footnotes, zones, empty nodes', () => {
    expectSameAsReference(variedDoc());
  });

  it('with threads and docId in the envelope', () => {
    const threads = [
      { id: 'th1', comments: [{ id: 'c1', author: 'Tester', text: 'x "y"', ts: 1 }] },
    ] as unknown as Thread[];
    expectSameAsReference(variedDoc(), { threads, docId: 'doc-uuid-1', appVersion: 'CardMirror 9.9' });
    expectSameAsReference(variedDoc(), { threads: [] });
  });

  it('after edits that reuse cached nodes (save, edit one card, save again)', () => {
    const doc = variedDoc();
    expectSameAsReference(doc);
    const edited = retag(doc, indexOfType(doc, 'card'), 'edited tag');
    expectSameAsReference(edited);
    // Edit inside a zone: the zone is rebuilt, its untouched children reused.
    const zi = indexOfType(edited, 'transclusion_ref');
    const zone = edited.child(zi);
    const newPara = nodes['paragraph']!.create(null, schema.text('zone edited'));
    const edited2 = edited.copy(edited.content.replaceChild(zi, zone.copy(zone.content.replaceChild(1, newPara))));
    expectSameAsReference(edited2);
    // And the original doc again (all cached).
    expectSameAsReference(doc);
  });
});

describe('a save after a one-card edit serializes only that card', () => {
  it('unchanged top-level nodes are not run through toJSON again', () => {
    const cards = Array.from({ length: 50 }, (_, i) => card(`c${i}`, [{ type: 'card_body', content: [t(`body ${i}`)] }]));
    const doc = schema.nodeFromJSON({ type: 'doc', content: cards });
    buildNativeEnvelope(doc, {});
    const edited = retag(doc, 20, 'changed');
    const toJSON = vi.spyOn(PMNodeClass.prototype, 'toJSON');
    try {
      buildNativeEnvelope(edited, {});
      const cardCalls = toJSON.mock.contexts.filter((n) => (n as PMNode).type.name === 'card');
      expect(cardCalls).toHaveLength(1);
      expect(cardCalls[0]).toBe(edited.child(20));
    } finally {
      toJSON.mockRestore();
    }
  });
});

describe('cached check() still trips on new invalid structure', () => {
  afterEach(() => setSaveHealListener(null));

  function reports(doc: PMNode): SaveHealReport[] {
    const out: SaveHealReport[] = [];
    setSaveHealListener((r) => out.push(r));
    buildNativeEnvelope(doc, {});
    return out;
  }

  it('an invalid card added to an already-saved doc is caught', () => {
    const doc = variedDoc();
    expect(reports(doc)).toEqual([]);
    // A card with no tag is invalid content (`tag (…)*`).
    const bad = nodes['card']!.create(null, [nodes['card_body']!.create(null, schema.text('x'))]);
    const broken = doc.copy(doc.content.addToEnd(bad));
    const r = reports(broken);
    expect(r).toHaveLength(1);
    expect(r[0]!.error).toMatch(/Invalid content for node card/);
  });

  it('invalid content at the doc level is caught, with check()’s message', () => {
    const doc = variedDoc();
    reports(doc);
    const row = nodes['table_row']!.create(null, [
      nodes['table_cell']!.create(null, nodes['paragraph']!.create()),
    ]);
    const broken = doc.copy(doc.content.addToEnd(row));
    let expected = '';
    try {
      broken.check();
    } catch (e) {
      expected = (e as Error).message;
    }
    const r = reports(broken);
    expect(r).toHaveLength(1);
    expect(r[0]!.error).toBe(expected);
  });

  it('invalid content inside a zone is caught', () => {
    const doc = variedDoc();
    reports(doc);
    const zi = indexOfType(doc, 'transclusion_ref', (c) => c.childCount > 0);
    const zone = doc.child(zi);
    const badCard = nodes['card']!.create(null, [nodes['card_body']!.create()]);
    const broken = doc.copy(doc.content.replaceChild(zi, zone.copy(zone.content.addToEnd(badCard))));
    expect(reports(broken)).toHaveLength(1);
  });
});
