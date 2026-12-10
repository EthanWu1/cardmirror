/**
 * Settings → Cites → Cite format: presets, the element list (on/off, move
 * up/down), the layout options, a live preview of an invented cite with
 * the Cite-marked part in bold, and "Reset to default".
 */

import { settings } from './settings.js';
import {
  CITE_ELEMENT_LABELS,
  SAMPLE_CITE,
  defaultCiteFormat,
  sameCiteFormat,
  sanitizeCiteFormat,
  type CiteFormat,
} from './cite-format.js';
import { buildCite } from './card-from-url.js';
import './cite-format-ui.css';

/** The presets: the default format, and the app's classic styles. */
export type CitePreset = 'default' | 'classic-yy' | 'classic-apos' | 'classic-yyyy' | 'custom';

export const CITE_PRESETS: ReadonlyArray<{ value: Exclude<CitePreset, 'custom'>; label: string }> = [
  { value: 'default', label: 'Default — Mara Quill ’25. Quals. “Title.” Publication. April 28, 2025. URL.' },
  { value: 'classic-yy', label: 'Classic — Quill 25 [Mara Quill, Quals, "Title," Publication, date, URL, accessed …]' },
  { value: 'classic-apos', label: "Classic — Quill '25 [Mara Quill, Quals, …]" },
  { value: 'classic-yyyy', label: 'Classic — Quill 2025 [Mara Quill, Quals, …]' },
];

/** Which preset the current settings match. */
export function currentPreset(): CitePreset {
  if (settings.get('citeStyle') === 'classic') {
    const s = settings.get('citeShortFormat');
    return s === 'apos' ? 'classic-apos' : s === 'yyyy' ? 'classic-yyyy' : 'classic-yy';
  }
  return sameCiteFormat(settings.get('citeFormat'), defaultCiteFormat()) ? 'default' : 'custom';
}

/** Apply a preset: the default format, or a classic style. */
export function applyCitePreset(p: Exclude<CitePreset, 'custom'>): void {
  if (p === 'default') {
    settings.set('citeFormat', defaultCiteFormat());
    settings.set('citeStyle', 'standard');
    return;
  }
  settings.set('citeShortFormat', p === 'classic-apos' ? 'apos' : p === 'classic-yyyy' ? 'yyyy' : 'yy');
  settings.set('citeStyle', 'classic');
}

/** The preview cite for the current settings: text and the marked span. */
export function previewCite(now: Date = new Date()): { text: string; markFrom: number; markTo: number } {
  const style = settings.get('citeStyle');
  const c = buildCite({ ...SAMPLE_CITE, authors: [...SAMPLE_CITE.authors], date: SAMPLE_CITE.date }, {
    shortFormat: settings.get('citeShortFormat'),
    dateFormat: settings.get('citeDateFormat'),
    now,
    style,
    format: settings.get('citeFormat'),
  });
  return { text: c.text, markFrom: c.markFrom, markTo: c.markTo };
}

function update(change: (f: CiteFormat) => void): void {
  const f = sanitizeCiteFormat(settings.get('citeFormat'));
  change(f);
  settings.set('citeFormat', sanitizeCiteFormat(f));
  if (settings.get('citeStyle') !== 'standard') settings.set('citeStyle', 'standard');
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function selectRow<T extends string>(label: string, options: ReadonlyArray<[T, string]>, get: () => T, set: (v: T) => void): HTMLElement {
  const row = el('label', 'pmd-citefmt-row');
  row.appendChild(el('span', 'pmd-citefmt-label', label));
  const sel = el('select', 'pmd-citefmt-select');
  for (const [v, l] of options) {
    const o = el('option', undefined, l);
    o.value = v;
    sel.appendChild(o);
  }
  sel.value = get();
  sel.addEventListener('change', () => set(sel.value as T));
  row.appendChild(sel);
  return row;
}

function checkRow(label: string, get: () => boolean, set: (v: boolean) => void): HTMLElement {
  const row = el('label', 'pmd-citefmt-row pmd-citefmt-check');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = get();
  box.addEventListener('change', () => set(box.checked));
  row.appendChild(box);
  row.appendChild(el('span', 'pmd-citefmt-label', label));
  return row;
}

function numberRow(label: string, min: number, max: number, get: () => number, set: (v: number) => void): HTMLElement {
  const row = el('label', 'pmd-citefmt-row');
  row.appendChild(el('span', 'pmd-citefmt-label', label));
  const input = el('input', 'pmd-citefmt-number');
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.value = String(get());
  input.addEventListener('change', () => {
    const n = Number(input.value);
    if (Number.isFinite(n)) set(Math.min(max, Math.max(min, Math.round(n))));
  });
  row.appendChild(input);
  return row;
}

function textRow(label: string, maxLength: number, get: () => string, set: (v: string) => void): HTMLElement {
  const row = el('label', 'pmd-citefmt-row');
  row.appendChild(el('span', 'pmd-citefmt-label', label));
  const input = el('input', 'pmd-citefmt-text');
  input.type = 'text';
  input.maxLength = maxLength;
  input.value = get();
  input.addEventListener('change', () => set(input.value));
  row.appendChild(input);
  return row;
}

/** The whole Cite format editor for the settings row. */
export function buildCiteFormatEditor(): HTMLElement {
  const wrap = el('div', 'pmd-citefmt');

  const render = (): void => {
    wrap.replaceChildren();
    const f = sanitizeCiteFormat(settings.get('citeFormat'));
    const preset = currentPreset();

    // Presets + reset.
    const top = el('div', 'pmd-citefmt-top');
    const presetRow = el('label', 'pmd-citefmt-row');
    presetRow.appendChild(el('span', 'pmd-citefmt-label', 'Preset'));
    const sel = el('select', 'pmd-citefmt-select pmd-citefmt-preset');
    for (const p of CITE_PRESETS) {
      const o = el('option', undefined, p.label);
      o.value = p.value;
      sel.appendChild(o);
    }
    if (preset === 'custom') {
      const o = el('option', undefined, 'Custom (your changes)');
      o.value = 'custom';
      o.disabled = true;
      sel.appendChild(o);
    }
    sel.value = preset;
    sel.addEventListener('change', () => {
      if (sel.value !== 'custom') applyCitePreset(sel.value as Exclude<CitePreset, 'custom'>);
    });
    presetRow.appendChild(sel);
    top.appendChild(presetRow);
    const reset = el('button', 'pmd-citefmt-reset', 'Reset to default');
    reset.type = 'button';
    reset.disabled = preset === 'default';
    reset.addEventListener('click', () => applyCitePreset('default'));
    top.appendChild(reset);
    wrap.appendChild(top);

    // Live preview.
    const prev = previewCite();
    const box = el('div', 'pmd-citefmt-preview');
    box.setAttribute('aria-label', 'Preview of a sample cite');
    box.appendChild(document.createTextNode(prev.text.slice(0, prev.markFrom)));
    box.appendChild(el('strong', undefined, prev.text.slice(prev.markFrom, prev.markTo)));
    box.appendChild(document.createTextNode(prev.text.slice(prev.markTo)));
    wrap.appendChild(box);

    if (settings.get('citeStyle') === 'classic') {
      wrap.appendChild(el('p', 'pmd-citefmt-note', 'Classic cites follow the Short cite format and Cite date format settings below. Pick Default or change any option here to use your own format.'));
    }

    // Elements: the oral cite first, then the movable ones.
    const list = el('div', 'pmd-citefmt-elements');
    list.appendChild(el('div', 'pmd-citefmt-heading', 'Parts, in order'));
    const oral = el('div', 'pmd-citefmt-element');
    const oralBox = el('input');
    oralBox.type = 'checkbox';
    oralBox.checked = true;
    oralBox.disabled = true;
    oralBox.title = 'The oral cite always comes first: it is read aloud and carries the Cite style.';
    oral.appendChild(oralBox);
    oral.appendChild(el('span', 'pmd-citefmt-label', 'Oral cite (Last ’YY), always first'));
    list.appendChild(oral);
    f.elements.forEach((e, i) => {
      const row = el('div', 'pmd-citefmt-element');
      const on = el('input');
      on.type = 'checkbox';
      on.checked = e.on;
      on.setAttribute('aria-label', `Show ${CITE_ELEMENT_LABELS[e.key]}`);
      on.addEventListener('change', () => update((g) => (g.elements[i]!.on = on.checked)));
      row.appendChild(on);
      row.appendChild(el('span', 'pmd-citefmt-label', CITE_ELEMENT_LABELS[e.key]));
      for (const [dir, glyph, name] of [[-1, '↑', 'up'], [1, '↓', 'down']] as const) {
        const b = el('button', 'pmd-citefmt-move', glyph);
        b.type = 'button';
        b.setAttribute('aria-label', `Move ${CITE_ELEMENT_LABELS[e.key]} ${name}`);
        b.disabled = i + dir < 0 || i + dir >= f.elements.length;
        b.addEventListener('click', () =>
          update((g) => {
            const [m] = g.elements.splice(i, 1);
            g.elements.splice(i + dir, 0, m!);
          }),
        );
        row.appendChild(b);
      }
      list.appendChild(row);
    });
    wrap.appendChild(list);

    const opts = el('div', 'pmd-citefmt-options');
    opts.appendChild(checkRow('First name before the last name', () => f.firstName, (v) => update((g) => (g.firstName = v))));
    opts.appendChild(selectRow('Year', [['apos', '’25'], ['yy', '25'], ['yyyy', '2025']] as const, () => f.yearForm, (v) => update((g) => (g.yearForm = v))));
    opts.appendChild(checkRow('Month-day for recent sources (’5-9)', () => f.monthDay, (v) => update((g) => (g.monthDay = v))));
    opts.appendChild(numberRow('Recent means within (months)', 1, 12, () => f.monthDayWindow, (v) => update((g) => (g.monthDayWindow = v))));
    opts.appendChild(
      selectRow('Date', [['long', 'April 28, 2025'], ['mdy-dash', '4-28-2025'], ['iso', '2025-04-28'], ['year', 'Year only']] as const, () => f.dateForm, (v) => update((g) => (g.dateForm = v))),
    );
    opts.appendChild(selectRow('After each part', [['period', 'Period (Part. Part.)'], ['comma', 'Comma (Part, Part.)']] as const, () => f.separator, (v) => update((g) => (g.separator = v))));
    opts.appendChild(selectRow('Title quotes', [['curly', '“Curly”'], ['straight', '"Straight"'], ['none', 'None']] as const, () => f.titleQuotes, (v) => update((g) => (g.titleQuotes = v))));
    opts.appendChild(numberRow('Authors listed before “et. al.”', 1, 10, () => f.maxAuthors, (v) => update((g) => (g.maxAuthors = v))));
    opts.appendChild(textRow('“et. al.” text', 20, () => f.etAl, (v) => update((g) => (g.etAl = v))));
    opts.appendChild(
      selectRow('Co-authors', [['listed', 'Listed, each with qualifications'], ['short', 'In the oral cite: Quill & Vance ’25']] as const, () => f.coauthors, (v) => update((g) => (g.coauthors = v))),
    );
    opts.appendChild(
      selectRow(
        'Cite style covers',
        [['last-year', 'Last ’YY (default)'], ['last', 'Last name only'], ['last-fullyear', 'Last + full year (Quill 2025)'], ['name', 'Whole author name and year']] as const,
        () => f.markScope,
        (v) => update((g) => (g.markScope = v)),
      ),
    );
    opts.appendChild(checkRow('Clean tracking codes out of URLs', () => f.sanitizeUrls, (v) => update((g) => (g.sanitizeUrls = v))));
    opts.appendChild(numberRow('Qualifications limit (characters, 0 = none)', 0, 400, () => f.qualMax, (v) => update((g) => (g.qualMax = v))));
    opts.appendChild(
      selectRow(
        'Author with no qualifications found',
        [['placeholder', 'Write “[Qualifications]” to fill in'], ['omit', 'Leave them out']] as const,
        () => f.missingQual,
        (v) => update((g) => (g.missingQual = v)),
      ),
    );
    wrap.appendChild(opts);
  };

  render();
  const off = settings.subscribe(() => {
    if (!wrap.isConnected && wrap.dataset['mounted'] === '1') {
      off();
      return;
    }
    if (wrap.isConnected) wrap.dataset['mounted'] = '1';
    // Keep focus on the control being used across the re-render.
    const active = document.activeElement;
    const path = active && wrap.contains(active) ? [...wrap.querySelectorAll('input, select, button')].indexOf(active as Element) : -1;
    render();
    if (path >= 0) (wrap.querySelectorAll('input, select, button')[path] as HTMLElement | undefined)?.focus();
  });
  return wrap;
}
