// @vitest-environment jsdom

/** Smart Cite Help settings: Editing → Cites rows and their editors. */

import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));
// benchmark-ui transitively imports editor/index.ts, whose module body
// wires the real app's DOM at import time — fatal in a bare jsdom.
vi.mock('../../src/editor/benchmark-ui.js', () => ({ launchBenchmarkOverlay: vi.fn() }));
vi.mock('../../src/editor/host/index.js', () => {
  const host = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'kind') return 'browser';
        return () => Promise.resolve({});
      },
    },
  );
  return { getElectronHost: () => null, getHost: () => host, isWindowsHost: () => false };
});

import { openSettings, closeSettings } from '../../src/editor/settings-ui.js';
import { settings, SETTING_METADATA } from '../../src/editor/settings.js';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= FakeResizeObserver;

afterEach(() => {
  closeSettings();
  settings.set('citeShortFormat', 'yy');
  settings.set('citeDateFormat', 'mdy-dash');
});

function search(query: string): void {
  const input = document.querySelector<HTMLInputElement>('.pmd-settings-search')!;
  input.value = query;
  input.dispatchEvent(new Event('input'));
}

function visibleRow(title: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')]
    .filter((p) => !p.hidden)
    .flatMap((p) => [
      ...p.querySelectorAll<HTMLElement>(':scope > .pmd-settings-row:not(.pmd-settings-search-miss)'),
    ])
    .find((r) => r.querySelector('.pmd-settings-row-title')?.textContent === title);
}

describe('Cites settings (Smart Cite Help)', () => {
  it('lists the four cite settings under Editing → Cites with safe defaults', () => {
    const keys = ['citeLiveMarkers', 'citeRequireUrl', 'citeShortFormat', 'citeDateFormat'] as const;
    for (const k of keys) {
      const meta = SETTING_METADATA.find((m) => m.key === k);
      expect(meta?.category).toBe('editing');
      expect(meta?.section).toBe('Cites');
    }
    expect(settings.get('citeLiveMarkers')).toBe(false);
    expect(settings.get('citeRequireUrl')).toBe(true);
    expect(settings.get('citeShortFormat')).toBe('yy');
    expect(settings.get('citeDateFormat')).toBe('mdy-dash');
  });

  it('short-cite and date radios set the setting', () => {
    openSettings();
    search('short cite');
    const row = visibleRow('Short cite format');
    expect(row).toBeTruthy();
    const radios = [...row!.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual(['yy', 'apos', 'yyyy']);
    const four = radios.find((r) => r.value === 'yyyy')!;
    four.checked = true;
    four.dispatchEvent(new Event('change'));
    expect(settings.get('citeShortFormat')).toBe('yyyy');

    search('access date');
    const dateRow = visibleRow('Cite date format');
    expect(dateRow).toBeTruthy();
    const longRadio = [...dateRow!.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((r) => r.value === 'long')!;
    longRadio.checked = true;
    longRadio.dispatchEvent(new Event('change'));
    expect(settings.get('citeDateFormat')).toBe('long');
  });
});
