/**
 * A card body's preview as it will look once inserted, for the Cards tab
 * (your card library and Verba). Input is the marker text Verba stores and
 * the card library writes (`markedPreview`): ==highlight==, <u>underline</u>,
 * **bold**, blank lines between paragraphs. Output is built from text nodes
 * only, so card text can never become markup.
 */

import { parseVerbaBody } from './verba-cards.js';

/** Words shown in a card's preview. */
const PREVIEW_WORDS = 70;

/** The start of a card body with highlight, underline and bold kept.
 *  Null when the body has no text. */
interface MarkedRun {
  text: string;
  bold?: boolean;
  underline?: boolean;
  highlight?: boolean;
  pilcrow?: boolean;
}

/**
 * Runs as they should paint: the spaces between two marked words take the
 * marks both sides share (so a highlight or underline runs on across the
 * gap, as in Word, instead of stopping at every space), and neighbouring
 * runs with the same marks are joined into one.
 */
export function continuousRuns<R extends MarkedRun>(runs: readonly R[]): MarkedRun[] {
  const list: MarkedRun[] = runs.filter((r) => !r.pilcrow && r.text).map((r) => ({ text: r.text, bold: !!r.bold, underline: !!r.underline, highlight: !!r.highlight }));
  for (let i = 1; i < list.length - 1; i++) {
    const r = list[i]!;
    if (r.text.trim()) continue;
    const a = list[i - 1]!;
    const b = list[i + 1]!;
    r.highlight = r.highlight || (a.highlight! && b.highlight!);
    r.underline = r.underline || (a.underline! && b.underline!);
    r.bold = r.bold || (a.bold! && b.bold!);
  }
  const out: MarkedRun[] = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && last.bold === r.bold && last.underline === r.underline && last.highlight === r.highlight) last.text += r.text;
    else out.push({ ...r });
  }
  return out;
}

export function cardPreview(markdown: string): HTMLElement | null {
  const p = document.createElement('p');
  p.className = 'pmd-research-card-preview pmd-research-card-preview-marked';
  let left = PREVIEW_WORDS;
  outer: for (const para of parseVerbaBody(markdown)) {
    for (const run of continuousRuns(para)) {
      let text = '';
      for (const w of run.text.split(/(\s+)/)) {
        if (w.trim()) {
          if (left === 0) break;
          left--;
        }
        text += w;
      }
      if (text) {
        let node: Node = document.createTextNode(text);
        if (run.bold) {
          const b = document.createElement('strong');
          b.append(node);
          node = b;
        }
        if (run.underline) {
          const u = document.createElement('u');
          u.append(node);
          node = u;
        }
        if (run.highlight) {
          const m = document.createElement('mark');
          m.append(node);
          node = m;
        }
        p.append(node);
      }
      if (left === 0) {
        p.append(document.createTextNode('…'));
        break outer;
      }
    }
    p.append(document.createTextNode(' '));
  }
  return p.textContent?.trim() ? p : null;
}
