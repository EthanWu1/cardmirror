/**
 * Position references that survive edits made while nobody is watching.
 *
 * A raw ProseMirror position is only good for the exact document it was
 * taken from. A tab sitting in the background still changes: a co-editor
 * types, a speech send lands, a normalizer runs. The tab-switch restore,
 * the back/forward history and pinned cards all need "this spot" to mean
 * the same text after such edits, so they keep a reference made of
 *
 *   - the stable schema id of the nearest id-bearing node at or before the
 *     position (pocket / hat / block / tag / analytic carry `attrs.id`; a
 *     card or analytic_unit is found through its head), and
 *   - the offset of the position from that node's start.
 *
 * Resolving finds the node by id in the new document and re-applies the
 * offset. When the snapshot is unchanged the raw position is used as-is.
 * Pure (no DOM), so it is unit tested directly.
 */
import type { Node as PMNode } from 'prosemirror-model';

export interface DocRef {
  /** Position in `doc`. */
  pos: number;
  /** Snapshot the position belongs to. */
  doc: PMNode;
  /** Id of the reference node, or null when no id-bearing node precedes
   *  the position (then only `pos` is kept, clamped on resolve). */
  blockId: string | null;
  /** True when the id was read from the node's FIRST CHILD (a card found
   *  through its tag) rather than the node itself. */
  viaChild: boolean;
  /** `pos` minus the reference node's start. */
  offset: number;
}

function ownId(node: PMNode | null | undefined): string | null {
  const id = node?.attrs?.['id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The id that names `node`: its own, else its head's (card → tag). */
function namingId(node: PMNode): { id: string; viaChild: boolean } | null {
  const own = ownId(node);
  if (own) return { id: own, viaChild: false };
  if (!node.isTextblock && node.firstChild) {
    const child = ownId(node.firstChild);
    if (child) return { id: child, viaChild: true };
  }
  return null;
}

/** How far back among top-level siblings to look for an id. Loose
 *  paragraphs between headings are common; whole documents without a
 *  single heading are not worth a full scan. */
const MAX_SIBLING_SCAN = 400;

/** Build a reference for `pos` in `doc`. */
export function makeDocRef(doc: PMNode, pos: number): DocRef {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const base: DocRef = { pos: clamped, doc, blockId: null, viaChild: false, offset: clamped };
  let $pos;
  try {
    $pos = doc.resolve(clamped);
  } catch {
    return base;
  }
  // Innermost ancestor that is named.
  for (let d = $pos.depth; d >= 1; d--) {
    const named = namingId($pos.node(d));
    if (named) {
      const start = $pos.before(d);
      return { ...base, blockId: named.id, viaChild: named.viaChild, offset: clamped - start };
    }
  }
  // Not inside a named node: the nearest named top-level node before it.
  let index = $pos.index(0);
  // A position exactly between two top-level nodes: the one after it, if
  // named, starts here.
  if (index < doc.childCount) {
    const after = doc.child(index);
    const named = namingId(after);
    let start = 0;
    for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
    if (named && start === clamped) {
      return { ...base, blockId: named.id, viaChild: named.viaChild, offset: 0 };
    }
  }
  let start = 0;
  const starts: number[] = [];
  for (let i = 0; i < Math.min(index + 1, doc.childCount); i++) {
    starts.push(start);
    start += doc.child(i).nodeSize;
  }
  for (let i = Math.min(index, doc.childCount - 1), n = 0; i >= 0 && n < MAX_SIBLING_SCAN; i--, n++) {
    const named = namingId(doc.child(i));
    if (named) {
      return { ...base, blockId: named.id, viaChild: named.viaChild, offset: clamped - starts[i]! };
    }
  }
  return base;
}

/** Start position of the node named by (`id`, `viaChild`), or null. */
export function findNamedNodePos(doc: PMNode, id: string, viaChild = false): number | null {
  let found: number | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (viaChild) {
      if (!node.isTextblock && node.firstChild && ownId(node.firstChild) === id) {
        found = pos;
        return false;
      }
    } else if (ownId(node) === id) {
      found = pos;
      return false;
    }
    // Ids live on block nodes; never descend into inline content.
    return !node.isTextblock;
  });
  return found;
}

/** Resolve a reference against `doc`: the raw position when the snapshot
 *  is the same, else the named node's new start plus the offset, else the
 *  raw position; always clamped to the document. */
export function resolveDocRef(ref: DocRef, doc: PMNode): number {
  const size = doc.content.size;
  if (doc === ref.doc) return Math.max(0, Math.min(ref.pos, size));
  if (ref.blockId) {
    const start = findNamedNodePos(doc, ref.blockId, ref.viaChild);
    if (start !== null) {
      return Math.max(0, Math.min(start + ref.offset, size));
    }
  }
  return Math.max(0, Math.min(ref.pos, size));
}

/** Whether the reference's node still exists in `doc` (or the snapshot
 *  is unchanged). Used to drop history entries whose card was deleted. */
export function docRefAlive(ref: DocRef, doc: PMNode): boolean {
  if (doc === ref.doc) return true;
  if (!ref.blockId) return true;
  return findNamedNodePos(doc, ref.blockId, ref.viaChild) !== null;
}
