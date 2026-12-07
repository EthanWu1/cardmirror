// @vitest-environment jsdom
/**
 * Save As dialog (2026-12 redesign): the name field holds the name only,
 * the extension is a segmented format control, a typed .cmir / .docx
 * picks the format, the primary reads "Save" for the full save and "Save
 * Custom" once a box leaves it, Esc cancels, the desktop-only folder
 * choice comes back on the result, and (2026-12 "one line") everything
 * past name, folder and Save sits under More options.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { openSaveAs } from '../../src/editor/save-as-ui.js';

afterEach(() => {
  document.body.innerHTML = '';
});

const q = <T extends Element>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`missing ${sel}`);
  return el;
};
const nameInput = (): HTMLInputElement => q('.pmd-save-as-input');
const saveBtn = (): HTMLButtonElement => q('button.pmd-save-as-save');
const submit = (): void => {
  q('form.pmd-save-as-body').dispatchEvent(new Event('submit', { cancelable: true }));
};
const pickFormat = (f: 'cmir' | 'docx'): void => {
  const radio = q<HTMLInputElement>(`input[type="radio"][value="${f}"]`);
  radio.checked = true;
  radio.dispatchEvent(new Event('change'));
};

describe('Save As dialog', () => {
  it('shows the name without its extension and the format as segments', async () => {
    const pending = openSaveAs({ initialFilename: '1AC.docx', defaultFormat: 'docx' });
    expect(nameInput().value).toBe('1AC');
    expect(q<HTMLInputElement>('input[value="docx"]').checked).toBe(true);
    expect(q('.pmd-save-as-hint').textContent).toContain('Word');
    pickFormat('cmir');
    expect(q('.pmd-save-as-hint').textContent).toContain('CardMirror');
    submit();
    const r = await pending;
    expect(r?.filename).toBe('1AC.cmir');
    expect(r?.format).toBe('cmir');
    expect(r?.folder).toBeNull();
  });

  it('a typed extension picks that format', async () => {
    const pending = openSaveAs({ initialFilename: 'doc', defaultFormat: 'cmir' });
    nameInput().value = 'Neg file.DOCX';
    submit();
    const r = await pending;
    expect(r?.format).toBe('docx');
    expect(r?.filename).toBe('Neg file.docx');
  });

  it('an empty name does not save', () => {
    let settled = false;
    void openSaveAs({ initialFilename: 'doc', defaultFormat: 'cmir' }).then(() => (settled = true));
    nameInput().value = '  .cmir ';
    submit();
    expect(document.querySelector('.pmd-save-as-dialog')).not.toBeNull();
    expect(settled).toBe(false);
  });

  it('the primary reads Save until a custom box leaves the full save', () => {
    void openSaveAs({ initialFilename: 'doc', defaultFormat: 'cmir' });
    expect(saveBtn().textContent).toBe('Save');
    const box = [...document.querySelectorAll<HTMLLabelElement>('label.pmd-save-as-option')]
      .find((l) => l.textContent?.trim() === 'Include analytics')!
      .querySelector('input')!;
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    expect(saveBtn().textContent).toBe('Save Custom');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(saveBtn().textContent).toBe('Save');
  });

  it('Escape cancels', async () => {
    const pending = openSaveAs({ initialFilename: 'doc', defaultFormat: 'cmir' });
    nameInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(await pending).toBeNull();
    expect(document.querySelector('.pmd-save-as-dialog')).toBeNull();
  });

  it('has no location section on a host without one (web)', () => {
    void openSaveAs({ initialFilename: 'doc', defaultFormat: 'cmir' });
    expect(document.querySelector('.pmd-save-as-location')).toBeNull();
  });

  it('offers the doc folder, recent folders as chips and Change…; returns the pick', async () => {
    const browse = vi.fn(async () => 'D:\\Picked');
    const pending = openSaveAs({
      initialFilename: 'doc',
      defaultFormat: 'cmir',
      location: { initial: 'C:\\Cases\\Aff', recent: ['C:\\Cases\\Aff', 'C:\\Cases\\Neg'], browse },
    });
    expect(q('.pmd-save-as-folder').textContent).toContain('C:\\Cases\\Aff');
    const chips = [...document.querySelectorAll<HTMLButtonElement>('.pmd-save-as-folder-chip')];
    expect(chips.map((c) => c.textContent)).toEqual(['Aff', 'Neg']);
    expect(chips[0]!.getAttribute('aria-pressed')).toBe('true');
    chips[1]!.click();
    expect(chips[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(q('.pmd-save-as-folder').textContent).toContain('C:\\Cases\\Neg');

    q<HTMLButtonElement>('button.pmd-save-as-change').click(); // Change… opens the system folder picker
    expect(browse).toHaveBeenCalledWith('C:\\Cases\\Neg');
    await new Promise((r) => setTimeout(r, 0));
    expect(q('.pmd-save-as-folder').textContent).toContain('D:\\Picked');
    submit();
    expect((await pending)?.folder).toBe('D:\\Picked');
  });
});

describe('Save As dialog — location edge cases', () => {
  it('a never-saved doc still gets a chip for its one recent folder', async () => {
    const pending = openSaveAs({
      initialFilename: 'doc',
      defaultFormat: 'cmir',
      location: { initial: null, recent: ['/Users/d/Cases/Aff'] },
    });
    expect(q('.pmd-save-as-folder').textContent).toBe('Choose in the next window');
    const chips = [...document.querySelectorAll<HTMLButtonElement>('.pmd-save-as-folder-chip')];
    expect(chips.map((c) => c.textContent)).toEqual(['Aff']);
    chips[0]!.click();
    submit();
    expect((await pending)?.folder).toBe('/Users/d/Cases/Aff');
  });

  it('without a folder picker, Change… opens More options at the recent folders', () => {
    void openSaveAs({
      initialFilename: 'doc',
      defaultFormat: 'cmir',
      location: { initial: 'C:\\Cases\\Aff', recent: ['C:\\Cases\\Neg'] },
    });
    q<HTMLButtonElement>('button.pmd-save-as-change').click();
    expect(q<HTMLElement>('.pmd-save-as-more').hidden).toBe(false);
    expect(document.activeElement?.textContent).toBe('Aff');
  });
});

describe('Save As dialog — one line (2026-12)', () => {
  it('shows only the name, the folder line and the buttons until More options opens', () => {
    void openSaveAs({
      initialFilename: 'doc',
      defaultFormat: 'cmir',
      location: { initial: 'C:\\Cases\\Aff', recent: ['C:\\Cases\\Neg'], browse: async () => null },
    });
    const panel = q<HTMLElement>('.pmd-save-as-more');
    const toggle = q<HTMLButtonElement>('button.pmd-save-as-more-toggle');
    // Copies, Include boxes and recent folders all live in the folded panel.
    for (const sel of ['.pmd-save-as-preset-btn', '.pmd-save-as-option', '.pmd-save-as-folder-chip']) {
      expect(panel.contains(q(sel)), sel).toBe(true);
    }
    expect(panel.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    toggle.click();
    expect(panel.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    expect(panel.hidden).toBe(true);
  });

  it('the format toggle sits inside the name box, and the tab order runs name, format, Change…, More options, Cancel, Save', () => {
    void openSaveAs({
      initialFilename: 'doc',
      defaultFormat: 'cmir',
      location: { initial: 'C:\\Cases\\Aff', recent: [], browse: async () => null },
    });
    expect(q('.pmd-save-as-name-row').contains(q('.pmd-save-as-format'))).toBe(true);
    const focusable = [...q('.pmd-save-as-dialog').querySelectorAll<HTMLElement>('input, button')].filter(
      (el) => !el.closest('[hidden]') && !(el instanceof HTMLInputElement && el.type === 'radio' && !el.checked),
    );
    const names = focusable.map((el) =>
      el instanceof HTMLInputElement ? (el.type === 'radio' ? 'format' : 'name') : el.textContent,
    );
    expect(names).toEqual(['name', 'format', 'Change…', 'More options', 'Cancel', 'Save']);
  });

  it('a preset still saves straight from the folded panel', async () => {
    const pending = openSaveAs({ initialFilename: 'Aff', defaultFormat: 'docx' });
    const send = [...document.querySelectorAll<HTMLButtonElement>('button.pmd-save-as-preset-btn')].find(
      (b) => b.textContent === 'Send Doc',
    )!;
    send.click();
    const r = await pending;
    expect(r?.presetCopy).toBe('sendDoc');
    expect(r?.format).toBe('docx');
  });
});
