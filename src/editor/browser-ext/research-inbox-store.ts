/**
 * The Research inbox: cards cut in the browser, waiting to be placed.
 *
 * Each item keeps the cite fields (so the cite is written in the cite style
 * in force when it is inserted), the selected paragraphs, and the context
 * paragraphs around them with how many of each the user has widened into.
 * Kept in this machine's localStorage; every window sees the same list
 * (the `storage` event), and nothing here is sent anywhere.
 */

import type { ArticleMeta } from '../article-extract.js';

export interface ResearchItem {
  id: string;
  receivedAt: number;
  /** The page address the card was cut from. */
  pageUrl: string;
  site: string;
  doi: string;
  meta: ArticleMeta;
  paragraphs: string[];
  before: string[];
  after: string[];
  /** Context paragraphs taken into the card: the last N of `before`, the first N of `after`. */
  widenBefore: number;
  widenAfter: number;
  /** Source keys for the duplicate check (source-key.ts). */
  keys: string[];
  /** Wayback Machine copy, when one was saved. */
  archiveUrl?: string;
  /** The tag typed in the extension. */
  tag?: string;
  /** The cite as edited in the extension (used instead of the cite style). */
  cite?: { text: string; markFrom: number; markTo: number };
  /** The heading chosen in the extension, shown with the card. */
  heading?: string;
}

export const STORAGE_KEY = 'cardmirror.researchInbox.v1';
export const MAX_ITEMS = 300;

type Listener = (items: readonly ResearchItem[]) => void;

function isItem(v: unknown): v is ResearchItem {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o['id'] === 'string' &&
    typeof o['receivedAt'] === 'number' &&
    typeof o['pageUrl'] === 'string' &&
    Array.isArray(o['paragraphs']) &&
    Array.isArray(o['before']) &&
    Array.isArray(o['after']) &&
    Array.isArray(o['keys']) &&
    !!o['meta'] &&
    typeof o['meta'] === 'object'
  );
}

export class ResearchInboxStore {
  private items: ResearchItem[];
  private listeners = new Set<Listener>();

  constructor(private readonly storage: Storage | null = typeof localStorage !== 'undefined' ? localStorage : null) {
    this.items = this.load();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.key !== STORAGE_KEY && e.key !== null) return;
        this.items = this.load();
        this.notify();
      });
    }
  }

  list(): readonly ResearchItem[] {
    return this.items;
  }

  get(id: string): ResearchItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  /** Newest first. */
  add(items: ResearchItem[]): void {
    this.items = [...items, ...this.items].slice(0, MAX_ITEMS);
    this.save();
  }

  update(id: string, patch: Partial<Pick<ResearchItem, 'widenBefore' | 'widenAfter' | 'archiveUrl'>>): void {
    this.items = this.items.map((i) => (i.id === id ? { ...i, ...patch } : i));
    this.save();
  }

  remove(id: string): void {
    this.items = this.items.filter((i) => i.id !== id);
    this.save();
  }

  /** Whether any waiting card cites one of `keys`. */
  hasAny(keys: readonly string[]): boolean {
    if (keys.length === 0) return false;
    const want = new Set(keys);
    return this.items.some((i) => i.keys.some((k) => want.has(k)));
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private load(): ResearchItem[] {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(isItem).slice(0, MAX_ITEMS) : [];
    } catch {
      return [];
    }
  }

  /** Told when the storage quota forced cards out (how many). */
  onDropped: ((count: number) => void) | null = null;

  private write(items: ResearchItem[]): boolean {
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(items));
      return true;
    } catch {
      return false;
    }
  }

  private save(): void {
    // Over the storage quota: first give up the unused context around older
    // cards (the paragraphs not widened into), then, only if that is not
    // enough, the oldest cards, and say so.
    if (!this.write(this.items)) {
      const slim = this.items.map((it, i) =>
        i === 0 ? it : { ...it, before: it.before.slice(it.before.length - it.widenBefore), after: it.after.slice(0, it.widenAfter) },
      );
      if (this.write(slim)) {
        this.items = slim;
      } else {
        const total = slim.length;
        let keep = Math.floor(total * 0.8);
        while (keep > 0 && !this.write(slim.slice(0, keep))) keep = Math.floor(keep * 0.8);
        if (keep === 0) this.write([]);
        this.items = slim.slice(0, keep);
        if (total - keep > 0) this.onDropped?.(total - keep);
      }
    }
    this.notify();
  }

  private notify(): void {
    for (const l of this.listeners) l(this.items);
  }
}

let store: ResearchInboxStore | null = null;
export function researchInbox(): ResearchInboxStore {
  if (!store) store = new ResearchInboxStore();
  return store;
}

/** The paragraphs the card will carry: widened context, then the selection. */
export function itemParagraphs(item: ResearchItem): string[] {
  const b = Math.max(0, Math.min(item.widenBefore, item.before.length));
  const a = Math.max(0, Math.min(item.widenAfter, item.after.length));
  return [...item.before.slice(item.before.length - b), ...item.paragraphs, ...item.after.slice(0, a)];
}
