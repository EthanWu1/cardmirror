/**
 * Document positions for partner chat: "Share where I am" jump links and
 * "look at this card" references.
 *
 * A jump link stores a Loro text cursor (it follows the text through every
 * partner edit, exactly like a remote caret) plus a short snippet of the
 * text at the spot, used when the cursor's paragraph no longer exists.
 * A card reference stores the tag's stable heading id plus its title.
 */

import type { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { Cursor, LoroList, LoroMap, LoroMovableList, LoroText, type LoroDoc, type ContainerID } from 'loro-crdt';
import { loroSyncPluginKey } from 'loro-prosemirror';
import type { ChatAnchor, ChatCardRef } from './collab-chat.js';

const HEADING_TYPES = new Set(['pocket', 'hat', 'block', 'tag']);
const SNIPPET_LEN = 40;
const LABEL_LEN = 80;

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function fromB64(b64: string): Uint8Array | null {
  try {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function clip(text: string, n: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
}

function syncMapping(state: EditorState): Map<string, PMNode> | null {
  const s = loroSyncPluginKey.getState(state) as { mapping?: Map<string, PMNode> } | undefined;
  return s?.mapping instanceof Map ? s.mapping : null;
}

/** The nearest heading (pocket/hat/block/tag) at or before `pos`. */
export function headingLabelAt(doc: PMNode, pos: number): string {
  let label = '';
  doc.descendants((node, at) => {
    if (at > pos) return false;
    if (HEADING_TYPES.has(node.type.name)) {
      const t = clip(node.textContent, LABEL_LEN);
      if (t) label = t;
      return false;
    }
    return true;
  });
  return label;
}

/** Text right at `pos` inside its textblock (falls back to the text just
 *  before it at a paragraph end). */
function snippetAt(doc: PMNode, pos: number): string {
  const $pos = doc.resolve(pos);
  if (!$pos.parent.isTextblock) return '';
  const text = $pos.parent.textBetween(0, $pos.parent.content.size, ' ', ' ');
  const off = Math.min($pos.parentOffset, text.length);
  let snip = text.slice(off, off + SNIPPET_LEN);
  if (snip.trim().length < 8) snip = text.slice(Math.max(0, off - SNIPPET_LEN), off + SNIPPET_LEN);
  return snip.slice(0, SNIPPET_LEN * 2);
}

/** The LoroText behind a textblock and how many PM offsets of atoms sit
 *  before it (same walk as causal-mark-heal's loroTextFor). */
function loroTextFor(
  loroDoc: LoroDoc,
  blockId: string,
): { text: LoroText; atomsBefore: number } | null {
  try {
    const map = loroDoc.getContainerById(blockId as ContainerID);
    if (!(map instanceof LoroMap)) return null;
    const children = map.get('children');
    if (!(children instanceof LoroList || children instanceof LoroMovableList)) return null;
    let atomsBefore = 0;
    for (let i = 0; i < children.length; i++) {
      const c = children.get(i);
      if (c instanceof LoroText) return { text: c, atomsBefore };
      atomsBefore++;
    }
  } catch {
    /* unmapped / detached */
  }
  return null;
}

/** A jump anchor for document position `pos` of `state`. */
export function anchorAt(state: EditorState, loroDoc: LoroDoc | null, pos: number): ChatAnchor {
  const doc = state.doc;
  const p = Math.max(0, Math.min(pos, doc.content.size));
  const anchor: ChatAnchor = { snippet: snippetAt(doc, p), pos: p, label: headingLabelAt(doc, p) };
  const mapping = loroDoc ? syncMapping(state) : null;
  if (!loroDoc || !mapping) return anchor;
  const $pos = doc.resolve(p);
  if (!$pos.parent.isTextblock) return anchor;
  let blockId: string | null = null;
  for (const [cid, node] of mapping) {
    if (node === $pos.parent) {
      blockId = cid;
      break;
    }
  }
  if (!blockId) return anchor;
  const lt = loroTextFor(loroDoc, blockId);
  if (!lt) return anchor;
  const offset = Math.max(0, Math.min($pos.parentOffset - lt.atomsBefore, lt.text.length));
  try {
    const cursor = lt.text.getCursor(offset);
    if (cursor) anchor.cursor = toB64(cursor.encode());
  } catch {
    /* no cursor — the snippet still works */
  }
  return anchor;
}

/** Where `anchor` points in `state` now, or null when it can't be found. */
export function resolveAnchor(state: EditorState, loroDoc: LoroDoc | null, anchor: ChatAnchor): number | null {
  const doc = state.doc;
  const viaCursor = loroDoc && anchor.cursor ? resolveCursor(state, loroDoc, anchor.cursor) : null;
  if (viaCursor !== null) return viaCursor;
  return findSnippet(doc, anchor.snippet, anchor.pos);
}

function resolveCursor(state: EditorState, loroDoc: LoroDoc, b64: string): number | null {
  const bytes = fromB64(b64);
  const mapping = syncMapping(state);
  if (!bytes || !mapping) return null;
  try {
    const cursor = Cursor.decode(bytes);
    const at = loroDoc.getCursorPos(cursor);
    if (!at) return null;
    const textContainer = loroDoc.getContainerById(cursor.containerId());
    if (!(textContainer instanceof LoroText) || !textContainer.isAttached()) return null;
    const children = textContainer.parent();
    const block = children?.parent();
    if (!block) return null;
    const node = mapping.get(String(block.id));
    if (!node) return null;
    let atomsBefore = 0;
    if (children instanceof LoroList || children instanceof LoroMovableList) {
      for (let i = 0; i < children.length; i++) {
        const c = children.get(i);
        if (c instanceof LoroText) break;
        atomsBefore++;
      }
    }
    let found: number | null = null;
    state.doc.descendants((n, p) => {
      if (found !== null) return false;
      if (n === node) {
        found = p + 1 + Math.min(n.content.size, atomsBefore + at.offset);
        return false;
      }
      return true;
    });
    return found;
  } catch {
    return null;
  }
}

/** The snippet's occurrence nearest `near`, as the position where it starts. */
function findSnippet(root: PMNode, snippet: string, near: number): number | null {
  const needle = snippet.trim();
  if (needle.length < 3) return null;
  let best: number | null = null;
  root.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, ' ', ' ');
    let i = text.indexOf(needle);
    while (i >= 0) {
      // Text offsets equal PM offsets only for text-only blocks; close enough
      // to land the caret in the right paragraph either way.
      const at = pos + 1 + Math.min(i, node.content.size);
      if (best === null || Math.abs(at - near) < Math.abs(best - near)) best = at;
      i = text.indexOf(needle, i + 1);
    }
    return false;
  });
  return best;
}

/** The card the selection is in, as a reference. */
export function cardAt(state: EditorState, pos: number): ChatCardRef | null {
  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)));
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name !== 'card') continue;
    const tag = node.firstChild;
    if (!tag || tag.type.name !== 'tag') return null;
    const id = tag.attrs['id'];
    return { tagId: typeof id === 'string' && id ? id : null, title: clip(tag.textContent, LABEL_LEN) || 'Untitled card' };
  }
  return null;
}

/** Position inside the referenced card's tag, or null when it's gone. */
export function resolveCard(root: PMNode, ref: ChatCardRef): number | null {
  let byId: number | null = null;
  let byTitle: number | null = null;
  root.descendants((node, pos) => {
    if (byId !== null) return false;
    if (node.type.name === 'tag') {
      if (ref.tagId && node.attrs['id'] === ref.tagId) byId = pos + 1;
      else if (byTitle === null && ref.title && clip(node.textContent, LABEL_LEN) === ref.title) byTitle = pos + 1;
      return false;
    }
    return true;
  });
  return byId ?? byTitle;
}
