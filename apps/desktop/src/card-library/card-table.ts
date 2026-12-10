/**
 * The card library's card table: one fixed 32-byte record per card read
 * (duplicates included), append-only on disk (cards.bin), plus the
 * in-memory dedupe "slots" — one per distinct body — that say which card is
 * the best variant and how many teams cut it.
 *
 * Record layout (little-endian):
 *    0 u32 hashHi    4 u32 hashLo    8 u32 entry    12 u32 team
 *   16 u32 marked   20 u16 src      22 u16 idx     24 u16 season
 *   26 u8  flags    27 u8  quality  28 u32 words
 *
 * `quality` is the score + 1 (0 = not scored yet: a card read before the
 * score existed; the upgrade pass fills it in from the source on disk).
 *
 * Beside the records, sigs.bin holds per card an author-year key and the
 * body's MinHash signature (near-dup.ts). Slots with the same key and
 * nearly the same body join one GROUP (union-find over slots): the group
 * shows one card (the best by quality) and its team count is the group's
 * sum.
 */

import { SIG_BYTES, SIG_K, nearCopyByMatches } from './near-dup.js';

export const RECORD_BYTES = 32;
/** Most slots compared with a new one under one author-year key. */
const MAX_GROUP_COMPARE = 4000;
const NONE = 0xffffffff;
const EMPTY_SIG = 0xffff;

export const FLAG_HAS_CITE = 1;
export const FLAG_FULL_CITE = 2;
export const FLAG_LONG_BODY = 4;
export const FLAG_LONG_TAG = 8;
/** The body has highlighting (set with the quality score). */
export const FLAG_HIGHLIGHT = 16;
/** Any of these hides a card unless "Show all". */
export const FILTERED_FLAGS = FLAG_LONG_BODY | FLAG_LONG_TAG;

export interface CardRecord {
  hashHi: number;
  hashLo: number;
  entry: number;
  team: number;
  marked: number;
  src: number;
  idx: number;
  season: number;
  flags: number;
  words: number;
  /** 0–100, or undefined when not scored. */
  quality?: number;
  /** Author-year key and MinHash signature (near-dup.ts). */
  ayKey?: number;
  sig?: ArrayLike<number>;
}

class GrowU32 {
  a = new Uint32Array(1024);
  ensure(n: number): void {
    if (n <= this.a.length) return;
    let cap = this.a.length;
    while (cap < n) cap *= 2;
    const b = new Uint32Array(cap);
    b.set(this.a);
    this.a = b;
  }
}

class GrowU8 {
  a = new Uint8Array(1024);
  ensure(n: number): void {
    if (n <= this.a.length) return;
    let cap = this.a.length;
    while (cap < n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.a);
    this.a = b;
  }
}

/** 53-bit Map key from the two 32-bit body hashes. */
export const hashKey = (hi: number, lo: number): number => hi * 2097152 + (lo >>> 11);

/** FNV-1a of a string, for team ids. */
export function strHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class CardTable {
  private buf = new Uint8Array(RECORD_BYTES * 1024);
  private view = new DataView(this.buf.buffer);
  private sigBuf = new Uint8Array(SIG_BYTES * 1024);
  private sigView = new DataView(this.sigBuf.buffer);
  count = 0;
  /** Cards [0, persisted) are on disk. */
  persisted = 0;

  // Derived, in memory only.
  readonly cardSlot = new GrowU32();
  readonly indexed = new GrowU8();
  readonly slotBest = new GrowU32();
  readonly slotTeams = new GrowU32();
  readonly slotLastTeam = new GrowU32();
  /** Union-find parent of each slot, and per group root: best card, teams. */
  readonly slotParent = new GrowU32();
  readonly groupBest = new GrowU32();
  readonly groupTeams = new GrowU32();
  readonly slots = new Map<number, number>();
  /** Slots per author-year key (near-copy candidates). */
  private readonly byAuthorYear = new Map<number, number[]>();
  slotCount = 0;
  groupCount = 0;
  /** Sources whose cards no longer count. */
  readonly removed = new Set<number>();
  /** How many teams one card stands for: 1, except a library pack's card,
   *  which carries the count the pack was made with. */
  teamWeight: (id: number) => number = () => 1;

  private ensure(n: number): void {
    const need = n * RECORD_BYTES;
    if (need > this.buf.length) {
      let cap = this.buf.length;
      while (cap < need) cap *= 2;
      const b = new Uint8Array(cap);
      b.set(this.buf.subarray(0, this.count * RECORD_BYTES));
      this.buf = b;
      this.view = new DataView(b.buffer);
    }
    const needSig = n * SIG_BYTES;
    if (needSig > this.sigBuf.length) {
      let cap = this.sigBuf.length;
      while (cap < needSig) cap *= 2;
      const b = new Uint8Array(cap);
      b.set(this.sigBuf.subarray(0, this.count * SIG_BYTES));
      this.sigBuf = b;
      this.sigView = new DataView(b.buffer);
    }
  }

  private clearSig(id: number): void {
    const o = id * SIG_BYTES;
    this.sigView.setUint32(o, 0, true);
    for (let k = 0; k < SIG_K; k++) this.sigView.setUint16(o + 4 + k * 2, EMPTY_SIG, true);
  }

  /** Load persisted records (cards.bin, already cut to a whole count) and
   *  their signatures (sigs.bin; missing or short for a library from
   *  before signatures: those cards get none). */
  load(bytes: Uint8Array, sigs: Uint8Array = new Uint8Array(0)): void {
    const n = Math.floor(bytes.length / RECORD_BYTES);
    this.ensure(Math.max(1024, n));
    this.buf.set(bytes.subarray(0, n * RECORD_BYTES));
    const haveSigs = Math.min(n, Math.floor(sigs.length / SIG_BYTES));
    this.sigBuf.set(sigs.subarray(0, haveSigs * SIG_BYTES));
    for (let id = haveSigs; id < n; id++) this.clearSig(id);
    this.count = n;
    this.persisted = n;
  }

  /** Records not yet written to disk. */
  unpersisted(): Uint8Array {
    return this.buf.slice(this.persisted * RECORD_BYTES, this.count * RECORD_BYTES);
  }

  /** Signatures not yet written to disk. */
  unpersistedSigs(): Uint8Array {
    return this.sigBuf.slice(this.persisted * SIG_BYTES, this.count * SIG_BYTES);
  }

  /** Every record / signature (a whole rewrite after the upgrade pass). */
  allRecords(): Uint8Array {
    return this.buf.slice(0, this.count * RECORD_BYTES);
  }
  allSigs(): Uint8Array {
    return this.sigBuf.slice(0, this.count * SIG_BYTES);
  }

  append(r: CardRecord): number {
    const id = this.count;
    this.ensure(id + 1);
    const o = id * RECORD_BYTES;
    const v = this.view;
    v.setUint32(o, r.hashHi >>> 0, true);
    v.setUint32(o + 4, r.hashLo >>> 0, true);
    v.setUint32(o + 8, r.entry >>> 0, true);
    v.setUint32(o + 12, r.team >>> 0, true);
    v.setUint32(o + 16, Math.min(0xffffffff, r.marked) >>> 0, true);
    v.setUint16(o + 20, r.src & 0xffff, true);
    v.setUint16(o + 22, Math.min(0xffff, r.idx), true);
    v.setUint16(o + 24, Math.min(0xffff, r.season), true);
    v.setUint8(o + 26, r.flags & 0xff);
    v.setUint8(o + 27, r.quality === undefined ? 0 : 1 + Math.max(0, Math.min(100, Math.round(r.quality))));
    v.setUint32(o + 28, Math.min(0xffffffff, r.words) >>> 0, true);
    this.count = id + 1;
    this.setSig(id, r.ayKey ?? 0, r.sig);
    return id;
  }

  /** Set a card's signature (append, and the upgrade pass). */
  setSig(id: number, ayKey: number, sig?: ArrayLike<number>): void {
    if (!sig) return this.clearSig(id);
    const o = id * SIG_BYTES;
    this.sigView.setUint32(o, ayKey >>> 0, true);
    for (let k = 0; k < SIG_K; k++) this.sigView.setUint16(o + 4 + k * 2, sig[k] ?? EMPTY_SIG, true);
  }

  /** Score a card read before scores existed (the upgrade pass). */
  setQuality(id: number, q: number, highlighted: boolean): void {
    const o = id * RECORD_BYTES;
    this.view.setUint8(o + 27, 1 + Math.max(0, Math.min(100, Math.round(q))));
    const f = this.view.getUint8(o + 26);
    this.view.setUint8(o + 26, highlighted ? f | FLAG_HIGHLIGHT : f & ~FLAG_HIGHLIGHT);
  }

  hashHi = (id: number): number => this.view.getUint32(id * RECORD_BYTES, true);
  hashLo = (id: number): number => this.view.getUint32(id * RECORD_BYTES + 4, true);
  entry = (id: number): number => this.view.getUint32(id * RECORD_BYTES + 8, true);
  team = (id: number): number => this.view.getUint32(id * RECORD_BYTES + 12, true);
  marked = (id: number): number => this.view.getUint32(id * RECORD_BYTES + 16, true);
  src = (id: number): number => this.view.getUint16(id * RECORD_BYTES + 20, true);
  idx = (id: number): number => this.view.getUint16(id * RECORD_BYTES + 22, true);
  season = (id: number): number => this.view.getUint16(id * RECORD_BYTES + 24, true);
  flags = (id: number): number => this.view.getUint8(id * RECORD_BYTES + 26);
  words = (id: number): number => this.view.getUint32(id * RECORD_BYTES + 28, true);
  /** 0–100, or -1 when not scored yet. */
  quality = (id: number): number => this.view.getUint8(id * RECORD_BYTES + 27) - 1;
  ayKey = (id: number): number => this.sigView.getUint32(id * SIG_BYTES, true);
  sigOf(id: number): number[] {
    const out: number[] = [];
    for (let k = 0; k < SIG_K; k++) out.push(this.sigView.getUint16(id * SIG_BYTES + 4 + k * 2, true));
    return out;
  }

  dead = (id: number): boolean => this.removed.has(this.src(id));

  /** Cards not scored yet (read before scores existed). */
  unscored(): number[] {
    const out: number[] = [];
    for (let id = 0; id < this.count; id++) if (!this.dead(id) && this.quality(id) < 0) out.push(id);
    return out;
  }

  /** Is card `a` a better variant than card `b`? When both are scored: a
   *  highlighted (fully cut) copy over one with no highlighting, then the
   *  higher quality score (which counts the cite's fullness). Then a full
   *  cite with a 4-digit year, then any cite, then more
   *  underlined/highlighted text, then the newer season. Ties keep `b`
   *  (the earlier card). */
  better(a: number, b: number): boolean {
    const qa = this.quality(a);
    const qb = this.quality(b);
    if (qa >= 0 && qb >= 0) {
      const ha = this.flags(a) & FLAG_HIGHLIGHT;
      const hb = this.flags(b) & FLAG_HIGHLIGHT;
      if (ha !== hb) return ha > hb;
    }
    if (qa >= 0 && qb >= 0 && qa !== qb) return qa > qb;
    if ((qa >= 0) !== (qb >= 0)) return qa >= 0;
    const fa = this.flags(a);
    const fb = this.flags(b);
    const fullA = fa & FLAG_FULL_CITE;
    const fullB = fb & FLAG_FULL_CITE;
    if (fullA !== fullB) return fullA > fullB;
    const citeA = fa & FLAG_HAS_CITE;
    const citeB = fb & FLAG_HAS_CITE;
    if (citeA !== citeB) return citeA > citeB;
    const ma = this.marked(a);
    const mb = this.marked(b);
    if (ma !== mb) return ma > mb;
    return this.season(a) > this.season(b);
  }

  // ── groups (near copies) ─────────────────────────────────────────────

  private find(slot: number): number {
    const p = this.slotParent.a;
    let r = slot;
    while (p[r] !== r) r = p[r]!;
    // Path halving keeps later finds short.
    let s = slot;
    while (p[s] !== r) {
      const next = p[s]!;
      p[s] = r;
      s = next;
    }
    return r;
  }

  private union(a: number, b: number): void {
    let ra = this.find(a);
    let rb = this.find(b);
    if (ra === rb) return;
    if (rb < ra) [ra, rb] = [rb, ra];
    this.slotParent.a[rb] = ra;
    this.groupTeams.a[ra] = Math.min(0xffffffff, this.groupTeams.a[ra]! + this.groupTeams.a[rb]!);
    const ba = this.groupBest.a[ra]!;
    const bb = this.groupBest.a[rb]!;
    if (ba === NONE || (bb !== NONE && this.better(bb, ba))) this.groupBest.a[ra] = bb;
    this.groupCount--;
  }

  private sigMatches(a: number, b: number): number {
    const oa = a * SIG_BYTES + 4;
    const ob = b * SIG_BYTES + 4;
    if (this.sigView.getUint16(oa, true) === EMPTY_SIG || this.sigView.getUint16(ob, true) === EMPTY_SIG) return 0;
    let n = 0;
    for (let k = 0; k < SIG_K; k++) if (this.sigView.getUint16(oa + k * 2, true) === this.sigView.getUint16(ob + k * 2, true)) n++;
    return n;
  }

  /** Join a new slot to the groups of near copies with its author-year key. */
  private groupNewSlot(slot: number, id: number): void {
    const key = this.ayKey(id);
    if (!key) return;
    let list = this.byAuthorYear.get(key);
    if (!list) {
      list = [];
      this.byAuthorYear.set(key, list);
    }
    const from = Math.max(0, list.length - MAX_GROUP_COMPARE);
    for (let i = from; i < list.length; i++) {
      const other = list[i]!;
      if (this.find(other) === this.find(slot)) continue;
      // The other slot's first card holds its body's signature.
      const first = this.slotFirst.a[other]!;
      if (nearCopyByMatches(this.sigMatches(id, first), this.words(id), this.words(first))) this.union(slot, other);
    }
    list.push(slot);
  }

  /** The first card placed in each slot (its signature is the body's). */
  readonly slotFirst = new GrowU32();

  /** A slot's best card changed (or is new): the group's best may too. */
  private offerGroupBest(slot: number): void {
    const root = this.find(slot);
    const cand = this.slotBest.a[slot]!;
    const cur = this.groupBest.a[root]!;
    // A best that is no longer its slot's best (replaced by `cand`) never
    // stays: the group would show nothing.
    if (cur === NONE || this.dead(cur) || !this.isSlotBest(cur) || this.better(cand, cur)) this.groupBest.a[root] = cand;
  }

  private isSlotBest(id: number): boolean {
    const slot = this.cardSlot.a[id]!;
    return slot !== NONE && slot < this.slotCount && this.slotBest.a[slot] === id;
  }

  /** Place card `id` in its slot. Returns true when it became the slot's
   *  best variant (it must then be indexed). */
  place(id: number): boolean {
    this.cardSlot.ensure(id + 1);
    this.indexed.ensure(id + 1);
    const key = hashKey(this.hashHi(id), this.hashLo(id));
    const team = this.team(id);
    let slot = this.slots.get(key);
    if (slot === undefined) {
      slot = this.slotCount++;
      this.slots.set(key, slot);
      for (const g of [this.slotBest, this.slotTeams, this.slotLastTeam, this.slotParent, this.groupBest, this.groupTeams, this.slotFirst]) g.ensure(slot + 1);
      this.slotBest.a[slot] = id;
      this.slotFirst.a[slot] = id;
      const weight = Math.max(1, Math.min(0xffff, this.teamWeight(id)));
      this.slotTeams.a[slot] = weight;
      this.slotLastTeam.a[slot] = team;
      this.slotParent.a[slot] = slot;
      this.groupBest.a[slot] = id;
      this.groupTeams.a[slot] = weight;
      this.groupCount++;
      this.cardSlot.a[id] = slot;
      this.groupNewSlot(slot, id);
      return true;
    }
    this.cardSlot.a[id] = slot;
    // Cards of one team arrive together (zips list a team's files side by
    // side), so a change of team is a new team.
    if (this.slotLastTeam.a[slot] !== team) {
      this.slotLastTeam.a[slot] = team;
      const add = Math.max(1, Math.min(0xffff, this.teamWeight(id)));
      this.slotTeams.a[slot] = Math.min(0xffffffff, this.slotTeams.a[slot]! + add);
      const root = this.find(slot);
      this.groupTeams.a[root] = Math.min(0xffffffff, this.groupTeams.a[root]! + add);
    }
    const best = this.slotBest.a[slot]!;
    if (this.dead(best) || this.better(id, best)) {
      this.slotBest.a[slot] = id;
      this.offerGroupBest(slot);
      return true;
    }
    return false;
  }

  /** Recompute every slot and group from the records (load, source
   *  removal, the upgrade pass). Cards of removed sources are skipped;
   *  `indexed` is kept. */
  rebuildSlots(): void {
    this.slots.clear();
    this.byAuthorYear.clear();
    this.slotCount = 0;
    this.groupCount = 0;
    for (let id = 0; id < this.count; id++) {
      if (this.dead(id)) {
        this.cardSlot.ensure(id + 1);
        this.cardSlot.a[id] = NONE;
        continue;
      }
      this.place(id);
    }
    // Slot bests settle only once every card is placed: settle groups too.
    for (let s = 0; s < this.slotCount; s++) this.groupBest.a[s] = NONE;
    for (let s = 0; s < this.slotCount; s++) {
      const root = this.find(s);
      const cand = this.slotBest.a[s]!;
      const cur = this.groupBest.a[root]!;
      if (cur === NONE || this.better(cand, cur)) this.groupBest.a[root] = cand;
    }
    this.indexed.ensure(this.count + 1);
  }

  /** Slots whose best card is not indexed (it must be read again). */
  unindexedBest(): number[] {
    const out: number[] = [];
    for (let s = 0; s < this.slotCount; s++) {
      const best = this.slotBest.a[s]!;
      if (!this.indexed.a[best]) out.push(best);
    }
    return out;
  }

  /** Is card `id` the visible variant of its body? */
  isBest(id: number): boolean {
    if (id >= this.count || this.dead(id)) return false;
    return this.isSlotBest(id);
  }

  /** Is card `id` the one card shown for its group of near copies? */
  isShown(id: number): boolean {
    if (!this.isBest(id)) return false;
    return this.groupBest.a[this.find(this.cardSlot.a[id]!)] === id;
  }

  /** Teams that cut this card or a near copy of it. */
  teamsOf(id: number): number {
    const slot = this.cardSlot.a[id]!;
    return slot < this.slotCount ? this.groupTeams.a[this.find(slot)]! : 1;
  }

  /** Distinct bodies among live cards. */
  uniqueCount(): number {
    return this.slotCount;
  }

  /** Distinct cards once near copies are grouped. */
  groupTotal(): number {
    return this.groupCount;
  }

  reset(): void {
    this.count = 0;
    this.persisted = 0;
    this.slots.clear();
    this.byAuthorYear.clear();
    this.slotCount = 0;
    this.groupCount = 0;
    this.removed.clear();
    this.indexed.a.fill(0);
  }
}
