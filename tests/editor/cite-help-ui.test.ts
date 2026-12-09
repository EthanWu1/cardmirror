// @vitest-environment jsdom
/**
 * Smart Cite Help in a live editor: the background check plugin and its
 * margin markers, the "Cites" list, and the three ribbon commands.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  CITE_CHECK_DELAY_MS,
  citeCheckPlugin,
  citeCheckState,
  closeCiteCheck,
  openCiteCheck,
} from '../../src/editor/cite-check-plugin.js';
import { CiteCheckStrip } from '../../src/editor/cite-check-ui.js';
import { settings } from '../../src/editor/settings.js';
import { showToast } from '../../src/editor/toast.js';
import {
  DEFAULT_RIBBON_KEYS,
  RIBBON_COMMAND_IDS,
  RIBBON_COMMAND_LABELS,
  getRibbonCommand,
} from '../../src/editor/ribbon-commands.js';
import { RIBBON_GROUPS } from '../../src/editor/ribbon-groups.js';

const cite = schema.marks['cite_mark']!.create();
const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, schema.text(t));
const citeP = (short: string, rest: string) => schema.nodes['cite_paragraph']!.create(null, [schema.text(short, [cite]), schema.text(rest)]);
const card = (...k: PMNode[]) => schema.nodes['card']!.createChecked(null, k);

const GOOD_REST = ' [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]';

function makeView(): EditorView {
  const doc = schema.nodes['doc']!.createChecked(null, [
    card(tag('Good card'), citeP('Smith 20', GOOD_REST), body('Evidence.')),
    card(tag('Missing cite'), body('Evidence with no cite at all.')),
    card(tag('Small fix'), citeP('Lee 20', ' [Ann Lee, "U," Example Review, 2020, https://example.com/b]'), body('More.')),
  ]);
  const el = document.createElement('div');
  document.body.appendChild(el);
  return new EditorView(el, { state: EditorState.create({ doc, plugins: [history(), citeCheckPlugin()] }) });
}

let view: EditorView;
beforeEach(() => {
  vi.mocked(showToast).mockClear();
  view = makeView();
});
afterEach(() => {
  view.destroy();
  settings.set('citeLiveMarkers', false);
  vi.useRealTimers();
});

const flags = (v: EditorView) => [...v.dom.querySelectorAll('[data-cite-flag]')].map((e) => `${e.getAttribute('data-cite-flag')}:${e.textContent}`);

describe('cite check plugin', () => {
  it('is inert by default: no check, no markers', () => {
    vi.useFakeTimers();
    view.dispatch(view.state.tr.insertText('x', 3));
    vi.advanceTimersByTime(CITE_CHECK_DELAY_MS * 3);
    expect(citeCheckState(view.state)!.reports).toBeNull();
    expect(flags(view)).toEqual([]);
  });

  it('Check Cites marks flagged cards; info-only cards get no marker', () => {
    const reports = openCiteCheck(view);
    expect(reports).toHaveLength(3);
    expect(flags(view)).toEqual(['error:Missing cite']);
    const el = view.dom.querySelector('[data-cite-flag]')!;
    expect(el.classList.contains('pmd-cite-flag-error')).toBe(true);
    expect(el.getAttribute('data-cite-issues')).toMatch(/No cite/);
  });

  it('re-checks after a pause in typing, not on the keystroke', () => {
    vi.useFakeTimers();
    openCiteCheck(view);
    // Break the good card's cite: delete its URL.
    let urlAt = -1;
    view.state.doc.descendants((n, pos) => {
      if (urlAt < 0 && n.isText && n.text!.includes('https://example.com/a')) urlAt = pos + n.text!.indexOf('https://example.com/a');
    });
    view.dispatch(view.state.tr.delete(urlAt, urlAt + 'https://example.com/a'.length));
    expect(citeCheckState(view.state)!.stale).toBe(true);
    // Markers map through the edit but the result isn't recomputed yet.
    expect(flags(view)).toEqual(['error:Missing cite']);
    vi.advanceTimersByTime(CITE_CHECK_DELAY_MS + 10);
    expect(citeCheckState(view.state)!.stale).toBe(false);
    expect(flags(view)).toEqual([`warn:Smith 20${GOOD_REST.replace('https://example.com/a', '')}`, 'error:Missing cite']);
  });

  it('closing the list drops the markers; live markers keep them', () => {
    openCiteCheck(view);
    closeCiteCheck(view);
    expect(flags(view)).toEqual([]);
    vi.useFakeTimers();
    settings.set('citeLiveMarkers', true);
    vi.advanceTimersByTime(CITE_CHECK_DELAY_MS + 10);
    expect(flags(view)).toEqual(['error:Missing cite']);
  });

  it('a cold background check runs in short idle slices, then lands whole', () => {
    const cards: PMNode[] = [];
    for (let i = 0; i < 1500; i++) {
      cards.push(card(tag(`Card ${i}`), citeP(`Smith${i} 20`, GOOD_REST), body('Evidence.')));
    }
    const big = schema.nodes['doc']!.createChecked(null, cards);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const queued: Array<(d: { timeRemaining(): number }) => void> = [];
    const w = window as unknown as Record<string, unknown>;
    w['requestIdleCallback'] = (cb: (d: { timeRemaining(): number }) => void) => queued.push(cb);
    w['cancelIdleCallback'] = () => {};
    vi.useFakeTimers();
    const v = new EditorView(el, { state: EditorState.create({ doc: big, plugins: [citeCheckPlugin()] }) });
    try {
      settings.set('citeLiveMarkers', true);
      vi.advanceTimersByTime(CITE_CHECK_DELAY_MS + 10);
      let slices = 0;
      while (queued.length > 0 && slices < 10_000) {
        slices++;
        // A timed-out callback: no idle time left, still makes progress.
        queued.shift()!({ timeRemaining: () => 0 });
      }
      expect(slices).toBeGreaterThan(1);
      const st = citeCheckState(v.state)!;
      expect(st.stale).toBe(false);
      expect(st.reports).toHaveLength(1500);
    } finally {
      v.destroy();
      delete w['requestIdleCallback'];
      delete w['cancelIdleCallback'];
    }
  });

  it('check results add no undo step', () => {
    openCiteCheck(view);
    expect(undo(view.state)).toBe(false);
  });
});

describe('Cites list', () => {
  function strip(): CiteCheckStrip {
    const s = new CiteCheckStrip();
    document.body.appendChild(s.el);
    s.attach(view);
    return s;
  }

  it('stays hidden until Check Cites runs, then lists what needs attention', () => {
    const s = strip();
    expect(s.el.hidden).toBe(true);
    openCiteCheck(view);
    expect(s.el.hidden).toBe(false);
    const rows = [...s.el.querySelectorAll('.pmd-nav-cite-tag')].map((e) => e.textContent);
    expect(rows).toEqual(['Missing cite']);
    expect(s.el.querySelector('.pmd-nav-cites-count')!.textContent).toBe('1 to check');
    // Small fixes are one click away.
    const tips = s.el.querySelector<HTMLButtonElement>('.pmd-nav-cites-tips')!;
    expect(tips.textContent).toBe('Small fixes (1)');
    tips.click();
    expect([...s.el.querySelectorAll('.pmd-nav-cite-tag')].map((e) => e.textContent)).toEqual(['Missing cite', 'Small fix']);
    s.destroy();
  });

  it('a row jumps to the card; Fix fixes that card in one undo step', () => {
    const s = strip();
    openCiteCheck(view);
    s.el.querySelector<HTMLButtonElement>('.pmd-nav-cites-tips')!.click();
    const rows = [...s.el.querySelectorAll<HTMLElement>('.pmd-nav-cite')];
    rows[0]!.querySelector<HTMLButtonElement>('.pmd-nav-cite-jump')!.click();
    expect(view.state.selection.$from.parent.textContent).toBe('Missing cite');
    const before = view.state.doc;
    rows[1]!.querySelector<HTMLButtonElement>('.pmd-nav-cite-fix')!.click();
    expect(view.state.doc.child(2).child(1).textContent).toMatch(/accessed \d+-\d+-\d{4}\]$/);
    expect(vi.mocked(showToast).mock.calls.at(-1)![0]).toMatch(/^Fixed 1 cite/);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(before)).toBe(true);
    s.destroy();
  });

  it('× closes the list', () => {
    const s = strip();
    openCiteCheck(view);
    s.el.querySelector<HTMLButtonElement>('.pmd-nav-cites-close')!.click();
    expect(s.el.hidden).toBe(true);
    expect(citeCheckState(view.state)!.listOpen).toBe(false);
    s.destroy();
  });
});

describe('ribbon commands', () => {
  it('are registered, labelled, grouped and bound', () => {
    for (const id of ['checkCites', 'fixCiteAtCursor', 'fixAllCites'] as const) {
      expect(RIBBON_COMMAND_IDS).toContain(id);
      expect(RIBBON_COMMAND_LABELS[id]).toBeTruthy();
      expect(RIBBON_GROUPS.some((g) => g.commands.includes(id))).toBe(true);
    }
    expect(DEFAULT_RIBBON_KEYS.fixCiteAtCursor).toBe('Mod-Alt-F8');
    const clashes = Object.entries(DEFAULT_RIBBON_KEYS).filter(([id, k]) => id !== 'fixCiteAtCursor' && ([] as string[]).concat(k).includes('Mod-Alt-F8'));
    expect(clashes).toEqual([]);
  });

  it('Check Cites opens the list and brings the nav pane forward', () => {
    let shown = 0;
    const ctx = { showNavPane: () => shown++ } as unknown as Parameters<typeof getRibbonCommand>[1];
    const cmd = getRibbonCommand('checkCites', ctx);
    expect(cmd(view.state, view.dispatch, view)).toBe(true);
    expect(shown).toBe(1);
    expect(citeCheckState(view.state)!.listOpen).toBe(true);
    expect(vi.mocked(showToast).mock.calls.at(-1)![0]).toMatch(/1 card needs attention/);
  });

  it('Fix Cite at Cursor and Fix All Cites run as one step each', () => {
    const inSmall = view.state.doc.child(0).nodeSize + view.state.doc.child(1).nodeSize + 3;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, inSmall)));
    const before = view.state.doc;
    getRibbonCommand('fixCiteAtCursor')(view.state, view.dispatch, view);
    expect(view.state.doc.eq(before)).toBe(false);
    undo(view.state, view.dispatch);
    expect(view.state.doc.eq(before)).toBe(true);
    getRibbonCommand('fixAllCites')(view.state, view.dispatch, view);
    expect(vi.mocked(showToast).mock.calls.at(-1)![0]).toMatch(/^Fixed 1 cite/);
  });
});
