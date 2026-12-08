// @vitest-environment jsdom

/**
 * The unsaved-changes dialog (promptSaveChanges, behind confirmCloseUnsaved
 * and New document): a titled question naming the file, a blue Save as the
 * default, Don't save set apart on the left, and the keyboard contract —
 * Enter = Save, Esc = Cancel, 1 / 2 / 3 = Save / Save As / Don't save, a
 * Tab-focused button answers Enter with its own choice. Also the shared
 * route-choice dialog: Cancel sits in the action row (it used to render
 * under the sticky row, hidden by its shadow) and the first choice is shown
 * as Enter's primary.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  promptSaveChanges,
  promptForRouteChoice,
  promptForChoice,
  messageClass,
} from '../../src/editor/text-prompt.js';

const key = (k: string, init: KeyboardEventInit = {}): void => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
};
const dialog = (): HTMLElement => document.querySelector<HTMLElement>('.pmd-route-dialog')!;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('promptSaveChanges', () => {
  it('names the file in the title and lays out the actions', () => {
    void promptSaveChanges({ fileName: 'Energy Aff.docx', saveAs: true });
    const d = dialog();
    expect(d.querySelector('.pmd-route-header')!.textContent).toBe('Save changes to “Energy Aff.docx”?');
    expect(d.getAttribute('role')).toBe('alertdialog');
    expect(d.getAttribute('aria-label')).toBe('Save changes to “Energy Aff.docx”?');
    const labels = [...d.querySelectorAll('.pmd-dialog-actions button')].map((b) => b.textContent);
    expect(labels).toEqual(["Don't save", 'Cancel', 'Save As…', 'Save']);
    const save = d.querySelector<HTMLElement>('[data-choice="save"]')!;
    expect(save.classList.contains('pmd-route-btn-primary')).toBe(true);
    const discard = d.querySelector<HTMLElement>('[data-choice="discard"]')!;
    expect(discard.classList.contains('pmd-dialog-btn-quiet')).toBe(true);
    key('Escape');
  });

  it('falls back to a generic title and hides Save As when not offered', () => {
    void promptSaveChanges({});
    expect(dialog().querySelector('.pmd-route-header')!.textContent).toBe('Save your changes?');
    expect(dialog().querySelector('[data-choice="saveAs"]')).toBeNull();
    key('Escape');
  });

  it('Enter saves, Escape cancels', async () => {
    const a = promptSaveChanges({ fileName: 'x', saveAs: true });
    key('Enter');
    expect(await a).toBe('save');
    expect(document.querySelector('.pmd-route-overlay')).toBeNull();
    const b = promptSaveChanges({ fileName: 'x', saveAs: true });
    key('Escape');
    expect(await b).toBe('cancel');
  });

  it('number keys pick Save / Save As / Don\'t save; modified digits pass through', async () => {
    const a = promptSaveChanges({ saveAs: true });
    key('1', { ctrlKey: true }); // a chord, not an answer
    expect(document.querySelector('.pmd-route-overlay')).not.toBeNull();
    key('2');
    expect(await a).toBe('saveAs');
    const b = promptSaveChanges({ saveAs: true });
    key('3');
    expect(await b).toBe('discard');
    const c = promptSaveChanges({}); // no Save As: 2 = Don't save
    key('2');
    expect(await c).toBe('discard');
  });

  it('Enter on a Tab-focused button picks that button', async () => {
    const p = promptSaveChanges({ saveAs: true });
    dialog().querySelector<HTMLButtonElement>('[data-choice="discard"]')!.focus();
    key('Enter');
    expect(await p).toBe('discard');
  });

  it('an auto-repeated Enter (key held from before) is not an answer', async () => {
    const p = promptSaveChanges({ saveAs: true });
    key('Enter', { repeat: true });
    expect(document.querySelector('.pmd-route-overlay')).not.toBeNull();
    key('Escape');
    expect(await p).toBe('cancel');
  });

  it('a backdrop click cancels', async () => {
    const p = promptSaveChanges({ saveAs: true });
    const overlay = document.querySelector<HTMLElement>('.pmd-route-overlay')!;
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(await p).toBe('cancel');
  });
});

describe('route-choice dialog', () => {
  it('puts Cancel in the action row and marks the first choice primary', async () => {
    const p = promptForRouteChoice({
      message: 'Close “Aff.docx”?',
      choices: [
        { value: 'keep', label: 'Close' },
        { value: 'end', label: 'End session', tone: 'danger' },
      ],
    });
    const row = dialog().querySelector('.pmd-route-buttons')!;
    expect(row.querySelector('.pmd-route-cancel')).not.toBeNull();
    const [first, second] = [...row.querySelectorAll('.pmd-route-btn')];
    expect(first!.classList.contains('pmd-route-btn-primary')).toBe(true);
    expect(second!.classList.contains('pmd-route-btn-primary')).toBe(false);
    key('Enter');
    expect(await p).toBe('keep');
  });

  it('Enter on a Tab-focused Cancel is left to the button, not taken as the first choice', async () => {
    const p = promptForRouteChoice({ message: 'Pick', choices: [{ value: 'a', label: 'A' }] });
    const cancel = dialog().querySelector<HTMLButtonElement>('.pmd-route-cancel')!;
    cancel.focus();
    key('Enter');
    expect(document.querySelector('.pmd-route-overlay')).not.toBeNull();
    cancel.click(); // what the browser's native Enter activation does
    expect(await p).toBeNull();
  });

  it('leaves caller-toned buttons alone', () => {
    void promptForRouteChoice({
      message: 'Pick',
      choices: [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B', tone: 'primary' },
      ],
    });
    const [a, b] = [...dialog().querySelectorAll('.pmd-route-btn')];
    expect(a!.classList.contains('pmd-route-btn-primary')).toBe(false);
    expect(b!.classList.contains('pmd-route-btn-primary')).toBe(true);
    key('Escape');
  });
});

describe('choice dialog', () => {
  it('shows only Enter\'s choice as primary', async () => {
    const p = promptForChoice({
      message: 'Alt text exists',
      choices: [
        { value: 'keep', label: 'Keep' },
        { value: 'regen', label: 'Regenerate', primary: true },
      ],
    });
    const [keep, regen] = [...dialog().querySelectorAll<HTMLElement>('.pmd-text-prompt-ok')];
    expect(keep!.classList.contains('pmd-dialog-btn-secondary')).toBe(true);
    expect(regen!.classList.contains('pmd-dialog-btn-secondary')).toBe(false);
    key('Enter');
    expect(await p).toBe('regen');
  });
});

describe('messageClass', () => {
  it('uses the title style only for a short untitled message', () => {
    expect(messageClass('Delete it?', false)).toBe('pmd-route-header');
    expect(messageClass('x'.repeat(120), false)).toContain('pmd-dialog-message');
    expect(messageClass('Line one\nLine two', false)).toContain('pmd-dialog-message');
    expect(messageClass('Anything', true)).toBe('pmd-choice-prompt-detail-inline');
  });
});
