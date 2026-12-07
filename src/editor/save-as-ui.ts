/**
 * Save As modal. Promise-based — resolves with the user's chosen
 * filename + format + export options, or `null` if they cancelled.
 *
 * Two output formats:
 *   - `cmir` — CardMirror native (lossless JSON, no Verbatim round-
 *     trip). Recommended for docs that live entirely in CardMirror.
 *   - `docx` — Microsoft Word / Verbatim. Use for sharing with
 *     teammates still on Verbatim, or for any tournament-day round
 *     where the receiving party needs Word.
 *
 * Layout ("One line", 2026-12): three lines by default, like a
 * command-palette prompt or the compact macOS save sheet.
 *   1. The name field (name selected), with the format as a small
 *      .cmir | .docx toggle inside the field's right end. What the
 *      format is for is announced (and shown as the toggle's tooltip).
 *   2. A quiet line: the folder the system Save window opens in, with a
 *      "Change…" link (desktop only, when the host passes `location`),
 *      and the "More options" disclosure.
 *   3. Cancel, then the primary Save (Enter). Save is the As-Is save:
 *      everything in the document, unless the Include boxes say
 *      otherwise, when it reads "Save Custom".
 * More options (folded): recent folders as chips, the one-click copies
 * for others (Send Doc / Read Doc / Marked Doc), and the Include boxes.
 */

import { settings } from './settings.js';
import type { NumberingExportMode } from './numbering-bake.js';
import { icon } from './icons';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { installModalKeys, captureFocusForDialog } from './text-prompt.js';
import { isBackdropClick } from './backdrop-click.js';

export type SaveAsFormat = 'cmir' | 'docx';

export interface SaveAsResult {
  filename: string;
  /** Which on-disk format the user picked. */
  format: SaveAsFormat;
  /** Include comments in the saved doc. */
  includeComments: boolean;
  /** Include analytic content. When false, doc-level analytic_units
   *  drop entirely; in-card analytic paragraphs drop. */
  includeAnalytics: boolean;
  /** Include undertag paragraphs (doc-level and inside cards /
   *  analytic_units). */
  includeUndertags: boolean;
  /** Save only what's visible in read mode: headings, tags, in-card
   *  analytics, cite-marked text inside cite_paragraphs, highlighted
   *  text inside body paragraphs. Mutually exclusive with the three
   *  include-* options above. */
  readMode: boolean;
  /** Bake the private note layer into the file as real comments. Off by
   *  default — notes are private and normally never leave CardMirror. */
  includeNotes: boolean;
  /** Bake the private AI-thread layer into the file as real comments.
   *  Off by default, same rationale as notes. */
  includeAiThreads: boolean;
  /** Keep ONLY the cards that contain a reading marker, flat (no headings, no
   *  analytics). Mutually exclusive with the include-* / readMode options. */
  markedCardsOnly: boolean;
  /** Card numbers: `keep` the live skeleton (As-Is, or Custom with neither
   *  box ticked), `freeze` them as heading text, or `remove` them. The
   *  presets read the `*DocNumbering` settings. */
  numbering: NumberingExportMode;
  /** Which copy-for-others preset made this choice, if one did: Send
   *  Doc, Read Doc or Marked Doc. Null for As-Is and Save Custom. A
   *  preset copy saved to Word carries the "unread after the marker"
   *  red as real colour (see bakesUnreadRedOnSave). */
  presetCopy: PresetCopy | null;
  /** The folder the user picked for the system Save window to open in,
   *  or null to leave it to the caller (beside the document, or the
   *  OS's last-used folder). Only set when `location` was offered. */
  folder: string | null;
}

export type PresetCopy = 'sendDoc' | 'readDoc' | 'markedDoc';

export interface SaveAsLocation {
  /** The folder shown first: usually the document's own folder. Null
   *  when the document has never been saved. */
  initial: string | null;
  /** Other recent folders, offered as chips (newest first). */
  recent: readonly string[];
  /** Pick a folder with the system folder picker. Omitted → no Browse. */
  browse?: (current: string | null) => Promise<string | null>;
}

export interface OpenSaveAsOptions {
  /** Initial filename suggestion (with or without an extension — the
   *  dialog will normalize on confirm). */
  initialFilename: string;
  /** Default format to pre-select. Usually the current doc's format
   *  (so re-saving stays in the same format unless the user changes
   *  it). New docs default to `'cmir'`, the native format. */
  defaultFormat: SaveAsFormat;
  /** Offer a folder choice (desktop). Omitted on the web, where the
   *  browser's own picker decides. */
  location?: SaveAsLocation;
}

export function openSaveAs(opts: OpenSaveAsOptions): Promise<SaveAsResult | null> {
  return new Promise((resolve) => {
    new SaveAsModal(opts, resolve);
  });
}

const FORMAT_NAMES: Record<SaveAsFormat, string> = {
  cmir: 'CardMirror (.cmir)',
  docx: 'Word (.docx)',
};

const FORMAT_BLURBS: Record<SaveAsFormat, string> = {
  cmir: 'Keeps everything exactly as it is in CardMirror. Best for files you work on here.',
  docx: 'Opens in Word and Verbatim. Use it to share with teammates or for a round that needs Word.',
};

type ContentOptions = Omit<SaveAsResult, 'filename' | 'format' | 'presetCopy' | 'folder'>;

class SaveAsModal {
  private readonly overlay: HTMLDivElement;
  private readonly dialog: HTMLDivElement;
  private filenameInput!: HTMLInputElement;
  private formatBlurb!: HTMLParagraphElement;
  private commentsBox!: HTMLInputElement;
  private analyticsBox!: HTMLInputElement;
  private undertagsBox!: HTMLInputElement;
  private notesBox!: HTMLInputElement;
  private freezeNumbersBox!: HTMLInputElement;
  private removeNumbersBox!: HTMLInputElement;
  private aiThreadsBox!: HTMLInputElement;
  private saveBtn!: HTMLButtonElement;
  /** Radio inputs keyed by format id (styled as a segmented control). */
  private formatRadios!: Record<SaveAsFormat, HTMLInputElement>;
  private settled = false;
  private currentFormat: SaveAsFormat;
  private folder: string | null;
  private folderField: HTMLSpanElement | null = null;
  private folderChips: HTMLButtonElement[] = [];
  /** The "More options" disclosure and the panel it folds. */
  private moreBtn!: HTMLButtonElement;
  private morePanel!: HTMLDivElement;
  /** Overlay-stack token + modal-key uninstaller + focus restorer
   *  (2026-07-27 focus audit: this dialog registered nothing, so
   *  background handlers saw "no modal open" while it was up, its
   *  Escape-only listener let other keys pass, and closing it never
   *  returned focus to the editor). */
  private overlayToken = pushOverlay();
  private removeKeys: () => void = () => {};
  private restoreFocus: () => void = () => {};

  constructor(
    private readonly opts: OpenSaveAsOptions,
    private readonly settle: (r: SaveAsResult | null) => void,
  ) {
    this.currentFormat = opts.defaultFormat;
    this.folder = opts.location?.initial ?? null;
    this.overlay = document.createElement('div');
    this.overlay.className = 'pmd-save-as-overlay';

    this.dialog = document.createElement('div');
    this.dialog.className = 'pmd-save-as-dialog';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-labelledby', 'pmd-save-as-title');
    this.overlay.appendChild(this.dialog);

    this.overlay.addEventListener('click', (e) => {
      if (isBackdropClick(e, this.overlay)) this.cancel();
    });

    this.restoreFocus = captureFocusForDialog();
    this.removeKeys = installModalKeys(this.dialog, this.overlayToken, (e) => {
      if (e.key === 'Escape') {
        this.cancel();
        return true;
      }
      // Everything else: keys aimed at the dialog's own inputs pass
      // through natively (Enter in the filename field submits the
      // form); keys aimed anywhere else are swallowed by the helper.
      return false;
    });

    this.render();
    document.body.appendChild(this.overlay);

    requestAnimationFrame(() => {
      // The field holds the name only (the extension is the format
      // control), so select all of it: typing replaces the name.
      this.filenameInput.focus();
      this.filenameInput.select();
    });
  }

  private render(): void {
    // The title is for assistive tech: the field itself is the dialog.
    const title = document.createElement('h2');
    title.id = 'pmd-save-as-title';
    title.className = 'pmd-save-as-title';
    title.textContent = 'Save As';
    this.dialog.appendChild(title);

    const form = document.createElement('form');
    form.className = 'pmd-save-as-body';
    // Enter / the Save button save with the current Include checkbox
    // state — the full (As-Is) save unless the custom boxes changed.
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.confirmWith(this.customOptions());
    });

    form.appendChild(this.buildFileNameSection());
    form.appendChild(this.buildQuietLine());
    form.appendChild(this.buildMorePanel());

    const footer = document.createElement('footer');
    footer.className = 'pmd-save-as-footer';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'pmd-save-as-btn pmd-save-as-btn-secondary';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => this.cancel());
    this.saveBtn = document.createElement('button');
    this.saveBtn.type = 'submit';
    this.saveBtn.className = 'pmd-save-as-btn pmd-save-as-btn-primary pmd-save-as-save';
    footer.append(cancel, this.saveBtn);
    form.appendChild(footer);
    this.syncSaveLabel();

    this.dialog.appendChild(form);
  }

  /** Line 1: the name field, with the format as a small toggle inside
   *  its right end. The format note is announced, not shown. */
  private buildFileNameSection(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'pmd-save-as-field';

    const row = document.createElement('div');
    row.className = 'pmd-save-as-name-row';
    this.filenameInput = document.createElement('input');
    this.filenameInput.type = 'text';
    this.filenameInput.className = 'pmd-save-as-input';
    this.filenameInput.value = stripExtension(this.opts.initialFilename);
    this.filenameInput.spellcheck = false;
    this.filenameInput.autocomplete = 'off';
    this.filenameInput.setAttribute('aria-label', 'File name');
    row.appendChild(this.filenameInput);

    const seg = document.createElement('div');
    seg.className = 'pmd-save-as-format';
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Format');
    const groupName = `pmd-save-as-format-${Math.random().toString(36).slice(2, 8)}`;
    this.formatRadios = { cmir: null!, docx: null! };
    for (const id of ['cmir', 'docx'] as const) {
      const opt = document.createElement('label');
      opt.className = 'pmd-save-as-format-option';
      opt.title = `${FORMAT_NAMES[id]}: ${FORMAT_BLURBS[id]}`;
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = groupName;
      input.value = id;
      input.checked = id === this.currentFormat;
      input.setAttribute('aria-label', FORMAT_NAMES[id]);
      input.addEventListener('change', () => {
        if (input.checked) this.setFormat(id);
      });
      this.formatRadios[id] = input;
      const text = document.createElement('span');
      text.textContent = `.${id}`;
      text.setAttribute('aria-hidden', 'true');
      opt.append(input, text);
      seg.appendChild(opt);
    }
    row.appendChild(seg);
    wrap.appendChild(row);

    this.formatBlurb = document.createElement('p');
    this.formatBlurb.className = 'pmd-save-as-hint';
    this.formatBlurb.setAttribute('aria-live', 'polite');
    this.formatBlurb.textContent = FORMAT_BLURBS[this.currentFormat];
    wrap.appendChild(this.formatBlurb);
    return wrap;
  }

  /** Line 2: where the system Save window opens and "Change…" (desktop),
   *  then the "More options" disclosure at the right. */
  private buildQuietLine(): HTMLElement {
    const line = document.createElement('div');
    line.className = 'pmd-save-as-line';
    const loc = this.opts.location;
    if (loc) line.appendChild(this.buildLocationSection(loc));

    this.moreBtn = document.createElement('button');
    this.moreBtn.type = 'button';
    this.moreBtn.className = 'pmd-save-as-more-toggle';
    this.moreBtn.id = `pmd-save-as-more-${Math.random().toString(36).slice(2, 8)}`;
    this.moreBtn.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.textContent = 'More options';
    this.moreBtn.append(label, icon('chevron-down'));
    this.moreBtn.addEventListener('click', () => this.setMoreOpen(this.morePanel.hidden));
    line.appendChild(this.moreBtn);
    return line;
  }

  /** The folder the system Save window will open in, and "Change…":
   *  the system folder picker when the host offers one, otherwise the
   *  recent folders under More options. */
  private buildLocationSection(loc: SaveAsLocation): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'pmd-save-as-location';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Save in');
    wrap.appendChild(icon('open'));
    const field = document.createElement('span');
    field.className = 'pmd-save-as-folder';
    this.folderField = field;
    wrap.appendChild(field);

    const recentCount = uniqueFolders([loc.initial, ...loc.recent]).length;
    const hasChoices = recentCount > (loc.initial ? 1 : 0);
    if (loc.browse || hasChoices) {
      const change = document.createElement('button');
      change.type = 'button';
      change.className = 'pmd-save-as-link pmd-save-as-change';
      change.textContent = 'Change…';
      change.title = loc.browse ? 'Pick a folder' : 'Pick a recent folder';
      change.addEventListener('click', () => {
        if (!loc.browse) {
          this.setMoreOpen(true);
          (this.folderChips.find((c) => c.getAttribute('aria-pressed') === 'true') ?? this.folderChips[0])?.focus();
          return;
        }
        void loc
          .browse(this.folder)
          .then((picked) => {
            if (picked && !this.settled) this.setFolder(picked);
          })
          .catch((err: unknown) => console.warn('Folder picker failed:', err));
      });
      wrap.appendChild(change);
    }
    return wrap;
  }

  /** The folded extras: recent folders, copies for others, Include. */
  private buildMorePanel(): HTMLElement {
    const panel = document.createElement('div');
    panel.className = 'pmd-save-as-more';
    panel.id = `${this.moreBtn.id}-panel`;
    panel.hidden = true;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', 'More options');
    this.moreBtn.setAttribute('aria-controls', panel.id);
    this.morePanel = panel;

    const loc = this.opts.location;
    if (loc) {
      const options = uniqueFolders([loc.initial, ...loc.recent]).slice(0, 5);
      // Chips only when they offer a choice beyond the folder already shown.
      if (options.length > (loc.initial ? 1 : 0)) {
        const section = this.panelSection('Recent folders');
        const chips = document.createElement('div');
        chips.className = 'pmd-save-as-folder-chips';
        chips.setAttribute('role', 'group');
        chips.setAttribute('aria-label', 'Recent folders');
        for (const dir of options) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'pmd-save-as-folder-chip';
          chip.dataset.folder = dir;
          chip.textContent = folderLabel(dir);
          chip.title = dir;
          chip.addEventListener('click', () => this.setFolder(dir));
          this.folderChips.push(chip);
          chips.appendChild(chip);
        }
        section.appendChild(chips);
        panel.appendChild(section);
      }
      this.setFolder(this.folder);
    }
    panel.appendChild(this.buildPresetsSection());
    panel.appendChild(this.buildCustomSection());
    return panel;
  }

  /** A titled group inside More options. */
  private panelSection(title: string): HTMLElement {
    const section = document.createElement('section');
    section.className = 'pmd-save-as-section';
    const heading = document.createElement('h3');
    heading.className = 'pmd-save-as-label';
    heading.textContent = title;
    section.appendChild(heading);
    return section;
  }

  private setMoreOpen(open: boolean): void {
    this.morePanel.hidden = !open;
    this.moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    this.dialog.classList.toggle('pmd-save-as-expanded', open);
  }
  private setFolder(dir: string | null): void {
    this.folder = dir;
    if (this.folderField) {
      // LRM guards: the field truncates on the left (rtl) to keep the
      // folder's own name visible.
      this.folderField.textContent = dir ? `\u{200e}${dir}\u{200e}` : 'Choose in the next window';
      this.folderField.title = dir ?? '';
      this.folderField.classList.toggle('pmd-save-as-folder-empty', !dir);
    }
    for (const chip of this.folderChips) {
      const on = chip.dataset.folder === dir;
      chip.classList.toggle('pmd-save-as-folder-chip-active', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /** One-click copies for others. Each saves immediately with the name,
   *  format and folder above. */
  private buildPresetsSection(): HTMLElement {
    const wrap = this.panelSection('Save a copy for others');
    const presets = document.createElement('div');
    presets.className = 'pmd-save-as-presets';
    const none = { includeNotes: false, includeAiThreads: false } as const;
    presets.appendChild(
      this.buildPreset(
        'Send Doc',
        'Leaves out analytics, undertags and comments.',
        {
          includeComments: false,
          includeAnalytics: false,
          includeUndertags: false,
          readMode: false,
          ...none,
          markedCardsOnly: false,
          numbering: settings.get('sendDocNumbering'),
        },
        settings.get('sendDocPrefix'),
        'sendDoc',
      ),
    );
    presets.appendChild(
      this.buildPreset(
        'Read Doc',
        'Only what you read aloud: the read-mode view.',
        {
          includeComments: false,
          includeAnalytics: false,
          includeUndertags: false,
          readMode: true,
          ...none,
          markedCardsOnly: false,
          // Read mode keeps every heading, so nothing renumbers: live numbering.
          numbering: 'keep',
        },
        settings.get('readDocPrefix'),
        'readDoc',
      ),
    );
    presets.appendChild(
      this.buildPreset(
        'Marked Doc',
        'Only the cards you marked.',
        {
          includeComments: false,
          includeAnalytics: false,
          includeUndertags: true,
          readMode: false,
          ...none,
          markedCardsOnly: true,
          numbering: settings.get('markedDocNumbering'),
        },
        settings.get('markedDocPrefix'),
        'markedDoc',
      ),
    );
    wrap.appendChild(presets);
    return wrap;
  }

  /** A preset row: a button that saves at once, its description beside
   *  it. `prefix` is prepended to the file name (subject to the
   *  `prefixPresetSaveFilenames` setting). */
  private buildPreset(
    title: string,
    sub: string,
    opts: ContentOptions,
    prefix = '',
    presetCopy: PresetCopy | null = null,
  ): HTMLElement {
    const cell = document.createElement('div');
    cell.className = 'pmd-save-as-preset';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-save-as-btn pmd-save-as-preset-btn';
    btn.textContent = title;
    btn.addEventListener('click', () => this.confirmWith(opts, prefix, presetCopy));
    cell.appendChild(btn);
    const caption = document.createElement('span');
    caption.className = 'pmd-save-as-preset-sub';
    caption.textContent = sub;
    cell.appendChild(caption);
    return cell;
  }

  /** Custom save, folded: the Include checkboxes. The footer's Save
   *  reads them, so changing one relabels it "Save Custom". */
  private buildCustomSection(): HTMLElement {
    const details = this.panelSection('Custom save');
    details.classList.add('pmd-save-as-custom');

    const options = document.createElement('div');
    options.className = 'pmd-save-as-options';
    this.commentsBox = this.buildCheckbox('Include comments', true);
    this.analyticsBox = this.buildCheckbox('Include analytics', true);
    this.undertagsBox = this.buildCheckbox('Include undertags', true);
    // Card numbers: freeze as heading text, or remove — one or the other,
    // never both; neither ticked keeps the live numbering (an As-Is copy).
    this.freezeNumbersBox = this.buildCheckbox('Freeze card numbers as text', false);
    this.removeNumbersBox = this.buildCheckbox('Remove card numbers', false);
    this.freezeNumbersBox.addEventListener('change', () => {
      if (this.freezeNumbersBox.checked) this.removeNumbersBox.checked = false;
    });
    this.removeNumbersBox.addEventListener('change', () => {
      if (this.removeNumbersBox.checked) this.freezeNumbersBox.checked = false;
    });
    // Private annotation layers — off by default (they normally never
    // leave CardMirror). Checking them bakes the notes / AI threads into
    // the saved file as real Word-style comments.
    this.notesBox = this.buildCheckbox('Include private notes (as comments)', false);
    this.aiThreadsBox = this.buildCheckbox('Include AI comments (as comments)', false);
    for (const box of [
      this.commentsBox,
      this.analyticsBox,
      this.undertagsBox,
      this.freezeNumbersBox,
      this.removeNumbersBox,
      this.notesBox,
      this.aiThreadsBox,
    ]) {
      options.appendChild(box.parentElement!);
      box.addEventListener('change', () => this.syncSaveLabel());
    }
    details.appendChild(options);
    return details;
  }

  private customOptions(): ContentOptions {
    return {
      includeComments: this.commentsBox.checked,
      includeAnalytics: this.analyticsBox.checked,
      includeUndertags: this.undertagsBox.checked,
      readMode: false,
      includeNotes: this.notesBox.checked,
      includeAiThreads: this.aiThreadsBox.checked,
      markedCardsOnly: false,
      numbering: this.freezeNumbersBox.checked ? 'freeze' : this.removeNumbersBox.checked ? 'remove' : 'keep',
    };
  }

  /** "Save" for the full save; "Save Custom" once a box leaves it. */
  private syncSaveLabel(): void {
    if (!this.saveBtn || !this.commentsBox) return;
    const o = this.customOptions();
    const full =
      o.includeComments && o.includeAnalytics && o.includeUndertags &&
      !o.includeNotes && !o.includeAiThreads && o.numbering === 'keep';
    this.saveBtn.textContent = full ? 'Save' : 'Save Custom';
    this.saveBtn.title = full
      ? 'Save everything in the document (As-Is)'
      : 'Save with the boxes ticked under More options, Custom save';
  }

  /** Update the format: the segmented control and its one-line note. */
  private setFormat(format: SaveAsFormat): void {
    this.currentFormat = format;
    this.formatRadios[format].checked = true;
    this.formatBlurb.textContent = FORMAT_BLURBS[format];
  }

  private buildCheckbox(labelText: string, defaultChecked: boolean): HTMLInputElement {
    const label = document.createElement('label');
    label.className = 'pmd-save-as-option';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = defaultChecked;
    label.appendChild(box);
    const text = document.createElement('span');
    text.textContent = labelText;
    label.appendChild(text);
    return box;
  }

  /** Save with the given content options + the live filename /
   *  format / folder. Shared by every preset and the Save submit.
   *  `prefix` (from the Send/Read/Marked Doc presets) is prepended
   *  to the file name when the `prefixPresetSaveFilenames` setting
   *  is on. No-op on an empty filename. A typed .cmir / .docx
   *  extension picks that format. */
  private confirmWith(opts: ContentOptions, prefix = '', presetCopy: PresetCopy | null = null): void {
    const trimmed = this.filenameInput.value.trim();
    const typed = /\.(cmir|docx)$/i.exec(trimmed)?.[1]?.toLowerCase() as SaveAsFormat | undefined;
    if (typed) this.setFormat(typed);
    if (!stripExtension(trimmed)) {
      this.filenameInput.focus();
      return;
    }
    const named = withExtension(trimmed, this.currentFormat);
    const usePrefix = prefix && settings.get('prefixPresetSaveFilenames');
    this.finish({
      filename: usePrefix ? prefix + named : named,
      format: this.currentFormat,
      ...opts,
      presetCopy,
      folder: this.opts.location ? this.folder : null,
    });
  }

  private cancel(): void {
    this.finish(null);
  }

  private finish(result: SaveAsResult | null): void {
    if (this.settled) return;
    this.settled = true;
    this.removeKeys();
    popOverlay(this.overlayToken);
    this.overlay.remove();
    this.restoreFocus();
    this.settle(result);
  }
}

/** Drop a trailing .cmir / .docx. */
function stripExtension(filename: string): string {
  return filename.trim().replace(/\.(cmir|docx)$/i, '');
}

/** Normalize a filename to end with the right extension for the
 *  chosen format. Strips other known extensions first so swapping
 *  the format replaces `.docx` with `.cmir` and vice versa without
 *  piling them up. */
function withExtension(filename: string, format: SaveAsFormat): string {
  return `${stripExtension(filename)}.${format}`;
}

/** Distinct non-empty folders, first occurrence wins. */
function uniqueFolders(list: ReadonlyArray<string | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of list) {
    if (!d) continue;
    const key = d.replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

/** A chip's label: the folder's own name (its last segment). */
function folderLabel(dir: string): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}
