// @vitest-environment jsdom
/**
 * Round navigation: Go to Card matching + jump, pinned cards (store, the
 * caret's card, the nav-pane list), the speech-doc toggle, and the ribbon
 * registration of the five commands.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { collectHeadings } from '../../src/editor/headings.js';
import { fuzzyScore, jumpToHeading, rankHeadings, cardCandidates } from '../../src/editor/go-to-card.js';
import {
  headingAtCaret,
  isPinned,
  locatePins,
  MAX_PINS_PER_DOC,
  pinsFor,
  setPinDocKeyResolver,
  toggleCardPin,
} from '../../src/editor/card-pins.js';
import { PinnedCardsStrip } from '../../src/editor/card-pins-ui.js';
import {
  installNavHistory,
  navHistory,
  navHistoryPlugin,
  navigateBack,
  noteViewSwitch,
  setNavRevealer,
} from '../../src/editor/nav-history.js';
import { runRoundNav, toggleSpeechDoc } from '../../src/editor/round-nav.js';
import { getSpeechDocResolver } from '../../src/editor/speech-doc-registry.js';
import {
  ROUND_NAV_COMMAND_IDS,
  roundNavDefaultKeys,
} from '../../src/editor/round-nav-commands.js';
import {
  DEFAULT_RIBBON_KEYS,
  RIBBON_COMMAND_ALIASES,
  RIBBON_COMMAND_IDS,
  RIBBON_COMMAND_LABELS,
  getRibbonCommand,
  type RibbonContext,
} from '../../src/editor/ribbon-commands.js';
import { RIBBON_GROUPS } from '../../src/editor/ribbon-groups.js';
import { settings } from '../../src/editor/settings.js';

const node = (name: string, attrs: Record<string, unknown> | null, content?: PMNode | PMNode[]): PMNode =>
  schema.nodes[name]!.create(attrs, content);

function card(id: string, tag: string, cite: string, body: string): PMNode {
  const citeMark = [schema.marks['cite_mark']!.create()];
  return node('card', null, [
    node('tag', { id }, schema.text(tag)),
    node('cite_paragraph', null, schema.text(cite, citeMark)),
    node('card_body', null, schema.text(body)),
  ]);
}

function roundDoc(): PMNode {
  return node('doc', null, [
    node('pocket', { id: 'p1' }, schema.text('1AC')),
    node('block', { id: 'b1' }, schema.text('Advantage One — Nuclear War')),
    card('t1', 'Nuclear war causes extinction', 'Smith 2024', 'body one'),
    card('t2', 'Escalation is likely', 'Jones 2023', 'body two'),
    node('block', { id: 'b2' }, schema.text('Advantage Two — Economy')),
    card('t3', 'Recession now', 'Lee 2025', 'body three'),
    node('paragraph', null, schema.text('a loose analytic paragraph')),
    card('t4', 'Economic decline causes war', 'Kim 2022', 'body four'),
  ]);
}

let active: EditorView | null = null;
const views: EditorView[] = [];
function mkView(doc = roundDoc()): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView(host, { state: EditorState.create({ doc, plugins: [navHistoryPlugin()] }) });
  views.push(view);
  return view;
}
function posOfId(doc: PMNode, id: string): number {
  let at = -1;
  doc.descendants((n, p) => {
    if (n.attrs['id'] === id) at = p;
    return at < 0;
  });
  return at;
}

beforeEach(() => {
  localStorage.clear();
  navHistory.clear();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  Element.prototype.scrollIntoView = () => {};
  installNavHistory({ getActiveView: () => active });
  setNavRevealer((v) => {
    const prev = active;
    active = v;
    noteViewSwitch(prev, v);
    return true;
  });
  setPinDocKeyResolver((v) => `doc:${views.indexOf(v)}`);
});

afterEach(() => {
  for (const v of views.splice(0)) {
    v.dom.parentElement?.remove();
    if (!v.isDestroyed) v.destroy();
  }
  active = null;
  setNavRevealer(null);
  vi.unstubAllGlobals();
});

describe('Go to Card matching', () => {
  it('fuzzy-matches words in order-independent, partial form', () => {
    expect(fuzzyScore('nuc war ext', 'Nuclear war causes extinction')).not.toBeNull();
    expect(fuzzyScore('extinction nuclear', 'Nuclear war causes extinction')).not.toBeNull();
    expect(fuzzyScore('nwce', 'Nuclear war causes extinction')).not.toBeNull(); // letters in order
    expect(fuzzyScore('zebra', 'Nuclear war causes extinction')).toBeNull();
  });

  it('ranks whole-word starts above mid-word and scattered matches', () => {
    const a = fuzzyScore('war', 'War causes extinction')!;
    const b = fuzzyScore('war', 'Forward deployment')!;
    expect(a).toBeGreaterThan(b);
  });

  it('ranks the best heading first, and finds a card by its cite', () => {
    const entries = collectHeadings(roundDoc());
    expect(rankHeadings('econ war', entries)[0]!.entry.text).toBe('Economic decline causes war');
    expect(rankHeadings('nuclear', entries)[0]!.entry.text).toBe('Nuclear war causes extinction');
    const byCite = rankHeadings('jones', entries);
    expect(byCite[0]!.entry.text).toBe('Escalation is likely');
    // A text match outranks a cite-only match.
    expect(rankHeadings('war', entries)[0]!.entry.text).not.toBe('Escalation is likely');
  });

  it('an empty query lists every heading in document order', () => {
    const entries = cardCandidates(roundDoc());
    expect(rankHeadings('', entries).map((m) => m.entry.text)).toEqual(entries.map((e) => e.text));
  });

  it('jumping puts the caret in the heading and records one Back entry', () => {
    const v = mkView();
    active = v;
    const target = rankHeadings('recession', cardCandidates(v.state.doc))[0]!.entry;
    expect(jumpToHeading(v, target.pos, target.id)).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('Recession now');
    expect(navHistory.back).toHaveLength(1);
    navigateBack();
    expect(v.state.selection.head).toBeLessThan(target.pos);
  });

  it('a stale position still finds the heading by id', () => {
    const v = mkView();
    active = v;
    const pos = posOfId(v.state.doc, 't4');
    v.dispatch(v.state.tr.insertText('xx', 2));
    expect(jumpToHeading(v, pos, 't4')).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('Economic decline causes war');
  });

  it('jumps into another open document, raising it', () => {
    const a = mkView();
    const b = mkView();
    active = a;
    expect(jumpToHeading(b, posOfId(b.state.doc, 't2'), 't2')).toBe(true);
    expect(active).toBe(b);
    expect(b.state.selection.$head.parent.textContent).toBe('Escalation is likely');
    navigateBack();
    expect(active).toBe(a);
  });
});

describe('pinned cards', () => {
  it('the caret\'s card is its tag, wherever in the card the caret is', () => {
    const v = mkView();
    const doc = v.state.doc;
    // Caret in the card body of t3.
    let bodyPos = -1;
    doc.descendants((n, p) => {
      if (n.type.name === 'card_body' && n.textContent === 'body three') bodyPos = p + 2;
      return bodyPos < 0;
    });
    const state = v.state.apply(v.state.tr.setSelection(TextSelection.create(doc, bodyPos)));
    expect(headingAtCaret(state)?.id).toBe('t3');
    // A loose paragraph belongs to the heading above it.
    let paraPos = -1;
    doc.descendants((n, p) => {
      if (n.type.name === 'paragraph') paraPos = p + 2;
      return paraPos < 0;
    });
    const s2 = v.state.apply(v.state.tr.setSelection(TextSelection.create(doc, paraPos)));
    expect(headingAtCaret(s2)?.id).toBe('t3');
    // On a block heading, the block.
    const s3 = v.state.apply(v.state.tr.setSelection(TextSelection.create(doc, posOfId(doc, 'b2') + 2)));
    expect(headingAtCaret(s3)?.id).toBe('b2');
  });

  it('pins persist per document and toggle', () => {
    expect(toggleCardPin('docA', 't1', 'Nuclear war')).toBe(true);
    expect(toggleCardPin('docB', 't9', 'Other')).toBe(true);
    expect(isPinned('docA', 't1')).toBe(true);
    expect(isPinned('docB', 't1')).toBe(false);
    expect(JSON.parse(localStorage.getItem('pmd-card-pins')!)['docA'].pins[0].id).toBe('t1');
    expect(toggleCardPin('docA', 't1', 'Nuclear war')).toBe(false);
    expect(pinsFor('docA')).toEqual([]);
  });

  it('caps pins per document, dropping the oldest', () => {
    for (let i = 0; i <= MAX_PINS_PER_DOC; i++) toggleCardPin('d', `id${i}`, `L${i}`);
    const pins = pinsFor('d');
    expect(pins).toHaveLength(MAX_PINS_PER_DOC);
    expect(pins[0]!.id).toBe('id1');
  });

  it('locates pins by id in one walk', () => {
    const v = mkView();
    const where = locatePins(v.state, new Set(['t2', 'b2', 'gone']));
    expect(where.get('t2')?.text).toBe('Escalation is likely');
    expect(where.get('b2')?.pos).toBe(posOfId(v.state.doc, 'b2'));
    expect(where.has('gone')).toBe(false);
  });

  it('the Pin command pins the caret card; the nav list shows it and jumps', () => {
    const v = mkView();
    active = v;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, posOfId(v.state.doc, 't2') + 3)));
    runRoundNav('togglePin');
    expect(isPinned('doc:0', 't2')).toBe(true);

    const strip = new PinnedCardsStrip();
    document.body.appendChild(strip.el);
    strip.attach(v);
    expect(strip.el.hidden).toBe(false);
    const jump = strip.el.querySelector<HTMLButtonElement>('.pmd-nav-pin-jump')!;
    expect(jump.textContent).toBe('Escalation is likely');
    // Move away, then click the pin.
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 2)));
    jump.click();
    expect(v.state.selection.$head.parent.textContent).toBe('Escalation is likely');
    // A deleted heading shows as gone (not clickable).
    const tPos = posOfId(v.state.doc, 't2');
    const $t = v.state.doc.resolve(tPos);
    v.dispatch(v.state.tr.delete($t.before(), $t.after()));
    strip.refresh();
    expect(strip.el.querySelector('.pmd-nav-pin-gone')).not.toBeNull();
    // Unpin from the list.
    strip.el.querySelector<HTMLButtonElement>('.pmd-nav-pin-remove')!.click();
    expect(strip.el.hidden).toBe(true);
    strip.destroy();
  });

  it('the list hides with navShowPinnedCards off', () => {
    const v = mkView();
    toggleCardPin('doc:0', 't1', 'x');
    const strip = new PinnedCardsStrip();
    strip.attach(v);
    expect(strip.el.hidden).toBe(false);
    settings.set('navShowPinnedCards', false);
    expect(strip.el.hidden).toBe(true);
    settings.set('navShowPinnedCards', true);
    expect(strip.el.hidden).toBe(false);
    strip.destroy();
  });
});

describe('speech-doc toggle', () => {
  afterEach(() => {
    const r = getSpeechDocResolver();
    r.setSpeechByUid(null);
    r.unregisterView('speech');
    r.unregisterView('work');
  });

  it('goes to the speech doc and back, each keeping its caret', async () => {
    const work = mkView();
    const speech = mkView();
    const r = getSpeechDocResolver();
    r.registerView('work', work);
    r.registerView('speech', speech);
    r.setSpeechByUid('speech');
    active = work;
    work.dispatch(work.state.tr.setSelection(TextSelection.create(work.state.doc, posOfId(work.state.doc, 't4') + 2)));
    speech.dispatch(speech.state.tr.setSelection(TextSelection.create(speech.state.doc, posOfId(speech.state.doc, 't1') + 2)));
    const workSel = work.state.selection;
    const speechSel = speech.state.selection;
    await toggleSpeechDoc();
    expect(active).toBe(speech);
    expect(speech.state.selection.eq(speechSel)).toBe(true);
    await toggleSpeechDoc();
    expect(active).toBe(work);
    expect(work.state.selection.eq(workSel)).toBe(true);
  });
});

describe('ribbon registration', () => {
  it('registers, labels, groups and aliases all five commands', () => {
    const placed = new Set(RIBBON_GROUPS.flatMap((g) => g.commands));
    for (const id of ROUND_NAV_COMMAND_IDS) {
      expect(RIBBON_COMMAND_IDS).toContain(id);
      expect(RIBBON_COMMAND_LABELS[id]).toBeTruthy();
      expect(RIBBON_COMMAND_ALIASES[id]?.length ?? 0).toBeGreaterThan(0);
      expect(placed.has(id)).toBe(true);
    }
    expect(RIBBON_GROUPS.find((g) => g.commands.includes('navigateBack'))?.title).toBe('Navigate');
  });

  it('Back / Forward default to Alt+Left/Right, Cmd+[ / ] on macOS; Go to Card to Mod-G', () => {
    expect(roundNavDefaultKeys(false).navigateBack).toBe('Alt-ArrowLeft');
    expect(roundNavDefaultKeys(false).navigateForward).toBe('Alt-ArrowRight');
    expect(roundNavDefaultKeys(true).navigateBack).toBe('Mod-[');
    expect(roundNavDefaultKeys(true).navigateForward).toBe('Mod-]');
    expect(DEFAULT_RIBBON_KEYS.goToCard).toBe('Mod-g');
  });

  it('no other command already owns those default keys', () => {
    const mine = new Set(ROUND_NAV_COMMAND_IDS as string[]);
    const keysOf = (spec: string | string[]) => (Array.isArray(spec) ? spec : [spec]).filter(Boolean);
    const taken = new Map<string, string>();
    for (const id of RIBBON_COMMAND_IDS) {
      if (mine.has(id)) continue;
      for (const k of keysOf(DEFAULT_RIBBON_KEYS[id])) taken.set(k.toLowerCase(), id);
    }
    for (const mac of [false, true]) {
      for (const k of Object.values(roundNavDefaultKeys(mac)).filter(Boolean)) {
        expect(taken.get(k.toLowerCase()), k).toBeUndefined();
      }
    }
  });

  it('routes each command to ctx.roundNav with its action, only when dispatching', () => {
    const calls: string[] = [];
    const ctx = { roundNav: (a: string) => calls.push(a) } as unknown as RibbonContext;
    const state = EditorState.create({ doc: roundDoc() });
    const cmd = getRibbonCommand('navigateBack', { ...ctx } as RibbonContext);
    expect(cmd(state)).toBe(true);
    expect(calls).toEqual([]);
    for (const id of ROUND_NAV_COMMAND_IDS) getRibbonCommand(id, ctx)(state, () => {});
    expect(calls).toEqual(['back', 'forward', 'goToCard', 'togglePin', 'toggleSpeechDoc']);
  });
});

describe('pins follow a document to its saved key', () => {
  it('moves pins from the session key to the path key on first save', async () => {
    const { pinDocKey } = await import('../../src/editor/card-pins.js');
    const v = mkView();
    let key = 'uid:1';
    setPinDocKeyResolver(() => key);
    expect(pinDocKey(v)).toBe('uid:1');
    toggleCardPin('uid:1', 't1', 'Nuclear war');
    key = 'path:/r/1ac.cmir';
    expect(pinDocKey(v)).toBe('path:/r/1ac.cmir');
    expect(isPinned('path:/r/1ac.cmir', 't1')).toBe(true);
    expect(pinsFor('uid:1')).toEqual([]);
  });
});
