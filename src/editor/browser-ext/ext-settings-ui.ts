/**
 * Settings > General > Browser extension: turn the bridge on, see the port
 * and pairing state, the pairing code (which names the port), re-pair, and the plain
 * install steps with a button that shows the extension folder.
 */

import { settings } from '../settings.js';
import { extBridgeApi, type ExtBridgeStatus } from './ext-receive.js';
import { openResearchInbox } from './research-inbox-ui.js';
import './browser-ext.css';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, cls = 'pmd-settings-btn'): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  return b;
}

export function buildBrowserExtensionEditor(row: HTMLElement): HTMLElement {
  const wrap = el('div', 'pmd-bx');
  const api = extBridgeApi();
  if (!api) {
    row.style.display = 'none';
    return wrap;
  }

  // On / off.
  const toggleRow = el('label', 'pmd-bx-toggle');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = settings.get('browserExtensionEnabled');
  cb.addEventListener('change', () => {
    settings.set('browserExtensionEnabled', cb.checked);
    statusLine.textContent = cb.checked ? 'Starting…' : 'Off. Nothing is listening.';
    void api.extBridgeConfigure(cb.checked, settings.get('researchLibraryPrefix')).then((st) => render(st, true));
  });
  toggleRow.append(cb, document.createTextNode(' Turn on the browser extension bridge'));
  wrap.appendChild(toggleRow);

  // Status + pairing.
  const statusLine = el('div', 'pmd-bx-status');
  statusLine.setAttribute('aria-live', 'polite');
  const pairBox = el('div', 'pmd-bx-pair');
  const codeLabel = el('div', 'pmd-bx-code-label', 'Pairing code');
  const code = el('div', 'pmd-bx-code');
  code.setAttribute('aria-label', 'Pairing code');
  const codeNote = el('div', 'pmd-bx-note');
  const codeBtns = el('div', 'pmd-bx-buttons');
  const newCodeBtn = button('New code');
  const repairBtn = button('Re-pair (forget the paired browser)');
  codeBtns.append(newCodeBtn, repairBtn);
  pairBox.append(codeLabel, code, codeNote, codeBtns);
  wrap.append(statusLine, pairBox);

  // Install steps.
  const guide = el('div', 'pmd-bx-guide');
  guide.appendChild(el('div', 'pmd-bx-guide-title', 'Install the extension (Chrome or Edge)'));
  const steps = el('ol', 'pmd-bx-steps');
  for (const s of [
    'Open chrome://extensions in Chrome, or edge://extensions in Edge.',
    'Turn on Developer mode (top right in Chrome, left side in Edge).',
    'Click “Load unpacked” and pick the extension folder (the button below shows it).',
    'Click the CardMirror icon in the toolbar and type the pairing code shown here.',
    'Select text on a page, right-click, and choose “Cut to CardMirror” (or press Alt+Shift+C).',
  ]) {
    steps.appendChild(el('li', undefined, s));
  }
  guide.appendChild(steps);
  const folderRow = el('div', 'pmd-bx-buttons');
  const folderBtn = button('Show extension folder');
  const inboxBtn = button('Open Research inbox');
  folderRow.append(folderBtn, inboxBtn);
  const folderPath = el('div', 'pmd-bx-path');
  guide.append(folderRow, folderPath);
  wrap.appendChild(guide);

  let timer: ReturnType<typeof setInterval> | null = null;
  let last: ExtBridgeStatus | null = null;

  const render = (st: ExtBridgeStatus | null, final = false): void => {
    last = st;
    const on = settings.get('browserExtensionEnabled');
    cb.checked = on;
    pairBox.hidden = !on || !st?.running;
    if (!on) {
      statusLine.textContent = 'Off. Nothing is listening.';
      statusLine.className = 'pmd-bx-status';
    } else if (!st || !st.running) {
      statusLine.textContent = final ? 'Could not start: every bridge port (47821 to 47825) is in use.' : 'Starting…';
      statusLine.className = 'pmd-bx-status pmd-bx-status-error';
    } else {
      statusLine.replaceChildren(
        el('span', st.paired ? 'pmd-bx-dot pmd-bx-dot-on' : 'pmd-bx-dot'),
        document.createTextNode(`Listening on 127.0.0.1:${st.port} · ${st.paired ? 'Paired' : 'Not paired yet'}`),
      );
      statusLine.className = 'pmd-bx-status';
    }
    if (st?.code && st.codeExpiresAt) {
      code.textContent = st.codeDisplay ?? st.code;
      const mins = Math.max(1, Math.ceil((st.codeExpiresAt - Date.now()) / 60000));
      codeNote.textContent = `Type this in the extension’s Settings (side panel, gear button). It works once and expires in ${mins} min.`;
    } else {
      code.textContent = '— — —';
      codeNote.textContent = st?.paired ? 'Paired. Get a new code only to pair another browser (it replaces this one).' : 'Get a code to pair the extension.';
    }
    folderPath.textContent = st ? (st.folderExists ? st.folder : `${st.folder} (not built in this copy)`) : '';
    folderBtn.disabled = !st?.folderExists;
  };

  const refresh = (): void => {
    void api
      .extBridgeStatus()
      .then((st) => render(st, true))
      .catch(() => render(null, true));
  };
  newCodeBtn.addEventListener('click', () => void api.extBridgeNewCode().then(render));
  repairBtn.addEventListener('click', () => void api.extBridgeRevoke().then(render));
  folderBtn.addEventListener('click', () => void api.extBridgeRevealFolder());
  inboxBtn.addEventListener('click', () => openResearchInbox());

  const unsubStatus = api.onExtBridgeStatus((st) => render(st));
  const unsubSettings = settings.subscribe(() => {
    if (settings.get('browserExtensionEnabled') !== cb.checked) setTimeout(refresh, 150);
  });
  // The code's minutes count down while the dialog is open; stop when it closes.
  timer = setInterval(() => {
    if (!wrap.isConnected) {
      if (timer) clearInterval(timer);
      unsubStatus();
      unsubSettings();
      return;
    }
    render(last);
  }, 30_000);
  refresh();
  return wrap;
}
