/**
 * Settings > Research > Card library (Verba): the path to Verba's
 * library.db, checked as it is set (a readable SQLite file with the
 * `cards` and `cards_fts` tables). Unset, it shows Verba's usual place
 * when that file exists, else stays empty. The file is only ever read.
 */

import { settings } from '../settings.js';
import { verbaApi, type VerbaApi, type VerbaCheck } from './verba-api.js';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function checkText(r: VerbaCheck): string {
  return r.ok ? 'Found a Verba card library. It is only read, never changed.' : r.message;
}

export function buildVerbaSettingsEditor(row: HTMLElement, apiOverride?: VerbaApi | null): HTMLElement {
  const wrap = el('div', 'pmd-verba-settings');
  const api = apiOverride === undefined ? verbaApi() : apiOverride;
  if (!api) {
    row.style.display = 'none';
    return wrap;
  }
  const input = el('input', 'pmd-text-prompt-input pmd-verba-path');
  input.type = 'text';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.placeholder = 'Full path to library.db';
  input.setAttribute('aria-label', 'Card library path');
  const status = el('div', 'pmd-verba-status');
  status.setAttribute('aria-live', 'polite');
  wrap.append(input, status);

  let seq = 0;
  const check = (p: string | null): void => {
    const my = ++seq;
    status.textContent = 'Checking…';
    void api
      .verbaCheck(p)
      .then((r) => {
        if (my !== seq) return;
        // Unset: show the usual place when it is there.
        if (p === null) input.value = r.ok ? r.path : '';
        status.textContent = p === null && !r.ok ? 'No Verba library found in its usual place. Paste the path to library.db.' : checkText(r);
        status.classList.toggle('pmd-verba-status-error', !r.ok && p !== null && p !== '');
      })
      .catch(() => {
        if (my === seq) status.textContent = 'Could not check the file.';
      });
  };

  const saved = settings.get('verbaLibraryPath');
  if (saved === null) check(null);
  else {
    input.value = saved;
    if (saved) check(saved);
    else status.textContent = 'Off.';
  }
  input.addEventListener('change', () => {
    const v = input.value.trim();
    settings.set('verbaLibraryPath', v);
    if (v) check(v);
    else status.textContent = 'Off.';
  });
  return wrap;
}
