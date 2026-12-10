// @vitest-environment jsdom
/**
 * Verba body markdown → a real CardMirror card (verba-cards.ts), and the
 * Cards tab's Verba section with a fake library bridge (no database).
 * Every card here is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));
vi.mock('../../src/editor/clipboard-write.js', () => ({
  CLIPBOARD_BUSY_MESSAGE: 'busy',
  writeClipboardText: vi.fn(async () => true),
  writeClipboardHtml: vi.fn(async () => true),
}));

import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import { parseVerbaBody, parseVerbaInline, verbaCardNode } from '../../src/editor/research/verba-cards.js';
import { __resetCardsTabForTests, mountCardsTab, TYPE_DEBOUNCE_MS } from '../../src/editor/research/research-cards-ui.js';
import type { VerbaApi, VerbaCard } from '../../src/editor/research/verba-api.js';

const marksOf = (card: PMNode, text: string): string[] => {
  let names: string[] | null = null;
  card.descendants((n) => {
    if (names === null && n.isText && n.text === text) names = n.marks.map((m) => m.type.name).sort();
  });
  if (names === null) throw new Error(`no text node "${text}"`);
  return names;
};

describe('Verba markdown', () => {
  it('reads highlight, underline, bold, bold+underline (emphasis) and the pilcrow', () => {
    const runs = parseVerbaInline('plain ==<u>hl und</u>== <u>und</u> **bold** **<u>emph</u>** ==**<u>all</u>**== ¶ end');
    const by = (t: string) => runs.find((r) => r.text === t)!;
    expect(by('hl und')).toMatchObject({ highlight: true, underline: true, bold: false });
    expect(by('und')).toMatchObject({ highlight: false, underline: true, bold: false });
    expect(by('bold')).toMatchObject({ bold: true, underline: false });
    expect(by('emph')).toMatchObject({ bold: true, underline: true, highlight: false });
    expect(by('all')).toMatchObject({ bold: true, underline: true, highlight: true });
    expect(by('¶')).toMatchObject({ pilcrow: true });
  });

  it('an unmatched marker is text, as Verba reads it', () => {
    expect(parseVerbaInline('a == b and 2 * 3').map((r) => r.text).join('')).toBe('a == b and 2 * 3');
    expect(parseVerbaInline('a == b and 2 * 3').every((r) => !r.highlight && !r.bold)).toBe(true);
  });

  it('blank lines split paragraphs; single newlines do not', () => {
    const paras = parseVerbaBody('First line\nsame paragraph\n\nSecond ==para==\n\n\n\n');
    expect(paras).toHaveLength(2);
    expect(paras[0]!.map((r) => r.text).join('')).toBe('First line same paragraph');
  });

  it('builds a real card: tag, cite with the cite mark on the short cite, body marks', () => {
    const card = verbaCardNode({
      tag: 'Zorbium tax cuts emissions',
      cite: 'Vale ’24 [Mira Vale, Professor of Invented Studies, “A Made-Up Title,” Imaginary Journal, 2024]',
      shortCite: "Vale '24",
      bodyMarkdown: 'A tax ==<u>cuts emissions</u>== <u>within years</u> and **<u>without</u>** **slowing** growth ¶ more.\n\nSecond paragraph.',
    });
    expect(card.type.name).toBe('card');
    expect(card.child(0).type.name).toBe('tag');
    expect(card.child(0).textContent).toBe('Zorbium tax cuts emissions');
    expect(card.child(1).type.name).toBe('cite_paragraph');
    expect(marksOf(card, 'Vale ’24')).toEqual(['cite_mark']);
    expect(card.child(2).type.name).toBe('card_body');
    expect(card.childCount).toBe(4);
    expect(marksOf(card, 'cuts emissions')).toEqual(['highlight', 'underline_mark']);
    expect(marksOf(card, 'within years')).toEqual(['underline_mark']);
    expect(marksOf(card, 'without')).toEqual(['emphasis_mark']);
    expect(marksOf(card, 'slowing')).toEqual(['bold']);
    expect(marksOf(card, '¶')).toEqual(['pilcrow_marker']);
    expect(card.textContent).not.toMatch(/==|\*\*|<u>|<\/u>/);
  });

  it('hostile HTML in the markdown stays literal text with no marks', () => {
    const md = '<script>alert(1)</script> <img src=x onerror=alert(2)> <u onclick="x()">clicky</u> <b>b</b> <PARAGRAPH> ==<u>real</u>==';
    const card = verbaCardNode({ tag: '<img src=x onerror=alert(3)>', cite: '<a href="javascript:x">Evil 23</a>', shortCite: '', bodyMarkdown: md });
    const body = card.child(2);
    expect(body.textContent).toContain('<script>alert(1)</script>');
    expect(body.textContent).toContain('<u onclick="x()">clicky</u>');
    expect(body.textContent).toContain('<PARAGRAPH>');
    expect(marksOf(card, 'real')).toEqual(['highlight', 'underline_mark']);
    // Only "real" carries marks; every other run in the body is plain.
    body.forEach((n) => {
      if (n.text !== 'real') expect(n.marks).toHaveLength(0);
    });
    expect(card.child(0).textContent).toBe('<img src=x onerror=alert(3)>');
    // Control characters are dropped.
    expect(verbaCardNode({ tag: 'a\u0000b', cite: '', shortCite: '', bodyMarkdown: 'x\u0007y' }).textContent).toBe('abxy');
  });
});

// ─── The Cards tab with a fake library ─────────────────────────────────

const VC = (over: Partial<VerbaCard> = {}): VerbaCard => ({
  id: 'v1',
  tag: 'Zorbium tax cuts emissions',
  cite: 'Vale ’24 [Mira Vale, Professor of Invented Studies, “A Made-Up Title,” Imaginary Journal, 2024]',
  shortCite: "Vale '24",
  school: 'Beta School',
  division: 'samplepolicy24',
  preview: 'A tax cuts emissions within years',
  bodyMarkdown: 'A tax ==<u>cuts emissions</u>== within years.',
  fullCite: true,
  otherSchools: 2,
  variants: 3,
  ...over,
});

function fakeVerba(cards: VerbaCard[]): VerbaApi & { calls: Array<{ q: string; strict: boolean; prefix: boolean; path: string | null }> } {
  const calls: Array<{ q: string; strict: boolean; prefix: boolean; path: string | null }> = [];
  return {
    calls,
    verbaCheck: async (p) => ({ ok: true, path: p ?? '' }),
    verbaSearch: async (p, q, strict, prefix) => {
      calls.push({ q, strict, prefix, path: p });
      return { ok: true, path: p ?? '', cards, ms: 1 };
    },
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function mount(verba: VerbaApi | null, query = 'zorbium tax') {
  const root = document.createElement('div');
  const form = document.createElement('form');
  const input = document.createElement('input');
  input.value = query;
  form.append(input);
  const papers = document.createElement('ol');
  root.append(form, papers);
  document.body.append(root);
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView(host, { state: EditorState.create({ doc }) });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
  const openSettings = vi.fn();
  const caseSearch = vi.fn(async () => []);
  const tab = mountCardsTab({ view, form, input, papers: [papers], enabled: true, deps: { verba, openSettings, search: caseSearch, signedIn: () => true } });
  return {
    root,
    input,
    form,
    view,
    openSettings,
    caseSearch,
    destroy: () => {
      tab.destroy();
      view.destroy();
      root.remove();
      host.remove();
    },
  };
}

type H = ReturnType<typeof mount>;
let h: H | null = null;
const cardsTab = (root: HTMLElement) => root.querySelector('#pmd-research-tab-cards') as HTMLButtonElement;
const named = (root: ParentNode, text: string) => Array.from(root.querySelectorAll('button')).filter((b) => b.textContent === text) as HTMLButtonElement[];

beforeEach(() => {
  __resetCardsTabForTests();
  settings.set('verbaLibraryPath', null);
  settings.set('verbaShowAll', false);
});
afterEach(() => {
  h?.destroy();
  h = null;
  settings.set('verbaLibraryPath', null);
  settings.set('verbaShowAll', false);
});

describe('Cards tab: your card library', () => {
  it('opening the tab searches the library (strict), not openCaselist; rows show tag, cite, school, division and other schools', async () => {
    const verba = fakeVerba([VC(), VC({ id: 'v2', tag: 'Short one', cite: "Orr '22", shortCite: "Orr '22", fullCite: false, otherSchools: 0 })]);
    h = mount(verba);
    cardsTab(h.root).click();
    await flush();
    expect(verba.calls).toEqual([{ q: 'zorbium tax', strict: true, prefix: false, path: null }]);
    expect(h.caseSearch).not.toHaveBeenCalled();
    const rows = h.root.querySelectorAll('.pmd-research-verba-card');
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(first.querySelector('.pmd-research-title')!.textContent).toBe('Zorbium tax cuts emissions');
    expect(first.querySelector('.pmd-research-card-cite')!.textContent).toBe("Vale '24 · Beta School · samplepolicy24");
    expect(first.textContent).toContain('also cut by 2 schools');
    expect(first.textContent).not.toContain('short cite only');
    expect((rows[1] as HTMLElement).textContent).toContain('short cite only');
    expect(h.root.querySelector('.pmd-research-verba-status')!.textContent).toBe('2 cards from your library.');
  });

  it('searches as you type while the tab is open (debounced, last word as a prefix)', async () => {
    vi.useFakeTimers();
    try {
      const verba = fakeVerba([VC()]);
      h = mount(verba, '');
      // Papers tab: typing asks nothing.
      h.input.value = 'zorb';
      h.input.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(TYPE_DEBOUNCE_MS + 10);
      expect(verba.calls).toHaveLength(0);
      cardsTab(h.root).click();
      await vi.advanceTimersByTimeAsync(5);
      verba.calls.length = 0;
      for (const v of ['zorbi', 'zorbium', 'zorbium ta']) {
        h.input.value = v;
        h.input.dispatchEvent(new Event('input'));
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(verba.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(TYPE_DEBOUNCE_MS);
      expect(verba.calls).toEqual([{ q: 'zorbium ta', strict: true, prefix: true, path: null }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late answer never replaces a newer one (empty box, cached topic)', async () => {
    const pending: Array<(cards: VerbaCard[]) => void> = [];
    const verba: VerbaApi = {
      verbaCheck: async (p) => ({ ok: true, path: p ?? '' }),
      verbaSearch: (p) => new Promise((resolve) => pending.push((cards) => resolve({ ok: true, path: p ?? '', cards, ms: 1 }))),
    };
    h = mount(verba);
    cardsTab(h.root).click();
    await flush();
    pending.shift()!([VC()]);
    await flush();
    expect(h.root.querySelectorAll('.pmd-research-verba-card')).toHaveLength(1);
    // A search goes out, then the box is emptied before it answers.
    h.input.value = 'zorbium tax war';
    h.form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    h.input.value = '';
    h.form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    pending.shift()!([VC({ id: 'late', tag: 'Late answer' })]);
    await flush();
    expect(h.root.querySelectorAll('.pmd-research-verba-card')).toHaveLength(0);
    // Back to the cached topic while another search is out: the cache stays.
    h.input.value = 'zorbium tax war';
    h.form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    h.input.value = 'zorbium tax';
    h.form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    pending.shift()!([VC({ id: 'late2', tag: 'Late answer two' })]);
    await flush();
    expect(h.root.querySelector('.pmd-research-verba-card .pmd-research-title')!.textContent).toBe('Zorbium tax cuts emissions');
  });

  it('Show all Verba cards turns the filters off and is remembered', async () => {
    const verba = fakeVerba([VC()]);
    h = mount(verba);
    cardsTab(h.root).click();
    await flush();
    const box = h.root.querySelector('.pmd-research-verba-all input') as HTMLInputElement;
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(verba.calls.map((c) => c.strict)).toEqual([true, false]);
    expect(settings.get('verbaShowAll')).toBe(true);
  });

  it('Insert puts the card at the cursor with its marks', async () => {
    h = mount(fakeVerba([VC()]));
    cardsTab(h.root).click();
    await flush();
    named(h.root.querySelector('.pmd-research-verba-card')!, 'Insert')[0]!.click();
    const cards: PMNode[] = [];
    h.view.state.doc.forEach((n) => {
      if (n.type.name === 'card') cards.push(n);
    });
    expect(cards).toHaveLength(1);
    expect(marksOf(cards[0]!, 'cuts emissions')).toEqual(['highlight', 'underline_mark']);
    expect(cards[0]!.child(0).textContent).toBe('Zorbium tax cuts emissions');
  });

  it('hostile text from the library is shown as text', async () => {
    h = mount(fakeVerba([VC({ tag: '<img src=x onerror="window.__vpwn=1">', school: '<script>window.__vpwn=2</script>', preview: '<iframe></iframe>' })]));
    cardsTab(h.root).click();
    await flush();
    const li = h.root.querySelector('.pmd-research-verba-card') as HTMLElement;
    expect(li.querySelector('img, script, iframe')).toBeNull();
    expect(li.querySelector('.pmd-research-title')!.textContent).toBe('<img src=x onerror="window.__vpwn=1">');
    expect((window as unknown as { __vpwn?: number }).__vpwn).toBeUndefined();
  });

  it('a missing or invalid library says so, with a Settings button', async () => {
    const verba: VerbaApi = {
      verbaCheck: async () => ({ ok: false, reason: 'missing', message: 'There is no file at that path.', path: 'x' }),
      verbaSearch: async () => ({ ok: false, reason: 'not-sqlite', message: 'That file is not a readable SQLite database.', path: 'x' }),
    };
    h = mount(verba);
    cardsTab(h.root).click();
    await flush();
    const st = h.root.querySelector('.pmd-research-verba-status') as HTMLElement;
    expect(st.textContent).toContain('That file is not a readable SQLite database.');
    named(st, 'Settings')[0]!.click();
    expect(h.openSettings).toHaveBeenCalledWith('verbaLibraryPath');
    expect(h.root.querySelectorAll('.pmd-research-verba-card')).toHaveLength(0);
  });

  it('turned off (empty path): nothing is asked', async () => {
    settings.set('verbaLibraryPath', '');
    const verba = fakeVerba([VC()]);
    h = mount(verba);
    cardsTab(h.root).click();
    await flush();
    expect(verba.calls).toHaveLength(0);
    expect(h.root.querySelector('.pmd-research-verba-status')!.textContent).toContain('off');
  });

  it('Settings: unset shows Verba’s usual place when it exists; a bad path says why', async () => {
    const { buildVerbaSettingsEditor } = await import('../../src/editor/research/verba-settings-ui.js');
    const asked: Array<string | null> = [];
    const api: VerbaApi = {
      verbaCheck: async (p) => {
        asked.push(p);
        if (p === null) return { ok: true, path: 'C:\\Users\\someone\\Desktop\\verba\\server\\data\\library.db' };
        return { ok: false, reason: 'no-cards', message: 'That database has no Verba card tables (cards and cards_fts).', path: p };
      },
      verbaSearch: async () => ({ ok: true, path: '', cards: [], ms: 0 }),
    };
    const row = document.createElement('div');
    const ed = buildVerbaSettingsEditor(row, api);
    document.body.append(ed);
    await flush();
    const input = ed.querySelector('input') as HTMLInputElement;
    expect(asked).toEqual([null]);
    expect(input.value).toContain('library.db');
    input.value = 'C:\\elsewhere\\notes.db';
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(settings.get('verbaLibraryPath')).toBe('C:\\elsewhere\\notes.db');
    expect(ed.querySelector('.pmd-verba-status')!.textContent).toContain('cards_fts');
    ed.remove();
  });

  it('no bridge (web edition): the library section is hidden', async () => {
    h = mount(null);
    cardsTab(h.root).click();
    await flush();
    expect((h.root.querySelector('.pmd-research-verba') as HTMLElement).hidden).toBe(true);
  });
});
