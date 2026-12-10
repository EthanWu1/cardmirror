/**
 * Settings > Research > Library databases (HCPL): library search on/off
 * (the kill switch), one toggle per database, Sign in / Sign out with the
 * sign-in status, and "Remember my card".
 *
 * The card number and PIN typed here go to the main process once
 * (libraryCardSave), are encrypted there with the OS key store, and are
 * never sent back: this editor only ever shows "Saved". The boxes are
 * emptied as soon as the values are sent, and nothing is put in settings.
 */

import { settings } from '../settings.js';
import { databaseOn, installLibraryAutoEnable, libraryApi, noteLibraryStatus, setDatabaseOn, type LibraryApi, type LibraryStatus } from './library-api.js';
import './library.css';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', 'pmd-settings-btn', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

export function signedInText(st: LibraryStatus): string {
  if (st.signedIn === 'yes') return 'Signed in to HCPL.';
  if (st.signedIn === 'no') return 'Not signed in.';
  return 'Sign-in not checked yet (it is checked when you search or open the library window).';
}

export function buildLibrarySettingsEditor(row: HTMLElement, apiOverride?: LibraryApi | null): HTMLElement {
  const wrap = el('div', 'pmd-library-settings');
  const api = apiOverride === undefined ? libraryApi() : apiOverride;
  if (!api) {
    row.style.display = 'none';
    return wrap;
  }

  installLibraryAutoEnable(api);
  // On / off: off is the kill switch (main refuses every library request).
  const toggle = el('label', 'pmd-library-toggle');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = settings.get('librarySearch');
  toggle.append(cb, document.createTextNode(' Include library databases in Research'));
  cb.addEventListener('change', () => {
    settings.set('librarySearchChosen', true);
    settings.set('librarySearch', cb.checked);
    void api.libraryConfigure(cb.checked).then(render);
  });

  const statusLine = el('div', 'pmd-library-status');
  statusLine.setAttribute('aria-live', 'polite');
  const accountRow = el('div', 'pmd-library-account');
  accountRow.append(
    button('Sign in…', () => void api.librarySignIn()),
    button('Sign out', () => void api.librarySignOut().then(render)),
  );
  const stopped = el('div', 'pmd-library-stopped');
  const dbs = el('div', 'pmd-library-dbs');

  // Remember my card.
  const card = el('div', 'pmd-library-card');
  const cardHead = el('div', 'pmd-library-card-head', 'Remember my card (optional)');
  const cardNote = el(
    'div',
    'pmd-library-card-note',
    'Signs you back in when HCPL asks again. The card number and PIN are encrypted with this computer’s key store and used only on the HCPL sign-in page.',
  );
  const cardIn = el('input', 'pmd-text-prompt-input');
  cardIn.type = 'text';
  cardIn.autocomplete = 'off';
  cardIn.spellcheck = false;
  cardIn.placeholder = 'Library card number';
  cardIn.setAttribute('aria-label', 'Library card number');
  const pinIn = el('input', 'pmd-text-prompt-input');
  pinIn.type = 'password';
  pinIn.autocomplete = 'off';
  pinIn.placeholder = 'PIN';
  pinIn.setAttribute('aria-label', 'Library PIN');
  const cardState = el('span', 'pmd-library-card-state');
  cardState.setAttribute('aria-live', 'polite');
  const save = button('Save', () => {
    const c = cardIn.value.trim();
    const p = pinIn.value.trim();
    cardIn.value = '';
    pinIn.value = '';
    if (!c || !p) {
      cardState.textContent = 'Type the card number and PIN first.';
      return;
    }
    void api.libraryCardSave(c, p).then((r) => {
      cardState.textContent = r.ok ? 'Saved' : r.error;
      void api.libraryStatus().then(render);
    });
  });
  const forget = button('Forget', () => {
    void api.libraryCardForget().then(() => {
      cardState.textContent = 'Forgotten';
      void api.libraryStatus().then(render);
    });
  });
  const cardRow = el('div', 'pmd-library-card-row');
  cardRow.append(cardIn, pinIn, save, forget, cardState);
  card.append(cardHead, cardNote, cardRow);

  wrap.append(toggle, statusLine, accountRow, stopped, dbs, card);

  function render(st: LibraryStatus): void {
    noteLibraryStatus(st);
    cb.checked = settings.get('librarySearch');
    statusLine.textContent = signedInText(st);
    stopped.textContent = st.stoppedVendors.length ? `Paused for this session after a block page: ${st.stoppedVendors.join(', ')}.` : '';
    if (!st.encryptionAvailable) {
      save.disabled = true;
      cardIn.disabled = true;
      pinIn.disabled = true;
      cardState.textContent = 'This computer cannot encrypt saved passwords, so the card cannot be saved.';
    } else if (!cardState.textContent || cardState.textContent === 'Saved' || cardState.textContent === 'Forgotten') {
      cardState.textContent = st.cardSaved ? 'Saved' : '';
    }
    forget.disabled = !st.cardSaved;
    dbs.replaceChildren();
    let vendor = '';
    for (const d of st.databases) {
      if (d.vendorLabel !== vendor) {
        vendor = d.vendorLabel;
        dbs.append(el('div', 'pmd-library-vendor', vendor));
      }
      const l = el('label', 'pmd-library-db');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = databaseOn(d);
      box.addEventListener('change', () => setDatabaseOn(d.id, box.checked));
      l.append(box, document.createTextNode(` ${d.label}${d.confidence === 'low' ? ' (search link unconfirmed)' : ''}`));
      dbs.append(l);
    }
  }

  void api.libraryStatus().then(render).catch(() => {
    statusLine.textContent = 'Library search is not available.';
  });
  let seen = false;
  const off = api.onLibraryChanged?.(() => {
    // Stop listening once the settings row has left the page.
    if (wrap.isConnected) seen = true;
    else if (seen) {
      off?.();
      return;
    }
    void api.libraryStatus().then(render);
  });
  return wrap;
}
