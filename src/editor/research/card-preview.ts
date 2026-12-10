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
export function cardPreview(markdown: string): HTMLElement | null {
  const p = document.createElement('p');
  p.className = 'pmd-research-card-preview pmd-research-card-preview-marked';
  let left = PREVIEW_WORDS;
  outer: for (const para of parseVerbaBody(markdown)) {
    for (const run of para) {
      if (run.pilcrow) continue;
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
