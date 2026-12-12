/**
 * openCaselist sign-in: a small form (Tabroom email + password) and the
 * dialog that shows it. The email and password go to openCaselist only
 * (caselist-session.ts → caselist-api.ts) and are not kept; the password
 * field is cleared on every submit. The session token lives in memory
 * until this window closes.
 */

import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import { toCaselistError } from './caselist-api.js';
import { caselistSignIn } from './caselist-session.js';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function button(label: string, primary = false): HTMLButtonElement {
  const b = el('button', primary ? 'pmd-text-prompt-ok' : 'pmd-route-cancel', label);
  b.type = 'button';
  return b;
}

let idSeq = 0;
const uid = (base: string): string => `${base}-${++idSeq}`;

function setStatus(status: HTMLElement, message: string, isError: boolean): void {
  status.textContent = message;
  status.classList.toggle('pmd-caselist-status-error', isError && !!message);
}

/** The sign-in form. Calls `onSignedIn` after a successful sign-in. */
export function buildSignInForm(onSignedIn: () => void, opts: { before?: HTMLElement[] } = {}): HTMLElement & { focusFirst?: () => void } {
  const form = el('form', 'pmd-caselist-signin') as HTMLFormElement & { focusFirst?: () => void };
  form.noValidate = true;
  form.append(
    el(
      'p',
      'pmd-caselist-note',
      'Sign in with your Tabroom email and password. They go to openCaselist only; CardMirror keeps the session, not your password, and forgets it when this window closes.',
    ),
  );
  const emailId = uid('pmd-caselist-email');
  const passId = uid('pmd-caselist-password');
  const emailLabel = el('label', 'pmd-caselist-label', 'Tabroom email');
  emailLabel.htmlFor = emailId;
  const email = el('input', 'pmd-text-prompt-input pmd-caselist-input');
  email.id = emailId;
  email.type = 'email';
  email.autocomplete = 'username';
  email.spellcheck = false;
  const passLabel = el('label', 'pmd-caselist-label', 'Password');
  passLabel.htmlFor = passId;
  const pass = el('input', 'pmd-text-prompt-input pmd-caselist-input');
  pass.id = passId;
  pass.type = 'password';
  pass.autocomplete = 'current-password';
  const status = el('p', 'pmd-caselist-status');
  status.setAttribute('role', 'status');
  const submit = button('Sign in', true);
  submit.type = 'submit';
  const row = el('div', 'pmd-caselist-signin-actions');
  row.append(...(opts.before ?? []), submit);
  form.append(emailLabel, email, passLabel, pass, status, row);

  let busy = false;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    const address = email.value.trim();
    const secret = pass.value;
    pass.value = '';
    if (!address || !secret) {
      setStatus(status, 'Enter your Tabroom email and password.', true);
      (address ? pass : email).focus();
      return;
    }
    busy = true;
    submit.disabled = true;
    setStatus(status, 'Signing in…', false);
    void caselistSignIn(address, secret)
      .then(() => {
        setStatus(status, '', false);
        onSignedIn();
      })
      .catch((err: unknown) => {
        setStatus(status, toCaselistError(err).message, true);
        pass.focus();
      })
      .finally(() => {
        busy = false;
        submit.disabled = false;
      });
  });
  form.focusFirst = () => (email.value ? pass : email).focus();
  return form;
}

/** Show the sign-in dialog; resolves true once signed in, false if the
 *  user closes it. */
export function promptCaselistSignIn(): Promise<boolean> {
  return new Promise((resolve) => {
    const restoreFocus = captureFocusForDialog();
    const token = pushOverlay();
    const overlay = el('div', 'pmd-route-overlay');
    const dialog = el('div', 'pmd-route-dialog pmd-text-prompt-dialog pmd-caselist-dialog');
    const header = el('div', 'pmd-route-header', 'Sign in to openCaselist');
    let settled = false;
    let removeKeys = (): void => {};
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      popOverlay(token);
      overlay.remove();
      removeKeys();
      restoreFocus();
      resolve(ok);
    };
    const cancel = button('Cancel');
    cancel.addEventListener('click', () => finish(false));
    const form = buildSignInForm(() => finish(true), { before: [cancel] });
    dialog.append(header, form);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', (e) => {
      if (isBackdropClick(e, overlay)) finish(false);
    });
    removeKeys = installModalKeys(dialog, token, (e) => {
      if (e.key === 'Escape') {
        finish(false);
        return true;
      }
      return false;
    });
    document.body.appendChild(overlay);
    armDialogFocus(dialog, 'dialog', 'Sign in to openCaselist');
    form.focusFirst?.();
  });
}
