/**
 * Save / open timing for a large synthetic doc. Skipped by default; run with
 *   CM_PERF=1 npx vitest run tests/native/save-open-perf.test.ts
 * Prints medians; asserts nothing about speed (machines differ).
 */
import { describe, it, expect } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { buildNativeEnvelope, parseNative } from '../../src/native/index.js';
import { largeDebateDoc } from '../editor/_large-doc-fixture.js';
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
import { repairLoadedDoc } from '../../src/native/index.js';

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Prefix the third child (a card_body) of the card at top-level index i,
 *  the way a keystroke would: a new card, every other top-level node shared. */
function editCard(doc: PMNode, i: number, word: string): PMNode {
  const card = doc.child(i);
  const body = card.child(2);
  const newBody = body.type.create(body.attrs, schema.text(`${word} ${body.textContent}`));
  const newCard = card.copy(card.content.replaceChild(2, newBody));
  return doc.copy(doc.content.replaceChild(i, newCard));
}

const RUN = !!process.env['CM_PERF'];

describe.skipIf(!RUN)('save/open perf (3,000 cards)', () => {
  const doc = largeDebateDoc({ pockets: 4, hatsPerPocket: 5, blocksPerHat: 10, cardsPerBlock: 15 });
  let cardIdx = -1;
  doc.forEach((c, _o, i) => {
    if (cardIdx < 0 && c.type.name === 'card' && i > 1000) cardIdx = i;
  });

  it('save: envelope build, cold and after one-card edits', () => {
    const t0 = performance.now();
    const bytes = buildNativeEnvelope(doc, {});
    const cold = performance.now() - t0;
    const warm: number[] = [];
    let d = doc;
    for (let r = 0; r < 7; r++) {
      d = editCard(d, cardIdx, `w${r}`);
      const t = performance.now();
      buildNativeEnvelope(d, {});
      warm.push(performance.now() - t);
    }
    console.log(
      `[perf] save envelope: ${(bytes.length / 1e6).toFixed(1)} MB, cold ${cold.toFixed(0)} ms, after one-card edit median ${median(warm).toFixed(1)} ms`,
    );
    expect(bytes.length).toBeGreaterThan(0);
  });

  it('open: parseNative of plaintext bytes', () => {
    const bytes = buildNativeEnvelope(doc, {});
    const times: number[] = [];
    for (let r = 0; r < 5; r++) {
      const t = performance.now();
      parseNative(bytes);
      times.push(performance.now() - t);
    }
    const base: number[] = [];
    const check: number[] = [];
    for (let r = 0; r < 5; r++) {
      const t = performance.now();
      const d = schema.nodeFromJSON(JSON.parse(new TextDecoder().decode(bytes)).doc);
      const t1 = performance.now();
      d.check();
      base.push(t1 - t);
      check.push(performance.now() - t1);
    }
    console.log(
      `[perf] open parseNative median ${median(times).toFixed(0)} ms (decode+parse+nodeFromJSON ${median(base).toFixed(0)}, check ${median(check).toFixed(0)})`,
    );
    // The repair passes alone, on an already-built doc: the old
    // unconditional chain vs today's parseNative chain (via a fresh parse
    // minus the base cost is too noisy, so time the chains directly).
    const raw = schema.nodeFromJSON(JSON.parse(new TextDecoder().decode(bytes)).doc);
    const full: number[] = [];
    for (let r = 0; r < 9; r++) {
      const t = performance.now();
      normalizeReadingMarkers(
        stripImageVisualMarks(
          dropEmptyZones(
            healTables(
              healCards(
                healAnalyticUnits(
                  flattenNestedZones(splitInCardAnalytics(dedupeHeadingIds(stampMissingHeadingIds(raw)))),
                ),
              ),
            ),
          ),
        ),
      );
      full.push(performance.now() - t);
    }
    const scanned: number[] = [];
    for (let r = 0; r < 9; r++) {
      const t = performance.now();
      repairLoadedDoc(raw);
      scanned.push(performance.now() - t);
    }
    console.log(
      `[perf] repair passes: unconditional median ${median(full).toFixed(1)} ms, with pre-scan ${median(scanned).toFixed(1)} ms`,
    );
  });
});
