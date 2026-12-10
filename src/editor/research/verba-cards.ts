/**
 * A Verba card (tag, cite, body markdown) as a real CardMirror card.
 *
 * Verba writes card bodies as a small markdown (its docxImport.js and
 * docxBuilder.js):
 *   ==text==            highlight
 *   <u>text</u>         underline
 *   **<u>text</u>**     bold + underline (Verba's "Emphasis" style)
 *   **text**            bold
 *   ¶                   a paragraph mark in a condensed card
 *   blank line          a new paragraph
 * Markers nest (==<u>x</u>== is highlighted underline). They count only
 * as matched pairs, read the way Verba's own docxBuilder reads them; an
 * unmatched marker is ordinary text.
 *
 * Everything else is text. Any other HTML (<script>, <u onclick=…>,
 * <img …>, <PARAGRAPH>) stays as the literal characters, and nothing here
 * ever goes through an HTML parser: the card is built from schema text
 * nodes only.
 */

import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { settings } from '../settings.js';

export interface InlineRun {
  text: string;
  highlight: boolean;
  underline: boolean;
  bold: boolean;
  pilcrow: boolean;
}

interface State {
  highlight: boolean;
  underline: boolean;
  bold: boolean;
}

const BASE: State = { highlight: false, underline: false, bold: false };

// Verba's own token order (docxBuilder.js parseInlineMarkdown).
const TOKEN = /(==[\s\S]*?==)|(\*\*<u>[\s\S]*?<\/u>\*\*)|(\*\*[\s\S]*?\*\*)|(<u>[\s\S]*?<\/u>)|(¶)|([^<>=*¶]+|[<>=*])/g;

/** Control characters other than tab and newline go; text stays text. */
const clean = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

/** One paragraph of Verba markdown as runs of text with their formatting. */
export function parseVerbaInline(text: string, state: State = BASE, depth = 0): InlineRun[] {
  const runs: InlineRun[] = [];
  const push = (t: string, st: State, pilcrow = false): void => {
    if (!t) return;
    const last = runs[runs.length - 1];
    if (last && !pilcrow && !last.pilcrow && last.highlight === st.highlight && last.underline === st.underline && last.bold === st.bold) {
      last.text += t;
      return;
    }
    runs.push({ text: t, ...st, pilcrow });
  };
  // Deep nesting is not something Verba writes; past a few levels, text.
  if (depth > 6) {
    push(text, state);
    return runs;
  }
  const re = new RegExp(TOKEN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const [, hl, emph, bold, und, pil, plain] = m;
    const inner = (s: string, st: State): void => {
      for (const r of parseVerbaInline(s, st, depth + 1)) {
        if (r.pilcrow) runs.push(r);
        else push(r.text, r);
      }
    };
    if (hl !== undefined) inner(hl.slice(2, -2), { ...state, highlight: true });
    else if (emph !== undefined) inner(emph.slice(5, -6), { ...state, bold: true, underline: true });
    else if (bold !== undefined) inner(bold.slice(2, -2), { ...state, bold: true });
    else if (und !== undefined) inner(und.slice(3, -4), { ...state, underline: true });
    else if (pil !== undefined) push('¶', state, true);
    else if (plain !== undefined) push(plain, state);
  }
  return runs;
}

/** Verba body markdown → paragraphs of runs (blank lines split paragraphs). */
export function parseVerbaBody(markdown: string): InlineRun[][] {
  return clean(markdown)
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean)
    .map((p) => parseVerbaInline(p))
    .filter((runs) => runs.some((r) => r.text.trim()));
}

function marksFor(r: InlineRun): Mark[] {
  const marks: Mark[] = [];
  if (r.pilcrow) {
    marks.push(schema.marks['pilcrow_marker']!.create());
  } else if (r.underline && r.bold) {
    marks.push(schema.marks['emphasis_mark']!.create());
  } else if (r.underline) {
    marks.push(schema.marks['underline_mark']!.create());
  } else if (r.bold) {
    marks.push(schema.marks['bold']!.create());
  }
  if (r.highlight) marks.push(schema.marks['highlight']!.create({ color: settings.get('defaultHighlightColor') || 'yellow' }));
  return marks;
}

/** The cite paragraph: the cite mark on the short cite (the part before
 *  " [" or the first comma-free stretch), the rest plain. */
function citeParagraph(cite: string, shortCite: string): PMNode {
  const text = clean(cite).replace(/\s+/g, ' ').trim() || clean(shortCite).trim();
  if (!text) return schema.nodes['cite_paragraph']!.create();
  const mark = schema.marks['cite_mark']!.create();
  const bracket = text.indexOf('[');
  let end = bracket > 0 ? bracket : text.length;
  if (bracket <= 0 && shortCite && text.toLowerCase().startsWith(shortCite.trim().toLowerCase())) end = shortCite.trim().length;
  const head = text.slice(0, end).trimEnd();
  const rest = text.slice(head.length);
  const kids = [schema.text(head, [mark])];
  if (rest) kids.push(schema.text(rest));
  return schema.nodes['cite_paragraph']!.create(null, kids);
}

export interface VerbaCardInput {
  tag: string;
  cite: string;
  shortCite: string;
  bodyMarkdown: string;
}

/** The card node: tag, cite, then the body with its formatting. */
export function verbaCardNode(c: VerbaCardInput): PMNode {
  const tag = clean(c.tag).replace(/\s+/g, ' ').trim();
  const children: PMNode[] = [schema.nodes['tag']!.create({ id: newHeadingId() }, tag ? schema.text(tag) : null)];
  children.push(citeParagraph(c.cite, c.shortCite));
  for (const para of parseVerbaBody(c.bodyMarkdown)) {
    const kids = para.filter((r) => r.text).map((r) => schema.text(r.text, marksFor(r)));
    children.push(schema.nodes['card_body']!.create(null, kids));
  }
  return schema.nodes['card']!.createChecked(null, children);
}
