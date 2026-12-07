// @vitest-environment jsdom
/**
 * The simplified ribbon: rarely used buttons moved into the File / Insert /
 * Format / Tools / View / More menus (static popovers in index.html, wired by
 * ribbon-menus.ts). These tests pin that nothing the old ribbon offered was
 * lost on the way, and that the menus behave.
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RIBBON_COMMAND_IDS } from '../../src/editor/ribbon-commands.js';
import {
  wireRibbonMenus,
  openRibbonMenu,
  showRibbonMenu,
  closeRibbonMenu,
  isRibbonMenuOpen,
} from '../../src/editor/ribbon-menus.js';

const html = readFileSync(join(__dirname, '..', '..', 'index.html'), 'utf8');
const ribbonHtml = html.slice(html.indexOf('<header id="ribbon">'), html.indexOf('</header>'));

function attrValues(attr: string): string[] {
  return [...ribbonHtml.matchAll(new RegExp(`${attr}="([^"]+)"`, 'g'))].map((m) => m[1]!);
}

describe('ribbon markup', () => {
  it('every menu row and key hint names a real command', () => {
    const known = new Set<string>(RIBBON_COMMAND_IDS);
    const bad = [...attrValues('data-rb-command'), ...attrValues('data-rb-key')].filter(
      (id) => !known.has(id),
    );
    expect(bad).toEqual([]);
  });

  it('every menu button opens a popover that exists', () => {
    const pops = attrValues('data-rb-pop');
    expect(pops.length).toBeGreaterThanOrEqual(6);
    for (const id of pops) expect(ribbonHtml).toContain(`id="${id}"`);
  });

  it('keeps every button the old ribbon had (now on the ribbon or in a menu)', () => {
    // Wired by id in index.ts / color-panel.ts / web-download.ts / ui-tour.ts.
    const kept = [
      'undo-btn', 'redo-btn', 'open-btn', 'new-btn', 'export-btn', 'autosave-btn',
      'speech-new-btn', 'speech-mark-btn', 'speech-send-cursor-btn', 'speech-send-end-btn',
      'qc-search-btn', 'qc-tagpicker-btn', 'qc-manage-btn', 'qc-add-btn',
      'style-pocket-btn', 'style-hat-btn', 'style-block-btn', 'style-tag-btn',
      'style-analytic-btn', 'style-undertag-btn',
      'cite-btn', 'underline-btn', 'emphasis-btn', 'normal-btn',
      'highlight-btn', 'highlight-picker-btn', 'shading-btn', 'shading-picker-btn',
      'fontcolor-btn', 'fontcolor-picker-btn', 'font-size-input', 'font-size-picker-btn',
      'font-size-up-btn', 'font-size-down-btn',
      'insert-image-btn', 'superscript-btn', 'subscript-btn', 'strikethrough-btn',
      'num-role-btn', 'num-sub-role-btn', 'num-restart-btn', 'num-visibility-btn',
      'paragraph-integrity-btn', 'plain-paste-toggle-btn',
      'read-mode-btn', 'reader-view-btn',
      'comments-toggle-btn', 'comments-add-btn', 'add-note-btn',
      'manage-flashcards-btn', 'create-flashcard-btn', 'ask-ai-btn',
      'custom-ribbon-panel', 'doc-name-chip',
      'download-app-btn', 'reference-btn', 'settings-btn', 'github-btn',
      'timer-toggle-btn', 'home-btn',
    ];
    const missing = kept.filter((id) => !ribbonHtml.includes(`id="${id}"`));
    expect(missing).toEqual([]);
  });

  it('the old Doc / Card / Table dropdown items are all menu rows now', () => {
    const rows = new Set(attrValues('data-rb-command'));
    const old = [
      // Doc
      'convertAnalyticsToTags', 'convertCitedAnalyticsToTags', 'fixFormattingGaps',
      'removeHyperlinks', 'linkUrls', 'standardizeHighlight', 'standardizeShading',
      'standardizeHighlightExcept', 'standardizeShadingExcept', 'selectSimilar',
      // Card
      'condenseDefault', 'condenseNoIntegrity', 'condenseNoIntegrityWithPilcrows',
      'condenseWithWarning', 'uncondense', 'createReference', 'extractUndertag',
      'lockHighlighting', 'highlightToShading', 'shadingToHighlight',
      // Table
      'insertTable', 'addRowBefore', 'addRowAfter', 'addColumnBefore', 'addColumnAfter',
      'deleteTableRow', 'deleteTableColumn', 'mergeTableCells', 'splitTableCell', 'deleteTable',
    ];
    expect(old.filter((id) => !rows.has(id))).toEqual([]);
  });

  it('shows the Verbatim keys F3–F12 on the ribbon face, in keyboard order', () => {
    // Styles render their keycap from applyFormattingPanel; the others
    // carry a data-rb-key hint. Check the visible order of the F-row.
    const order = [
      'condense-btn', 'style-pocket-btn', 'style-hat-btn', 'style-block-btn', 'style-tag-btn',
      'cite-btn', 'underline-btn', 'emphasis-btn', 'highlight-btn', 'normal-btn',
    ].map((id) => ribbonHtml.indexOf(`id="${id}"`));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('drops the duplicate / decorative header buttons from the ribbon face', () => {
    // GitHub + download stay reachable on the web edition, but only in the More menu.
    const more = ribbonHtml.slice(ribbonHtml.indexOf('id="rb-pop-more"'));
    expect(more).toContain('id="github-btn"');
    expect(more).toContain('id="download-app-btn"');
    expect(more).toContain('id="reference-btn"');
    // Home lives in the File menu.
    const file = ribbonHtml.slice(
      ribbonHtml.indexOf('id="rb-pop-file"'),
      ribbonHtml.indexOf('id="quickcards-stack"'),
    );
    expect(file).toContain('id="home-btn"');
  });
});

function mount(): void {
  document.body.innerHTML = `
    <header id="ribbon">
      <button id="t-file" data-rb-pop="pop-file" aria-expanded="false">File</button>
      <div id="pop-file" class="rb-pop" hidden>
        <button id="row-a" data-rb-command="cmdA"><kbd data-rb-key="cmdA"></kbd></button>
        <button id="row-b" data-rb-command="cmdB"><kbd data-rb-key="cmdB"></kbd></button>
        <button id="row-legacy">Legacy</button>
        <button id="row-toggle" role="menuitemcheckbox" data-rb-setting-toggle="ribbonCompact"></button>
        <button id="row-check" role="menuitemcheckbox" aria-pressed="false">Check</button>
        <div data-rb-keep-open><button id="row-keep">+</button></div>
      </div>
      <button id="t-tools" data-rb-pop="pop-tools" aria-expanded="false">Tools</button>
      <div id="pop-tools" class="rb-pop" hidden><button id="row-c">C</button></div>
    </header>
    <main id="outside"></main>`;
}

describe('ribbon menus', () => {
  const ran: string[] = [];
  const store: Record<string, boolean> = { ribbonCompact: false };
  const onOpen = vi.fn();
  const focused: boolean[] = [];

  beforeEach(() => {
    closeRibbonMenu();
    ran.length = 0;
    store['ribbonCompact'] = false;
    onOpen.mockClear();
    focused.length = 0;
    document.querySelectorAll('.pmd-color-picker').forEach((n) => n.remove());
    mount();
    wireRibbonMenus({
      runCommand: (id) => ran.push(id),
      isAvailable: (id) => id !== 'cmdB',
      keyLabelFor: (id) => (id === 'cmdA' ? 'F3' : ''),
      getSetting: (k) => store[k] ?? false,
      setSetting: (k, v) => {
        store[k] = v;
      },
      onOpen,
      focusEditor: () => {
        focused.push(true);
      },
    });
  });

  const el = (id: string) => document.getElementById(id)!;

  it('fills key hints and hides rows that cannot run here', () => {
    expect(el('row-a').querySelector('kbd')!.textContent).toBe('F3');
    expect(el('row-b').querySelector('kbd')!.classList.contains('rb-key-empty')).toBe(true);
    expect(el('row-b').classList.contains('rb-unavailable')).toBe(true);
    expect(el('row-a').classList.contains('rb-unavailable')).toBe(false);
  });

  it('opens on click, one at a time, and reports expanded state', () => {
    el('t-file').click();
    expect(el('pop-file').hidden).toBe(false);
    expect(el('t-file').getAttribute('aria-expanded')).toBe('true');
    expect(onOpen).toHaveBeenCalledWith('pop-file');
    el('t-tools').click();
    expect(el('pop-file').hidden).toBe(true);
    expect(el('t-file').getAttribute('aria-expanded')).toBe('false');
    expect(el('pop-tools').hidden).toBe(false);
    el('t-tools').click();
    expect(isRibbonMenuOpen()).toBe(false);
  });

  it('a command row runs its command and closes the menu', () => {
    el('t-file').click();
    el('row-a').click();
    expect(ran).toEqual(['cmdA']);
    expect(el('pop-file').hidden).toBe(true);
  });

  it('a legacy row (own click handler) also closes the menu', () => {
    const legacy = vi.fn();
    el('row-legacy').addEventListener('click', legacy);
    el('t-file').click();
    el('row-legacy').click();
    expect(legacy).toHaveBeenCalledOnce();
    expect(isRibbonMenuOpen()).toBe(false);
  });

  it('keep-open controls leave the menu up', () => {
    el('t-file').click();
    el('row-keep').click();
    expect(isRibbonMenuOpen()).toBe(true);
  });

  it('a setting toggle flips the setting and shows its state', () => {
    el('t-file').click();
    el('row-toggle').click();
    expect(store['ribbonCompact']).toBe(true);
    expect(el('row-toggle').getAttribute('aria-pressed')).toBe('true');
  });

  it('closes on an outside pointerdown and on Escape', () => {
    el('t-file').click();
    el('outside').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(isRibbonMenuOpen()).toBe(false);
    el('t-file').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isRibbonMenuOpen()).toBe(false);
  });

  it('opens by id for the bindable "open menu" commands', () => {
    openRibbonMenu('pop-tools');
    expect(el('pop-tools').hidden).toBe(false);
    expect(el('t-tools').getAttribute('aria-expanded')).toBe('true');
    showRibbonMenu('pop-tools');
    expect(isRibbonMenuOpen(), 'show never toggles closed').toBe(true);
  });

  it('leaves Escape to a picker opened from a row', () => {
    el('t-file').click();
    const picker = document.createElement('div');
    picker.className = 'pmd-color-picker';
    document.body.appendChild(picker);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isRibbonMenuOpen()).toBe(true);
    picker.remove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isRibbonMenuOpen()).toBe(false);
  });

  it('mirrors toggle state into aria-checked', async () => {
    expect(el('row-check').getAttribute('aria-checked')).toBe('false');
    el('row-check').setAttribute('aria-pressed', 'true');
    await Promise.resolve();
    expect(el('row-check').getAttribute('aria-checked')).toBe('true');
    el('t-file').click();
    el('row-toggle').click();
    expect(el('row-toggle').getAttribute('aria-checked')).toBe('true');
  });

  it('a row chosen by keyboard hands focus back to the document', () => {
    el('t-file').click();
    el('row-a').focus();
    el('row-a').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(focused).toEqual([true]);
    // A mouse click (detail 1) leaves focus alone — it never left the editor.
    el('t-file').click();
    el('row-a').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(focused).toEqual([true]);
  });
});

describe('simplified-ribbon default migration', () => {
  it('moves the old defaults once, then respects a later change', async () => {
    const { settings, migrateRibbonDefaults } = await import('../../src/editor/settings.js');
    expect(settings.get('formattingPanelMode')).toBe('both');
    expect(settings.get('showNumberingButtons')).toBe(false);
    expect(settings.get('ribbonCompact')).toBe(false);
    settings.set('formattingPanelMode', 'labels');
    settings.set('showNumberingButtons', true);
    migrateRibbonDefaults();
    expect(settings.get('formattingPanelMode')).toBe('both');
    expect(settings.get('showNumberingButtons')).toBe(false);
    settings.set('formattingPanelMode', 'labels');
    settings.set('showNumberingButtons', true);
    migrateRibbonDefaults();
    expect(settings.get('formattingPanelMode'), 'marker present: the choice sticks').toBe('labels');
    expect(settings.get('showNumberingButtons')).toBe(true);
  });
});
