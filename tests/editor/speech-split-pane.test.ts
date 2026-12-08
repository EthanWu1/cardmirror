// @vitest-environment jsdom
/**
 * The speech pane of a Flow window (flow/speech-split-pane.ts) and the
 * Flow bar's toggle for it. The document work is faked: `open` hands back
 * a plain element as the "editor".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSpeechSplitPane,
  speechSplitWidth,
  type SpeechSplitDeps,
  type SpeechSplitEvents,
  type SpeechSplitPane,
  type SpeechSplitSession,
} from '../../src/editor/flow/speech-split-pane.js';
import { createFlowToolbar, type FlowToolbar } from '../../src/editor/flow/flow-toolbar.js';
import { shareNoteAsk } from '../../src/editor/workspace-share.js';

describe('shareNoteAsk (what the pane asks of the workspace)', () => {
  it('reads save and the Send Doc copy; anything else is nothing', () => {
    expect(shareNoteAsk({ t: 'please-save' })).toBe('save');
    expect(shareNoteAsk({ t: 'please-export', what: 'send-doc' })).toBe('send-doc');
    // Read doc is the pane's own view setting, never an ask.
    expect(shareNoteAsk({ t: 'please-export', what: 'read-doc' })).toBeNull();
    expect(shareNoteAsk({ t: 'please-export', what: 'marked-cards' })).toBeNull();
    expect(shareNoteAsk({ t: 'please-export' })).toBeNull();
    expect(shareNoteAsk({ t: 'doc-state', name: 'x', dirty: false })).toBeNull();
    expect(shareNoteAsk(null)).toBeNull();
    expect(shareNoteAsk('please-save')).toBeNull();
  });
});

const KEY = 'cardmirror.speechSplit';
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function memoryStorage(initial?: Record<string, string>): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial ?? {}));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

interface Fake {
  deps: SpeechSplitDeps;
  storage: ReturnType<typeof memoryStorage>;
  opened: Array<string | null>;
  events: SpeechSplitEvents[];
  sessions: Array<SpeechSplitSession & { destroyed: boolean; dirty: boolean }>;
  setSpeech(uid: string | null): void;
}

function fake(
  opts: { stored?: Record<string, string>; open?: SpeechSplitDeps['open']; speech?: string | null; windowStorage?: ReturnType<typeof memoryStorage> } = {},
): Fake {
  const storage = memoryStorage(opts.stored);
  let speech: string | null = opts.speech === undefined ? 'doc-a' : opts.speech;
  const listeners = new Set<() => void>();
  const f: Fake = {
    storage,
    opened: [],
    events: [],
    sessions: [],
    setSpeech(uid) {
      speech = uid;
      listeners.forEach((l) => l());
    },
    deps: {
      keyLabel: 'Ctrl+\\',
      storage,
      windowStorage: opts.windowStorage ?? null,
      open:
        opts.open ??
        (async (uid, events) => {
          const id = uid ?? speech ?? 'blank';
          f.opened.push(uid);
          f.events.push(events);
          const element = document.createElement('div');
          element.className = 'fake-editor';
          element.textContent = `body of ${id}`;
          const s = {
            element,
            uid: id,
            name: `${id}.cmir`,
            dirty: false,
            readOnly: false,
            destroyed: false,
            focus: vi.fn(),
            save: vi.fn(),
            sendDoc: vi.fn(),
            setReadMode: vi.fn(),
            destroy() {
              s.destroyed = true;
            },
          };
          f.sessions.push(s);
          return s;
        }),
      list: async () => [
        { uid: 'doc-a', name: 'doc-a.cmir', isSpeech: speech === 'doc-a' },
        { uid: 'doc-b', name: 'doc-b.cmir', isSpeech: speech === 'doc-b' },
      ],
      recents: () => [{ name: 'Old Round.cmir', path: '/docs/Old Round.cmir' }],
      choose: vi.fn(async (choice) => ('uid' in choice ? choice.uid : 'path' in choice ? 'from-path' : null)),
      speechUid: () => speech,
      subscribeSpeech: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
  };
  return f;
}

let row: HTMLElement;
let pane: SpeechSplitPane | null = null;
function mount(f: Fake): SpeechSplitPane {
  row = document.createElement('div');
  row.className = 'pmd-editor-row';
  document.body.append(row);
  pane = createSpeechSplitPane(row, f.deps);
  return pane;
}
const q = <T extends HTMLElement = HTMLElement>(sel: string): T => row.querySelector<T>(sel)!;
const nameText = (): string => q('.pmd-speech-split-name-text').textContent ?? '';

afterEach(() => {
  pane?.destroy();
  pane = null;
  row?.remove();
});

describe('speechSplitWidth', () => {
  it('is the share of the window, clamped so both sides stay usable', () => {
    expect(speechSplitWidth(0.3, 1366)).toBe(410);
    expect(speechSplitWidth(0.05, 1366)).toBe(Math.round(0.18 * 1366));
    expect(speechSplitWidth(0.95, 1366)).toBe(Math.round(0.62 * 1366));
    // Narrow windows: the pane keeps 240 px, the Flow keeps 360 px when it can.
    expect(speechSplitWidth(0.18, 800)).toBe(240);
    expect(speechSplitWidth(0.62, 800)).toBe(440);
    expect(speechSplitWidth(0.3, 500)).toBe(240);
  });
});

describe('Speech pane', () => {
  it('is open by default at about 30% and shows the marked speech doc', async () => {
    const f = fake();
    const p = mount(f);
    expect(p.isOpen()).toBe(true);
    expect(row.classList.contains('pmd-has-speech-split')).toBe(true);
    expect(row.style.getPropertyValue('--speech-split-w')).toMatch(/px$/);
    await flush();
    expect(f.opened).toEqual(['doc-a']);
    expect(q('.fake-editor').textContent).toBe('body of doc-a');
    expect(nameText()).toBe('doc-a.cmir');
    // No ribbon or toolbar of its own: one header line, then the document.
    expect(row.querySelectorAll('.pmd-speech-split-head').length).toBe(1);
    expect(row.querySelector('.pmd-ribbon, #ribbon, .pmd-flow-toolbar')).toBeNull();
  });

  it('asks for the blank speech doc when none is marked', async () => {
    const f = fake({ speech: null });
    mount(f);
    await flush();
    expect(f.opened).toEqual([null]);
    expect(nameText()).toBe('blank.cmir');
  });

  it('collapses to the strip and back, and remembers it', async () => {
    const f = fake();
    const p = mount(f);
    await flush();
    const onToggle = vi.fn();
    f.deps.onToggle = onToggle;
    q('.pmd-speech-split-collapse').click();
    expect(p.isOpen()).toBe(false);
    expect(row.classList.contains('is-speech-collapsed')).toBe(true);
    expect(q('.pmd-speech-split-strip').hidden).toBe(false);
    expect(q('.pmd-speech-split-panel').hidden).toBe(true);
    expect(JSON.parse(f.storage.data.get(KEY)!).collapsed).toBe(true);
    expect(onToggle).toHaveBeenLastCalledWith(false);
    // The document stays shown underneath: no reopen on expand.
    q('.pmd-speech-split-strip').click();
    expect(p.isOpen()).toBe(true);
    expect(q('.pmd-speech-split-strip').hidden).toBe(true);
    expect(f.opened.length).toBe(1);
    expect(f.sessions[0]!.focus).toHaveBeenCalled();
    expect(JSON.parse(f.storage.data.get(KEY)!).collapsed).toBe(false);
  });

  it('starts collapsed when that was the last choice, and opens the doc only when shown', async () => {
    const f = fake({ stored: { [KEY]: JSON.stringify({ fraction: 0.4, collapsed: true }) } });
    const p = mount(f);
    await flush();
    expect(p.isOpen()).toBe(false);
    expect(f.opened).toEqual([]);
    p.toggle();
    await flush();
    expect(f.opened).toEqual(['doc-a']);
  });

  it('the divider resizes with the keyboard, resets on double-click, and the width is kept', async () => {
    const f = fake({ stored: { [KEY]: JSON.stringify({ fraction: 0.3, collapsed: false }) } });
    mount(f);
    const divider = q('.pmd-speech-split-divider');
    divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(JSON.parse(f.storage.data.get(KEY)!).fraction).toBeCloseTo(0.32);
    for (let i = 0; i < 40; i++) divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
    expect(JSON.parse(f.storage.data.get(KEY)!).fraction).toBeCloseTo(0.62);
    divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(JSON.parse(f.storage.data.get(KEY)!).fraction).toBeCloseTo(0.3);
  });

  it('a stored width that is out of range or unreadable falls back sensibly', () => {
    const f = fake({ stored: { [KEY]: '{not json' } });
    mount(f);
    expect(q('.pmd-speech-split-divider').getAttribute('aria-valuenow')).toBe('30');
  });

  it('the picker lists open docs, recents, Open… and New; picking marks and follows', async () => {
    const f = fake();
    mount(f);
    await flush();
    q('.pmd-speech-split-name').click();
    await flush();
    const items = [...row.querySelectorAll<HTMLButtonElement>('.pmd-speech-split-menu-item')];
    expect(items.map((b) => b.textContent)).toEqual(['doc-a.cmir', 'doc-b.cmir', 'Old Round.cmir', 'Open…', 'New speech doc']);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    items[1]!.click();
    await flush();
    await flush();
    expect(f.deps.choose).toHaveBeenCalledWith({ uid: 'doc-b' });
    expect(q('.pmd-speech-split-menu').hidden).toBe(true);
    expect(f.opened).toEqual(['doc-a', 'doc-b']);
    expect(f.sessions[0]!.destroyed).toBe(true);
    expect(nameText()).toBe('doc-b.cmir');
  });

  it('a cancelled Open… keeps the current doc', async () => {
    const f = fake();
    mount(f);
    await flush();
    q('.pmd-speech-split-name').click();
    await flush();
    [...row.querySelectorAll<HTMLButtonElement>('.pmd-speech-split-menu-item')].find((b) => b.textContent === 'Open…')!.click();
    await flush();
    expect(f.deps.choose).toHaveBeenCalledWith({ open: true });
    expect(f.opened).toEqual(['doc-a']);
    expect(f.sessions[0]!.destroyed).toBe(false);
  });

  it('follows the speech doc when it is marked elsewhere', async () => {
    const f = fake();
    mount(f);
    await flush();
    f.setSpeech('doc-b');
    await flush();
    expect(f.opened).toEqual(['doc-a', 'doc-b']);
    expect(nameText()).toBe('doc-b.cmir');
  });

  it('shows the closed state when the workspace closes the doc, and reopens on a reload', async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      mount(f);
      await vi.advanceTimersByTimeAsync(0);
      f.events[0]!.onClosed(false);
      expect(nameText()).toBe('Speech doc closed');
      expect(q('.pmd-speech-split-message-action').textContent).toBe('Choose speech doc');
      expect(f.sessions[0]!.destroyed).toBe(true);
      // Choose another, then that one is reloaded from disk: it comes back.
      f.setSpeech('doc-b');
      await vi.advanceTimersByTimeAsync(0);
      f.events[1]!.onClosed(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(f.opened).toEqual(['doc-a', 'doc-b', 'doc-b']);
      expect(nameText()).toBe('doc-b.cmir');
    } finally {
      vi.useRealTimers();
    }
  });

  it('save dot and read-only note follow the session', async () => {
    const f = fake();
    mount(f);
    await flush();
    const s = f.sessions[0]!;
    s.dirty = true;
    f.events[0]!.onState();
    expect(q('.pmd-speech-split').classList.contains('is-dirty')).toBe(true);
    expect(q('.pmd-speech-split-state').textContent).toBe('Unsaved');
    (s as { readOnly: boolean }).readOnly = true;
    f.events[0]!.onState();
    expect(q('.pmd-speech-split-state').textContent).toBe('Read-only');
    expect(q('.pmd-speech-split-note').hidden).toBe(false);
    expect(q('.pmd-speech-split-note').textContent).toBe('Read-only while co-editing. Edit in the main window.');
  });

  it('Read doc toggles read mode in the pane, pressed while on, and keeps it for this window', async () => {
    const win = memoryStorage();
    const f = fake({ windowStorage: win });
    mount(f);
    const read = q<HTMLButtonElement>('[data-action="read-doc"]');
    expect(read.textContent).toBe('Read doc');
    // Nothing shown yet: off, saying why.
    expect(read.getAttribute('aria-disabled')).toBe('true');
    expect(read.getAttribute('aria-pressed')).toBe('false');
    await flush();
    const s = f.sessions[0]!;
    expect(read.getAttribute('aria-disabled')).toBe('false');
    expect(s.setReadMode).not.toHaveBeenCalled();
    read.click();
    expect(s.setReadMode).toHaveBeenLastCalledWith(true);
    expect(read.getAttribute('aria-pressed')).toBe('true');
    expect(win.data.get('cardmirror.speechSplit.readDoc')).toBe('1');
    // No ask goes to the workspace: it is this view's setting.
    expect(s.save).not.toHaveBeenCalled();
    expect(s.sendDoc).not.toHaveBeenCalled();
    // Read-only (co-editing) too.
    (s as { readOnly: boolean }).readOnly = true;
    f.events[0]!.onState();
    read.click();
    expect(s.setReadMode).toHaveBeenLastCalledWith(false);
    expect(read.getAttribute('aria-pressed')).toBe('false');
    read.click();
    // Another doc in the pane opens in read mode too.
    f.setSpeech('doc-b');
    await flush();
    expect(f.sessions[1]!.setReadMode).toHaveBeenCalledWith(true);
  });

  it('a reload of the Flow window opens the pane in read mode when it was on', async () => {
    const f = fake({ windowStorage: memoryStorage({ 'cardmirror.speechSplit.readDoc': '1' }) });
    mount(f);
    expect(q('[data-action="read-doc"]').getAttribute('aria-pressed')).toBe('true');
    await flush();
    expect(f.sessions[0]!.setReadMode).toHaveBeenCalledWith(true);
  });

  it('Send doc asks the workspace for a Send Doc copy, read-only pane included', async () => {
    const f = fake();
    mount(f);
    const send = q<HTMLButtonElement>('[data-action="send-doc"]');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.title).toContain('no speech doc is shown');
    await flush();
    const s = f.sessions[0]!;
    expect(send.getAttribute('aria-disabled')).toBe('false');
    expect(send.title).toBe('Save a Send Doc copy of doc-a.cmir');
    send.click();
    expect(s.sendDoc).toHaveBeenCalledTimes(1);
    (s as { readOnly: boolean }).readOnly = true;
    f.events[0]!.onState();
    send.click();
    expect(s.sendDoc).toHaveBeenCalledTimes(2);
    // The keyboard still reaches it (aria-disabled, not disabled).
    expect(send.disabled).toBe(false);
  });

  it('Send doc is off for a speech doc no workspace window owns; Read doc still works', async () => {
    const save = vi.fn();
    const setReadMode = vi.fn();
    const f = fake({
      open: async () => {
        const element = document.createElement('div');
        return { element, uid: null, name: 'Speech doc', dirty: false, readOnly: false, note: 'Not shared', focus: vi.fn(), save, setReadMode, destroy: vi.fn() };
      },
    });
    mount(f);
    await flush();
    const send = q<HTMLButtonElement>('[data-action="send-doc"]');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.title).toBe('Send doc is off: this speech doc is not shared with the workspace window (open it in the desktop app)');
    send.click(); // nothing to call, nothing thrown
    expect(save).not.toHaveBeenCalled();
    q('[data-action="read-doc"]').click();
    expect(setReadMode).toHaveBeenCalledWith(true);
  });

  it('says what to do when there is no workspace window, and Try again retries', async () => {
    let calls = 0;
    const f = fake({ open: async () => (++calls === 1 ? { error: 'no-workspace' } : { error: 'unavailable', message: 'Nope' }) });
    mount(f);
    await flush();
    expect(q('.pmd-speech-split-message-text').textContent).toBe('Open the workspace window to show the speech doc here.');
    q('.pmd-speech-split-message-action').click();
    await flush();
    expect(calls).toBe(2);
    expect(q('.pmd-speech-split-message-text').textContent).toBe('Nope');
  });

  it('an older, slower open is dropped when a newer one wins', async () => {
    const resolvers: Array<(s: SpeechSplitSession) => void> = [];
    const f = fake({ open: (uid) => new Promise((r) => resolvers.push(r as (s: SpeechSplitSession) => void)) });
    mount(f);
    f.setSpeech('doc-b');
    const make = (uid: string) => {
      const element = document.createElement('div');
      element.className = 'fake-editor';
      element.textContent = uid;
      return { element, uid, name: uid, dirty: false, readOnly: false, focus: vi.fn(), save: vi.fn(), destroy: vi.fn() };
    };
    const late = make('doc-a');
    resolvers[1]!(make('doc-b'));
    await flush();
    resolvers[0]!(late);
    await flush();
    expect(late.destroy).toHaveBeenCalled();
    expect(q('.fake-editor').textContent).toBe('doc-b');
  });

  it('destroy takes everything out of the row', async () => {
    const f = fake();
    const p = mount(f);
    await flush();
    p.destroy();
    pane = null;
    expect(row.querySelector('.pmd-speech-split')).toBeNull();
    expect(row.classList.contains('pmd-has-speech-split')).toBe(false);
    expect(f.sessions[0]!.destroyed).toBe(true);
  });
});

describe('Flow bar speech-doc toggle', () => {
  let bar: FlowToolbar | null = null;
  afterEach(() => {
    bar?.destroy();
    bar = null;
  });
  const base = {
    getWorkspace: () => null,
    getFilename: () => 'sample.cmflow',
    getSaveState: () => ({ label: 'Saved', dirty: false }),
    run: vi.fn(),
    timerVisible: () => false,
    toggleTimer: vi.fn(),
  };

  it('is hidden outside a Flow window', () => {
    bar = createFlowToolbar(base);
    expect(bar.element.querySelector<HTMLButtonElement>('[data-action="speech-doc"]')!.hidden).toBe(true);
  });

  it('toggles the pane and shows whether it is on', () => {
    let shown = true;
    const toggle = vi.fn(() => {
      shown = !shown;
    });
    bar = createFlowToolbar({ ...base, speechPane: { isOpen: () => shown, toggle, keyLabel: 'Ctrl+\\' } });
    document.body.append(bar.element);
    const btn = bar.element.querySelector<HTMLButtonElement>('[data-action="speech-doc"]')!;
    expect(btn.hidden).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.title).toContain('Hide');
    expect(btn.title).toContain('Ctrl+\\');
    btn.click();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.classList.contains('is-on')).toBe(false);
    expect(btn.title).toContain('Show');
    bar.element.remove();
  });
});
