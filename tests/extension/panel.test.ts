// @vitest-environment jsdom
/** Cut to CardMirror side panel: the draft card under the clean-up
 *  toggles, restoring a removed piece, the cite mark after an edit, what
 *  goes to the app, and the review view (invented page). */
import { describe, expect, it } from 'vitest';
import { collect } from '../../apps/extension/src/collect';
import {
  bodyFromEditor,
  draftBody,
  draftCountLine,
  newDraft,
  outgoing,
  remarkCite,
  shownCite,
  toggleRestored,
  withOptions,
  type CardDraft,
} from '../../apps/extension/src/panel-logic';
import { readBody, renderBody, renderCite, renderReview } from '../../apps/extension/src/panel-view';
import { validateCardsPayload } from '../../apps/desktop/src/ext-bridge';

const PAGE = `<!doctype html><html><head><title>Storage Lags | The Lantern</title></head><body><article id="art">
<p id="p1">Batteries filled the evening gap.<sup>1</sup></p>
<div class="ad-slot"><p>Advertisement: Buy Widgets</p></div>
<h2>Why it matters</h2>
<p>Prices fell <a href="#fn2">[2]</a>as supply grew.</p>
<figure><img src="c.png"><figcaption>Figure 2: Evening load</figcaption></figure>
<p id="p9">Operators expect more next year.</p>
</article></body></html>`;

function draft(): CardDraft {
  document.open();
  document.write(PAGE);
  document.close();
  const r = document.createRange();
  r.setStart(document.getElementById('p1')!.firstChild!, 0);
  r.setEnd(document.getElementById('p9')!.firstChild!, 32);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
  const c = collect(document, sel, 'https://lantern.example/storage');
  return newDraft({ id: 'cut1', at: 0, collected: c })!;
}

describe('the draft card', () => {
  it('cleans by default and says what it removed', () => {
    const d = draft();
    expect(draftBody(d)).toBe('Batteries filled the evening gap.\nPrices fell as supply grew.\n<<Figure 2 Omitted>>\nOperators expect more next year.');
    expect(draftCountLine(d)).toBe('Removed: 1 ad, 1 heading, 2 footnote markers. Omitted: 1 figure.');
  });

  it('each toggle changes the body; Clean up off gives the raw selection', () => {
    const d = draft();
    expect(draftBody(withOptions(d, { keepHeadings: true }))).toContain('\nWhy it matters\n');
    expect(draftBody(withOptions(d, { keepFootnotes: true }))).toContain('gap.1');
    expect(draftBody(withOptions(d, { figures: 'include' }))).toContain('\nFigure 2: Evening load\n');
    const off = withOptions(d, { enabled: false });
    expect(draftBody(off)).toBe(d.selection.text);
    expect(draftCountLine(off)).toMatch(/Clean-up is off/);
  });

  it('a removed piece can be restored, and removed again', () => {
    const d = draft();
    const ad = d.selection.clean.segs.find((s) => s.e?.kind === 'ad')!.e!.id;
    const back = toggleRestored(d, ad);
    expect(draftBody(back)).toContain('Advertisement: Buy Widgets');
    expect(draftCountLine(back)).not.toMatch(/ad\b/);
    expect(draftBody(toggleRestored(back, ad))).toBe(draftBody(d));
  });

  it('an edited body wins until an option changes', () => {
    const d = { ...draft(), bodyEdit: 'My own words.' };
    expect(draftBody(d)).toBe('My own words.');
    expect(withOptions(d, { keepHeadings: true }).bodyEdit).toBeNull();
  });
});

describe('the cite', () => {
  const app = { text: 'Quill 25 [Mara Quill, “Storage Lags,” The Lantern, 4-28-2025]', markFrom: 0, markTo: 8 };
  it('keeps the mark on the same words after an edit', () => {
    expect(remarkCite(app, 'Quill 25 [Mara Quill, fellow, “Storage Lags”]')).toEqual({ text: 'Quill 25 [Mara Quill, fellow, “Storage Lags”]', markFrom: 0, markTo: 8 });
    expect(remarkCite(app, 'Ed. Quill 25 [x]').markFrom).toBe(4);
  });
  it('falls back to the part before " [" or the first comma', () => {
    expect(remarkCite(app, 'Vance 24 [other]')).toMatchObject({ markFrom: 0, markTo: 8 });
    expect(remarkCite(null, 'Teo Vance, Lantern, 2024')).toMatchObject({ markFrom: 0, markTo: 9 });
  });
  it('the app’s cite is shown until the user edits it; only an edit is sent', () => {
    const d = { ...draft(), cite: app };
    expect(shownCite(d)).toEqual(app);
    const plain = outgoing(d);
    expect('card' in plain && plain.card.cite).toBeFalsy();
    const edited = outgoing({ ...d, citeEdit: 'Quill 25 [edited]', tag: '  Storage   lags  ', pageNumber: '12<script>' });
    if ('error' in edited) throw new Error(edited.error);
    expect(edited.card.cite).toEqual({ text: 'Quill 25 [edited]', markFrom: 0, markTo: 8 });
    expect(edited.card.tag).toBe('Storage lags');
    expect(edited.page.pageNumber).toBe('12script');
    expect(validateCardsPayload({ target: 'document', page: edited.page, cards: [edited.card] }).ok).toBe(true);
  });
  it('an empty body is not sent', () => {
    expect(outgoing({ ...draft(), bodyEdit: '  ' })).toEqual({ error: 'The body is empty.' });
  });
});

describe('the panel view', () => {
  it('draws the cite with its mark bold, and the body as paragraphs', () => {
    const el = document.createElement('div');
    renderCite(el, { text: 'Quill 25 [rest]', markFrom: 0, markTo: 8 });
    expect(el.querySelector('b')?.textContent).toBe('Quill 25');
    expect(el.textContent).toBe('Quill 25 [rest]');
    const body = document.createElement('div');
    renderBody(body, 'One.\nTwo.');
    expect(Array.from(body.querySelectorAll('p'), (p) => p.textContent)).toEqual(['One.', 'Two.']);
    expect(bodyFromEditor(readBody(body))).toBe('One.\nTwo.');
  });

  it('the review view shows every removed piece in place and restores on click', () => {
    let d = draft();
    const el = document.createElement('div');
    const draw = (): void =>
      renderReview(el, d, (id) => {
        d = toggleRestored(d, id);
        draw();
      });
    draw();
    const removed = Array.from(el.querySelectorAll('button.rm'));
    expect(removed.map((b) => b.getAttribute('data-kind'))).toEqual(['footnote', 'ad', 'heading', 'footnote', 'figure']);
    expect(el.querySelector('button[data-kind="figure"] ins')?.textContent).toBe('<<Figure 2 Omitted>>');
    (el.querySelector('button[data-kind="ad"]') as HTMLButtonElement).click();
    expect(el.querySelector('button[data-kind="ad"]')?.className).toBe('rs');
    expect(draftBody(d)).toContain('Advertisement: Buy Widgets');
    expect(el.querySelector('button[data-kind="ad"]')?.getAttribute('aria-label')).toMatch(/kept.*Remove again/);
  });
});
