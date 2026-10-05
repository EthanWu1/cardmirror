// @vitest-environment jsdom

/**
 * Default Flow format (LD / PF / Policy) picks the columns Create Flow
 * starts with. It had no Settings row, so every new Flow was LD and PF /
 * Policy debaters had no way to change it.
 */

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
import { settings, SETTING_METADATA, CYCLABLE_SETTINGS } from '../../src/editor/settings.js';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= FakeResizeObserver;

afterEach(() => {
  closeSettings();
  settings.set('defaultFlowFormat', 'ld');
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

describe('Default Flow format setting', () => {
  it('has a Settings row (web too) and a palette cycle over LD / PF / Policy', () => {
    const meta = SETTING_METADATA.find((m) => m.key === 'defaultFlowFormat');
    expect(meta?.kind).toBe('defaultFlowFormat');
    expect(meta?.electronOnly).toBeFalsy();
    expect(meta?.windowsOnly).toBeFalsy();
    const cycle = CYCLABLE_SETTINGS.find((c) => c.key === 'defaultFlowFormat');
    expect(cycle?.values.map((v) => v.value)).toEqual(['ld', 'pf', 'policy']);
  });

  it('is found by the settings search and its radios set the format', () => {
    openSettings();
    search('flow format');
    const row = visibleRow('Default Flow format');
    expect(row).toBeTruthy();
    const radios = [...row!.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual(['ld', 'pf', 'policy']);
    expect(radios.find((r) => r.checked)?.value).toBe('ld');
    const pf = radios.find((r) => r.value === 'pf')!;
    pf.checked = true;
    pf.dispatchEvent(new Event('change'));
    expect(settings.get('defaultFlowFormat')).toBe('pf');
  });
});
