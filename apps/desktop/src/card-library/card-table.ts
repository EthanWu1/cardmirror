/**
 * The card library's card table: one fixed 32-byte record per card read
 * (duplicates included), append-only on disk (cards.bin), plus the
 * in-memory dedupe "slots" — one per distinct body — that say which card is
 * the best variant and how many teams cut it.
 *
 * Record layout (little-endian):
 *    0 u32 hashHi    4 u32 hashLo    8 u32 entry    12 u32 team
 *   16 u32 marked   20 u16 src      22 u16 idx     24 u16 season
 *   26 u8  flags    27 u8  -        28 u32 words
 */

export const RECORD_BYTES = 32;

export const FLAG_HAS_CITE = 1;
export const FLAG_FULL_CITE = 2;
export const FLAG_LONG_BODY = 4;
export const FLAG_LONG_TAG = 8;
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

class GrowU16 {
  a = new Uint16Array(1024);
  ensure(n: number): void {
    if (n <= this.a.length) return;
    let cap = this.a.length;
    while (cap < n) cap *= 2;
    const b = new Uint16Array(cap);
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
  count = 0;
  /** Cards [0, persisted) are on disk. */
  persisted = 0;

  // Derived, in memory only.
  readonly cardSlot = new GrowU32();
  readonly indexed = new GrowU8();
  readonly slotBest = new GrowU32();
  readonly slotTeams = new GrowU16();
  readonly slotLastTeam = new GrowU32();
  readonly slots = new Map<number, number>();
  slotCount = 0;
  /** Sources whose cards no longer count. */
  readonly removed = new Set<number>();
  /** How many teams one card stands for: 1, except a library pack's card,
   *  which carries the count the pack was made with. */
  teamWeight: (id: number) => number = () => 1;

  private ensure(n: number): void {
    const need = n * RECORD_BYTES;
    if (need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < need) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.count * RECORD_BYTES));
    this.buf = b;
    this.view = new DataView(b.buffer);
  }

  /** Load persisted records (cards.bin, already cut to a whole count). */
  load(bytes: Uint8Array): void {
    const n = Math.floor(bytes.length / RECORD_BYTES);
    this.ensure(Math.max(1024, n));
    this.buf.set(bytes.subarray(0, n * RECORD_BYTES));
    this.count = n;
    this.persisted = n;
  }

  /** Records not yet written to disk. */
  unpersisted(): Uint8Array {
    return this.buf.slice(this.persisted * RECORD_BYTES, this.count * RECORD_BYTES);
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
    v.setUint8(o + 27, 0);
    v.setUint32(o + 28, Math.min(0xffffffff, r.words) >>> 0, true);
    this.count = id + 1;
    return id;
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

  dead = (id: number): boolean => this.removed.has(this.src(id));

  /** Is card `a` a better variant than card `b`? A full cite with a
   *  4-digit year first, then any cite, then more underlined/highlighted
   *  text, then the newer season. Ties keep `b` (the earlier card). */
  better(a: number, b: number): boolean {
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
      this.slotBest.ensure(slot + 1);
      this.slotTeams.ensure(slot + 1);
      this.slotLastTeam.ensure(slot + 1);
      this.slotBest.a[slot] = id;
      this.slotTeams.a[slot] = Math.max(1, Math.min(0xffff, this.teamWeight(id)));
      this.slotLastTeam.a[slot] = team;
      this.cardSlot.a[id] = slot;
      return true;
    }
    this.cardSlot.a[id] = slot;
    // Cards of one team arrive together (zips list a team's files side by
    // side), so a change of team is a new team.
    if (this.slotLastTeam.a[slot] !== team) {
      this.slotLastTeam.a[slot] = team;
      this.slotTeams.a[slot] = Math.min(0xffff, this.slotTeams.a[slot]! + Math.max(1, this.teamWeight(id)));
    }
    const best = this.slotBest.a[slot]!;
    if (this.dead(best) || this.better(id, best)) {
      this.slotBest.a[slot] = id;
      return true;
    }
    return false;
  }

  /** Recompute every slot from the records (load, source removal). Cards
   *  of removed sources are skipped; `indexed` is kept. */
  rebuildSlots(): void {
    this.slots.clear();
    this.slotCount = 0;
    for (let id = 0; id < this.count; id++) {
      if (this.dead(id)) {
        this.cardSlot.ensure(id + 1);
        this.cardSlot.a[id] = 0xffffffff;
        continue;
      }
      this.place(id);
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
    const slot = this.cardSlot.a[id]!;
    return slot !== 0xffffffff && slot < this.slotCount && this.slotBest.a[slot] === id;
  }

  teamsOf(id: number): number {
    const slot = this.cardSlot.a[id]!;
    return slot < this.slotCount ? this.slotTeams.a[slot]! : 1;
  }

  /** Distinct bodies among live cards. */
  uniqueCount(): number {
    return this.slotCount;
  }

  reset(): void {
    this.count = 0;
    this.persisted = 0;
    this.slots.clear();
    this.slotCount = 0;
    this.removed.clear();
    this.indexed.a.fill(0);
  }
}
