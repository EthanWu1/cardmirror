/**
 * Speech-doc outline -> Flow seeds.
 *
 * Pure helpers over a document's headings (pocket / hat / block / tag /
 * analytic, see headings.ts):
 *   - constructiveSeeds: fill one speech column from the doc's headings
 *     (hats and blocks bold, tags and analytics plain).
 *   - positionSheets: one sheet per position (each hat, or each pocket when
 *     the doc has no hats), its tags / analytics as new arguments.
 *   - headingAt: the heading the cursor sits under (names a new sheet).
 * Every seed keeps the heading's stable id, so filling twice does not
 * duplicate what is already on the flow.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { collectHeadings } from '../headings.js';
import type { FlowSide } from './flow-types.js';

export interface OutlineItem {
  type: string;
  text: string;
  level: number;
  id: string | null;
  pos: number;
}

export interface FlowSeed {
  text: string;
  bold?: boolean;
  sourceHeadingId?: string;
}

export interface PositionSheet {
  title: string;
  /** Side read from the heading or its pocket ("1NC", "Neg"...), if any. */
  side: FlowSide | null;
  entries: FlowSeed[];
}

const LEVEL: Record<string, number> = { pocket: 1, hat: 2, block: 3, tag: 4, analytic: 4 };

export function outlineOf(doc: PMNode): OutlineItem[] {
  return collectHeadings(doc, { skipCite: true })
    .filter((h) => !h.windowed)
    .map((h) => ({ type: h.type, text: cleanText(h.text), level: h.level, id: h.id, pos: h.pos }));
}

export function cleanText(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function seed(item: OutlineItem, bold: boolean): FlowSeed {
  const out: FlowSeed = { text: item.text };
  if (bold) out.bold = true;
  if (item.id) out.sourceHeadingId = item.id;
  return out;
}

/** One speech column from the doc: pockets are the speech's name and are
 *  skipped; hats and blocks become bold separators; tags and analytics
 *  become plain arguments. */
export function constructiveSeeds(items: readonly OutlineItem[]): FlowSeed[] {
  const out: FlowSeed[] = [];
  for (const item of items) {
    if (!item.text || item.type === 'pocket') continue;
    if (item.type === 'hat' || item.type === 'block') out.push(seed(item, true));
    else if (item.type === 'tag' || item.type === 'analytic') out.push(seed(item, false));
  }
  return out;
}

/** Side named by a heading's text: 1NC / Neg / Block / NR read as neg,
 *  1AC / Aff / AR as aff. */
export function sideFromText(text: string): FlowSide | null {
  const t = ` ${String(text ?? '').toLowerCase()} `;
  if (/[^a-z0-9](1nc|2nc|nc|neg|negative|block|1nr|2nr|nr)[^a-z0-9]/.test(t)) return 'neg';
  if (/[^a-z0-9](1ac|2ac|ac|aff|affirmative|1ar|2ar|ar)[^a-z0-9]/.test(t)) return 'aff';
  return null;
}

/**
 * Positions as sheets. The sheet boundary is the hat when the doc has hats,
 * else the pocket, else the block. Headings below the boundary become new
 * arguments (blocks / hats bold, tags / analytics plain); headings above it
 * only set the side. Content before the first boundary goes to a sheet
 * named `fallbackTitle`.
 */
export function positionSheets(items: readonly OutlineItem[], fallbackTitle: string): PositionSheet[] {
  const boundary = items.some((i) => i.type === 'hat')
    ? 'hat'
    : items.some((i) => i.type === 'pocket')
      ? 'pocket'
      : items.some((i) => i.type === 'block')
        ? 'block'
        : null;
  const boundaryLevel = boundary ? LEVEL[boundary]! : 0;
  const sheets: PositionSheet[] = [];
  let pocketText = '';
  let current: PositionSheet | null = null;
  for (const item of items) {
    if (item.type === 'pocket') pocketText = item.text;
    if (boundary && item.type === boundary) {
      current = {
        title: item.text || 'Untitled',
        side: sideFromText(item.text) ?? (item.type === 'pocket' ? null : sideFromText(pocketText)),
        entries: [],
      };
      sheets.push(current);
      continue;
    }
    if (item.level <= boundaryLevel || !item.text) continue;
    if (!current) {
      current = { title: fallbackTitle || 'Positions', side: sideFromText(pocketText), entries: [] };
      sheets.push(current);
    }
    current.entries.push(seed(item, item.level < 4));
  }
  return sheets.filter((s) => s.entries.length > 0 || s.title !== 'Untitled');
}

/** The heading the position `pos` sits under: the nearest pocket / hat /
 *  block before it, else the nearest heading of any kind. Its side comes
 *  from the heading or its pocket. */
export function headingAt(items: readonly OutlineItem[], pos: number): { text: string; side: FlowSide | null; id: string | null } | null {
  let nearest: OutlineItem | null = null;
  let nearestSection: OutlineItem | null = null;
  let pocket = '';
  let pocketAtSection = '';
  for (const item of items) {
    if (item.pos > pos) break;
    if (item.type === 'pocket') pocket = item.text;
    if (!item.text) continue;
    nearest = item;
    if (item.level <= 3) {
      nearestSection = item;
      pocketAtSection = pocket;
    }
  }
  const pick = nearestSection ?? nearest;
  if (!pick) return null;
  const side = sideFromText(pick.text) ?? sideFromText(pick === nearestSection ? pocketAtSection : pocket);
  return { text: pick.text, side, id: pick.id };
}
