/**
 * Scout topic periods: LD and PF seasons split into resolution windows by
 * round date; policy has one topic a year. Synthetic rounds and dates.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readCites, readRounds, type CaselistRound } from '../../src/editor/caselist/caselist-model.js';
import { periodOf, teamsInPeriod, topicCalendar, topicLabel, topicNameKey, topicPeriods } from '../../src/editor/caselist/scout-topics.js';
import { buildScoutDoc } from '../../src/editor/caselist/scout-doc.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));
const at = (iso: string): number => Date.parse(iso);
const ld = { label: '', rounds: readRounds(fixture('ld-rounds')), cites: readCites(fixture('ld-cites')) };

describe('topic calendar', () => {
  it('reads the event from the caselist', () => {
    expect(topicCalendar({ event: 'ld' })).toBe('ld');
    expect(topicCalendar({ event: 'PF' })).toBe('pf');
    expect(topicCalendar({ event: 'cx' })).toBeNull();
    expect(topicCalendar({ event: '' })).toBeNull();
    expect(topicCalendar(null)).toBeNull();
  });

  it('puts LD rounds in two-month windows; August and late season join the ends', () => {
    const w = (iso: string): string => {
      const p = periodOf(at(iso), 'ld');
      return `${p.id} ${p.window}`;
    };
    expect(w('2025-08-30T12:00:00Z')).toBe('2025-1 Sep–Oct');
    expect(w('2025-10-31T12:00:00Z')).toBe('2025-1 Sep–Oct');
    expect(w('2025-11-01T12:00:00Z')).toBe('2025-2 Nov–Dec');
    expect(w('2026-01-10T12:00:00Z')).toBe('2025-3 Jan–Feb');
    expect(w('2026-04-30T12:00:00Z')).toBe('2025-4 Mar–Apr');
    expect(w('2026-05-02T12:00:00Z')).toBe('2025-4 Mar–Apr'); // TOC
    expect(periodOf(null, 'ld')).toEqual({ id: 'undated', window: 'Undated', order: -1 });
  });

  it('puts PF rounds in monthly windows, Nov–Dec and April on together', () => {
    const w = (iso: string): string => periodOf(at(iso), 'pf').window;
    expect(['2025-08-20', '2025-09-20', '2025-10-20', '2025-11-20', '2025-12-20', '2026-01-20', '2026-02-20', '2026-03-20', '2026-04-20', '2026-06-20'].map((d) => w(`${d}T12:00:00Z`))).toEqual([
      'Sep', 'Sep', 'Oct', 'Nov–Dec', 'Nov–Dec', 'Jan', 'Feb', 'Mar', 'Apr on', 'Apr on',
    ]);
  });
});

describe('topic periods', () => {
  it('lists only periods with rounds, newest first, with what was read there', () => {
    const periods = topicPeriods([ld], 'ld');
    expect(periods.map((p) => [p.id, p.window, p.rounds, p.affs, p.tournaments])).toEqual([
      ['2025-3', 'Jan–Feb', 3, ['Space Col'], ['Harvard', 'Emory']],
      ['2025-1', 'Sep–Oct', 3, ['De-Ext'], ['Grapevine', 'Valley']],
    ]);
    expect(topicLabel(periods[0]!)).toBe('Jan–Feb · Space Col · Harvard, Emory');
    expect(topicLabel(periods[1]!, 'De-ext')).toBe('De-ext (Sep–Oct) · Grapevine, Valley');
    expect(topicNameKey('hsld25', '2025-3')).toBe('hsld25:2025-3');
  });

  it('feeds only the chosen period into the doc', () => {
    const [jan] = teamsInPeriod([ld], 'ld', '2025-3');
    expect(jan!.rounds.map((r) => r.id).sort()).toEqual([8004, 8005, 8006]);
    expect(jan!.cites.map((c) => c.id).sort()).toEqual([9004, 9005, 9006]);
    const doc = buildScoutDoc({ kind: 'team', side: 'both', teams: [{ ...jan!, status: 'ok' }] });
    const blocks: string[] = [];
    doc.forEach((n) => {
      if (n.type.name === 'block') blocks.push(n.textContent);
    });
    expect(blocks).toEqual(['Space Col', 'Set Col K']);
    expect(doc.textContent).not.toContain('De-extinction');
  });

  it('PF: two months, two topics', () => {
    const round = (id: number, iso: string, tournament: string): CaselistRound => ({
      id, side: 'A', tournament, round: '1', opponent: '', judge: '', report: '', opensource: '', video: '', disclosedAt: at(iso),
    });
    const pf = { label: '', rounds: [round(1, '2026-01-10T12:00:00Z', 'Blake'), round(2, '2026-02-07T12:00:00Z', 'Stanford'), round(3, '2026-02-21T12:00:00Z', 'Stanford')], cites: [] };
    expect(topicPeriods([pf], 'pf').map((p) => topicLabel(p))).toEqual(['Feb · Stanford', 'Jan · Blake']);
  });
});
