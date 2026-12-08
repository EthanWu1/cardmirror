/**
 * Large debate-file fixture for performance tests.
 *
 * Builds a realistic ~1000+ page document: pockets > hats > blocks >
 * cards (tag, cite line with a cite mark, several body paragraphs with
 * underline / emphasis / highlight runs). Deterministic (seeded), so
 * timings compare run to run. Card text comes from the benchmark sample
 * card, rotated so paragraphs are not all identical.
 *
 * Scale: a typical card is ~1/2 to 1 Word page; `largeDebateDoc()` with
 * the defaults gives 1,000 cards, ~550k words (~1,000+ pages).
 */
import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { SAMPLE_PARAS, CITE_RUNS } from '../../src/editor/benchmark-sample.js';

export interface LargeDocOptions {
  pockets?: number;
  hatsPerPocket?: number;
  blocksPerHat?: number;
  cardsPerBlock?: number;
}

let idSeq = 0;
function hid(): string {
  idSeq += 1;
  return `perf${idSeq.toString(36)}`;
}

function marksFor(code: string): Mark[] {
  const out: Mark[] = [];
  // Emphasis and underline exclude each other; emphasis is drawn underlined.
  if (code.includes('e')) out.push(schema.marks['emphasis_mark']!.create());
  else if (code.includes('u')) out.push(schema.marks['underline_mark']!.create());
  if (code.includes('h')) out.push(schema.marks['highlight']!.create({ color: 'cyan' }));
  if (code.includes('c')) out.push(schema.marks['cite_mark']!.create());
  return out;
}

function runs(runList: [string, string][]): PMNode[] {
  return runList.filter(([t]) => t.length > 0).map(([t, c]) => schema.text(t, marksFor(c)));
}

/** One card: tag, cite line, the three sample body paragraphs (rotated). */
export function makeCard(n: number): PMNode {
  const tag = schema.nodes['tag']!.create({ id: hid() }, schema.text(`Card ${n} — distributed generation localizes faults and prevents cascading failure`));
  const cite = schema.nodes['cite_paragraph']!.create(null, runs(CITE_RUNS));
  const bodies: PMNode[] = [];
  for (let i = 0; i < SAMPLE_PARAS.length; i++) {
    const para = SAMPLE_PARAS[(i + n) % SAMPLE_PARAS.length]!;
    bodies.push(schema.nodes['card_body']!.create(null, runs(para)));
  }
  return schema.nodes['card']!.create(null, [tag, cite, ...bodies]);
}

export function largeDebateDoc(opts: LargeDocOptions = {}): PMNode {
  const pockets = opts.pockets ?? 4;
  const hats = opts.hatsPerPocket ?? 5;
  const blocks = opts.blocksPerHat ?? 10;
  const cards = opts.cardsPerBlock ?? 5;
  const content: PMNode[] = [];
  let n = 0;
  for (let p = 0; p < pockets; p++) {
    content.push(schema.nodes['pocket']!.create({ id: hid() }, schema.text(`Pocket ${p + 1}`)));
    for (let h = 0; h < hats; h++) {
      content.push(schema.nodes['hat']!.create({ id: hid() }, schema.text(`Hat ${p + 1}.${h + 1}`)));
      for (let b = 0; b < blocks; b++) {
        content.push(schema.nodes['block']!.create({ id: hid() }, schema.text(`Block ${p + 1}.${h + 1}.${b + 1} — grid resilience`)));
        for (let c = 0; c < cards; c++) content.push(makeCard(n++));
      }
    }
  }
  return schema.nodes['doc']!.create(null, content);
}
