/**
 * "Sources teams already cut": the articles and books a query's matching
 * cards were cut from, grouped and ranked. Pure: core.ts reads the matched
 * cards' cite fields and hands them here.
 *
 * A card's source is its normalized URL (scheme, "www.", tracking
 * parameters, fragment and trailing slash dropped; a DOI in any spelling is
 * "doi.org/<doi>"; a Wayback link is its archived address). With no URL
 * (or only a site's home page) it is the normalized title plus the first
 * author's surname; a card with neither is skipped. A title-keyed card
 * whose title and surname match a URL-keyed source joins that source.
 *
 * Ranked by distinct teams, then cards, then recency, then card quality.
 * "Distinct teams" counts the team ids of the matched cards; a card that
 * stands for a group of near copies carries that group's team count, so a
 * source counts at least as many teams as its most-cut card.
 */

import type { CardLibraryCiteFields, CardLibrarySource } from '../../../../src/editor/card-library-protocol.js';
import { isTrackingParam } from '../../../../src/editor/cite-url.js';
import { findDoi } from '../../../../src/editor/source-id.js';

export interface SourceCard {
  id: number;
  fields: CardLibraryCiteFields | null;
  /** Team id (hash) of the file the card came from. */
  team: number;
  /** Teams that cut this card or a near copy of it. */
  teams: number;
  /** Season start year (0 unknown). */
  season: number;
  /** 0–100; -1 when not scored. */
  quality: number;
}

export interface SourceGroup {
  key: string;
  /** Card ids, in the order they were given (match order). */
  ids: number[];
  teams: number;
  cards: number;
  /** Newest publication year among the cards (else newest season); 0 unknown. */
  year: number;
  /** Mean quality of the scored cards; -1 when none is scored. */
  quality: number;
  /** The most complete cite among the cards. */
  fields: CardLibraryCiteFields;
}

const WAYBACK = /^(?:https?:\/\/)?web\.archive\.org\/web\/[0-9a-z_*]+\/(.+)$/i;

/**
 * A URL as a grouping key: "nytimes.com/2024/05/01/x", or '' for something
 * that is not a web address or is only a site's home page.
 */
export function normalizeSourceUrl(raw: string): string {
  let t = (raw ?? '').trim();
  if (!t || t.length > 2048) return '';
  const wb = WAYBACK.exec(t);
  if (wb) t = wb[1]!;
  if (/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i.test(t) || /^doi:/i.test(t) || /^10\.\d{4,9}\//.test(t)) {
    const doi = findDoi(t);
    return doi ? `doi.org/${doi.toLowerCase()}` : '';
  }
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '');
  const hash = t.indexOf('#');
  if (hash >= 0) t = t.slice(0, hash);
  const qAt = t.indexOf('?');
  const query = qAt >= 0 ? t.slice(qAt + 1) : '';
  const hostPath = qAt >= 0 ? t.slice(0, qAt) : t;
  const slash = hostPath.indexOf('/');
  let host = (slash >= 0 ? hostPath.slice(0, slash) : hostPath).toLowerCase();
  host = host.replace(/:(?:80|443)$/, '').replace(/^www\d*\./, '');
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return '';
  const path = (slash >= 0 ? hostPath.slice(slash) : '').replace(/\/+$/, '');
  const kept = query
    .replace(/&amp;/g, '&')
    .split('&')
    .filter((pair) => {
      if (!pair) return false;
      const eq = pair.indexOf('=');
      const key = eq >= 0 ? pair.slice(0, eq) : pair;
      return !!key && !isTrackingParam(key, host);
    });
  if (!path && kept.length === 0) return '';
  return `${host}${path}${kept.length ? `?${kept.join('&')}` : ''}`;
}

/** Lowercase letters and digits only, single spaces. */
export function normalizeSourceTitle(t: string): string {
  return (t ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The first author's surname, lower case ('' when none). */
export function firstSurname(f: CardLibraryCiteFields | null): string {
  const name = f?.a[0]?.n ?? '';
  const words = normalizeSourceTitle(name)
    .split(' ')
    .filter((w) => w && !/^(?:jr|sr|ii|iii|iv|phd|md|dr)$/.test(w));
  return words[words.length - 1] ?? '';
}

/** The title part of a key: '' when too short to tell sources apart. */
function titleKey(f: CardLibraryCiteFields | null): string {
  const t = normalizeSourceTitle(f?.t ?? '');
  return t.length >= 8 && /[a-z]{3}/.test(t) ? `t:${t}|${firstSurname(f)}` : '';
}

/** The card's source key, or '' when it has no usable URL and no title. */
export function sourceKeyOf(f: CardLibraryCiteFields | null): string {
  const u = normalizeSourceUrl(f?.u ?? '');
  if (u) return `u:${u}`;
  return titleKey(f);
}

function completeness(f: CardLibraryCiteFields): number {
  return (f.t ? 2 : 0) + (f.p ? 1 : 0) + (f.a.length ? 1 : 0) + (f.a[0]?.q ? 1 : 0) + (f.y ? 1 : 0) + (f.u ? 1 : 0);
}

interface Acc {
  key: string;
  ids: number[];
  teamIds: Set<number>;
  maxTeams: number;
  year: number;
  season: number;
  qSum: number;
  qN: number;
  best: CardLibraryCiteFields;
  bestScore: number;
  bestQuality: number;
  /** A qualification for the shown first author, when the best cite has none. */
  quals: string;
}

/**
 * Group cards by source and rank the groups. `cards` is the matched set in
 * match order; cards with no source key are skipped.
 */
export function groupSources(cards: readonly SourceCard[]): SourceGroup[] {
  const byKey = new Map<string, Acc>();
  const urlByTitle = new Map<string, Acc>();
  const add = (key: string, c: SourceCard, f: CardLibraryCiteFields): Acc => {
    let g = byKey.get(key);
    if (!g) {
      g = { key, ids: [], teamIds: new Set(), maxTeams: 0, year: 0, season: 0, qSum: 0, qN: 0, best: f, bestScore: -1, bestQuality: -2, quals: '' };
      byKey.set(key, g);
    }
    g.ids.push(c.id);
    g.teamIds.add(c.team);
    g.maxTeams = Math.max(g.maxTeams, c.teams);
    if (f.y && f.y > g.year) g.year = f.y;
    if (c.season > g.season) g.season = c.season;
    if (c.quality >= 0) {
      g.qSum += c.quality;
      g.qN++;
    }
    const score = completeness(f);
    if (score > g.bestScore || (score === g.bestScore && c.quality > g.bestQuality)) {
      g.best = f;
      g.bestScore = score;
      g.bestQuality = c.quality;
    }
    return g;
  };
  // URL-keyed cards first, so a title-only cut of the same piece joins them.
  const titled: Array<{ c: SourceCard; f: CardLibraryCiteFields; key: string }> = [];
  for (const c of cards) {
    const f = c.fields;
    if (!f) continue;
    const u = normalizeSourceUrl(f.u ?? '');
    if (u) {
      const g = add(`u:${u}`, c, f);
      const tk = titleKey(f);
      if (tk && !urlByTitle.has(tk)) urlByTitle.set(tk, g);
      continue;
    }
    const tk = titleKey(f);
    if (tk) titled.push({ c, f, key: tk });
  }
  for (const { c, f, key } of titled) add(urlByTitle.get(key)?.key ?? key, c, f);
  // Quals for the shown author from any card naming the same first author.
  const byId = new Map<number, SourceCard>();
  for (const c of cards) byId.set(c.id, c);
  const out: SourceGroup[] = [];
  for (const g of byKey.values()) {
    const fields: CardLibraryCiteFields = { ...g.best, a: g.best.a.map((a) => ({ ...a })) };
    const lead = fields.a[0];
    if (lead && !lead.q) {
      const sur = firstSurname(fields);
      for (const id of g.ids) {
        const c = byId.get(id);
        if (!c?.fields) continue;
        const q = c.fields.a[0]?.q;
        if (q && firstSurname(c.fields) === sur) {
          lead.q = q;
          break;
        }
      }
    }
    out.push({
      key: g.key,
      ids: g.ids,
      teams: Math.max(g.teamIds.size, g.maxTeams),
      cards: g.ids.length,
      year: g.year || g.season,
      quality: g.qN ? g.qSum / g.qN : -1,
      fields,
    });
  }
  return out.sort((a, b) => b.teams - a.teams || b.cards - a.cards || b.year - a.year || b.quality - a.quality || (a.key < b.key ? -1 : 1));
}

/** A group as the protocol sends it. */
export function sourceRow(g: SourceGroup): CardLibrarySource {
  const f = g.fields;
  const url = f.u ?? '';
  const doi = findDoi(url) ?? '';
  return {
    key: g.key,
    title: f.t ?? '',
    publication: f.p ?? '',
    author: f.a[0]?.n ?? '',
    quals: f.a[0]?.q ?? '',
    moreAuthors: f.a.length > 1 || f.m === 1,
    year: g.year,
    url,
    doi: doi.toLowerCase(),
    teams: g.teams,
    cards: g.cards,
    quality: g.quality < 0 ? -1 : Math.round(g.quality),
  };
}
