/**
 * openCaselist UI: the sign-in form (Settings → Caselist, and inline in
 * the dialogs when signed out), the Prep Out dialog, and the Import from
 * Caselist dialog. One shared dialog does both commands: pick a caselist
 * and type an opponent (type-ahead over the caselist's schools, then the
 * chosen school's teams); Prep Out builds a prep doc, Import lists the
 * team's open-source documents to open or insert.
 *
 * Every failure is one calm line in the dialog (see caselistMessage);
 * an expired sign-in swaps the dialog to the sign-in form and back.
 */

import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import { settings } from '../settings.js';
import { showToast } from '../toast.js';
import { serializeNative } from '../../index.js';
import { CaselistError, caselistMessage, downloadPathFromHref, toCaselistError } from './caselist-api.js';
import {
  readCaselists,
  readCites,
  readRounds,
  readSchools,
  readTeams,
  roundLabel,
  type CaselistInfo,
  type CaselistRound,
  type CaselistSchool,
  type CaselistTeam,
} from './caselist-model.js';
import {
  caselistClient,
  caselistSignIn,
  caselistSignOut,
  isCaselistSignedIn,
  onCaselistSessionChange,
} from './caselist-session.js';
import { matchOpponents, type OpponentSuggestion } from './opponent-match.js';
import { buildPrepDoc, newestFirst, prepDocFilename, shortDate } from './prep-out.js';

/** What the dialogs need from the app shell. */
export interface CaselistAppDeps {
  /** Open bytes as a new, unsaved document (a new window, pane or tab,
   *  as the current layout does). `dirty` marks it as unsaved work. */
  openDocument: (filename: string, bytes: Uint8Array, opts?: { dirty?: boolean }) => Promise<void>;
  /** Insert a .docx's content into the active document after the
   *  cursor's block. False when there is no document to insert into. */
  insertDocument: (filename: string, bytes: Uint8Array) => Promise<boolean>;
  hasActiveDocument: () => boolean;
}

// ─── Caches (this window, this session) ───────────────────────────────

let caselistsCache: CaselistInfo[] | null = null;
const schoolsCache = new Map<string, CaselistSchool[]>();
const teamsCache = new Map<string, CaselistTeam[]>();
const roundsCache = new Map<string, CaselistRound[]>();

/** Bumped on every sign-in / sign-out: an answer fetched under an older
 *  session is not cached. */
let sessionEpoch = 0;

onCaselistSessionChange(() => {
  sessionEpoch++;
  if (isCaselistSignedIn()) return;
  caselistsCache = null;
  schoolsCache.clear();
  teamsCache.clear();
  roundsCache.clear();
});

const teamKey = (slug: string, school: string): string => `${slug}\u0000${school}`;
const roundsKey = (slug: string, school: string, team: string): string => `${slug}\u0000${school}\u0000${team}`;

async function loadCaselists(): Promise<CaselistInfo[]> {
  if (caselistsCache) return caselistsCache;
  const epoch = sessionEpoch;
  const lists = readCaselists(await caselistClient().caselists());
  if (epoch === sessionEpoch) caselistsCache = lists;
  return lists;
}
async function loadSchools(slug: string): Promise<CaselistSchool[]> {
  let s = schoolsCache.get(slug);
  if (!s) {
    const epoch = sessionEpoch;
    s = readSchools(await caselistClient().schools(slug));
    if (epoch === sessionEpoch) schoolsCache.set(slug, s);
  }
  return s;
}
async function loadTeams(slug: string, school: string): Promise<CaselistTeam[]> {
  const key = teamKey(slug, school);
  let t = teamsCache.get(key);
  if (!t) {
    const epoch = sessionEpoch;
    t = readTeams(await caselistClient().teams(slug, school));
    if (epoch === sessionEpoch) teamsCache.set(key, t);
  }
  return t;
}
async function loadRounds(slug: string, school: string, team: string): Promise<CaselistRound[]> {
  const key = roundsKey(slug, school, team);
  let r = roundsCache.get(key);
  if (!r) {
    const epoch = sessionEpoch;
    r = readRounds(await caselistClient().rounds(slug, school, team)).sort(newestFirst);
    if (epoch === sessionEpoch) roundsCache.set(key, r);
  }
  return r;
}

// ─── Small DOM helpers ────────────────────────────────────────────────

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

// ─── Sign-in form ─────────────────────────────────────────────────────

/** The sign-in form. Calls `onSignedIn` after a successful sign-in. The
 *  password field is cleared whatever happens. */
export function buildSignInForm(
  onSignedIn: () => void,
  opts: { compact?: boolean; before?: HTMLElement[] } = {},
): HTMLElement {
  const form = el('form', 'pmd-caselist-signin');
  form.noValidate = true;
  const note = el(
    'p',
    'pmd-caselist-note',
    opts.compact
      ? 'Sign in with your Tabroom account. Your password goes to openCaselist only and is not kept.'
      : 'Sign in with your Tabroom email and password. They go to openCaselist only; CardMirror keeps the session, not your password, and forgets it when this window closes.',
  );
  form.appendChild(note);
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
  // Callers focus the email field when they show the form.
  (form as HTMLElement & { focusFirst?: () => void }).focusFirst = () => (email.value ? pass : email).focus();
  return form;
}

function focusForm(form: HTMLElement): void {
  (form as HTMLElement & { focusFirst?: () => void }).focusFirst?.();
}

function setStatus(status: HTMLElement, message: string, isError: boolean): void {
  status.textContent = message;
  status.classList.toggle('pmd-caselist-status-error', isError && !!message);
}

/** Settings → Caselist: sign-in state, the form or a Sign out button. */
export function buildCaselistSettingsSection(): HTMLElement {
  const section = el('section', 'pmd-caselist-settings');
  section.dataset['anchor'] = 'caselist-sign-in';
  const heading = el('h3', 'pmd-settings-section-title', 'openCaselist account');
  const body = el('div', 'pmd-caselist-settings-body');
  section.append(heading, body);
  const render = (): void => {
    body.replaceChildren();
    if (isCaselistSignedIn()) {
      body.appendChild(
        el('p', 'pmd-caselist-note', 'Signed in to openCaselist. The sign-in lasts until you close this window.'),
      );
      const out = button('Sign out');
      out.addEventListener('click', () => caselistSignOut());
      const row = el('div', 'pmd-caselist-signin-actions');
      row.appendChild(out);
      body.appendChild(row);
    } else {
      body.appendChild(buildSignInForm(() => render()));
    }
  };
  render();
  // Re-render on sign-in / sign-out; once the settings dialog has dropped
  // this section, the next change unsubscribes instead.
  const off = onCaselistSessionChange(() => {
    if (!section.isConnected) {
      off();
      return;
    }
    render();
  });
  return section;
}

// ─── Sign-in dialog (links clicked while signed out) ──────────────────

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
    const form = buildSignInForm(() => finish(true), { compact: true, before: [cancel] });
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
    focusForm(form);
  });
}

/** Run the app-side step after a dialog has closed; a failure there is
 *  the app's (not openCaselist's), so it gets its own message. */
async function handOff(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.error('Caselist: opening the document failed:', err);
    showToast(`Couldn't open the document: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── Prep Out / Import dialog ─────────────────────────────────────────

export type CaselistDialogMode = 'prep' | 'import';

interface Picked {
  caselist: CaselistInfo;
  school: CaselistSchool;
  team: CaselistTeam;
}

let openDialog = false;

export function openCaselistDialog(mode: CaselistDialogMode, deps: CaselistAppDeps): void {
  if (openDialog) return;
  openDialog = true;
  const restoreFocus = captureFocusForDialog();
  const token = pushOverlay();
  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', `pmd-route-dialog pmd-text-prompt-dialog pmd-caselist-dialog${mode === 'prep' ? ' pmd-prepout-dialog' : ''}`);
  const title = mode === 'prep' ? 'Prep Out' : 'Import from Caselist';
  const header = el('div', 'pmd-route-header', title);
  const blurb = el(
    'p',
    'pmd-text-prompt-detail',
    mode === 'prep'
      ? 'Type an opponent to build a prep doc from their disclosed rounds, cites and round reports.'
      : 'Type a team, then pick one of their open-source documents.',
  );
  const signInHost = el('div', 'pmd-caselist-signin-host');
  const main = el('div', 'pmd-caselist-main');

  // Caselist picker.
  const caselistId = uid('pmd-caselist-season');
  const caselistLabel = el('label', 'pmd-caselist-label', 'Caselist');
  caselistLabel.htmlFor = caselistId;
  const caselistSelect = el('select', 'pmd-caselist-select');
  caselistSelect.id = caselistId;

  // Opponent combobox.
  const oppId = uid('pmd-caselist-opponent');
  const listId = uid('pmd-caselist-suggestions');
  const oppLabel = el('label', 'pmd-caselist-label', mode === 'prep' ? 'Opponent' : 'Team');
  oppLabel.htmlFor = oppId;
  const combo = el('div', 'pmd-caselist-combo');
  const input = el('input', 'pmd-text-prompt-input pmd-caselist-input');
  input.id = oppId;
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'School or team, e.g. Harborview AvBe';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', listId);
  input.setAttribute('aria-expanded', 'false');
  const list = el('ul', 'pmd-caselist-suggestions');
  list.id = listId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Matching schools and teams');
  list.hidden = true;
  combo.append(input, list);

  const status = el('p', 'pmd-caselist-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  // Import: the team's open-source documents.
  const docsLabel = el('div', 'pmd-caselist-label', 'Open-source documents');
  const docsList = el('div', 'pmd-checklist-list pmd-caselist-docs');
  docsList.setAttribute('role', 'radiogroup');
  docsList.setAttribute('aria-label', 'Open-source documents');
  docsLabel.hidden = true;
  docsList.hidden = true;

  main.append(caselistLabel, caselistSelect, oppLabel, combo, status);
  if (mode === 'import') main.append(docsLabel, docsList);

  const buttons = el('div', 'pmd-text-prompt-buttons');
  const cancel = button('Cancel');
  const primary = button(mode === 'prep' ? 'Build prep doc' : 'Open as new doc', true);
  const insert = button('Insert into this doc');
  primary.disabled = true;
  insert.disabled = true;
  buttons.append(cancel);
  if (mode === 'import') buttons.append(insert);
  buttons.append(primary);
  dialog.append(header, blurb, signInHost, main, buttons);
  overlay.appendChild(dialog);

  // ── State ──
  let caselists: CaselistInfo[] = [];
  let schools: CaselistSchool[] = [];
  let suggestions: OpponentSuggestion[] = [];
  let active = -1;
  let picked: Picked | null = null;
  let rounds: CaselistRound[] = [];
  let busy = false;
  let generation = 0; // drops answers to superseded picks and actions
  let seasonGen = 0; // drops answers to superseded caselist / school loads
  let settled = false;

  const currentCaselist = (): CaselistInfo | null => caselists.find((c) => c.slug === caselistSelect.value) ?? null;
  const selectedDoc = (): CaselistRound | null => {
    const box = docsList.querySelector<HTMLInputElement>('input:checked');
    return box ? (rounds.find((r) => String(r.id) === box.value) ?? null) : null;
  };
  const refreshButtons = (): void => {
    if (mode === 'prep') primary.disabled = busy || !picked;
    else {
      const doc = selectedDoc();
      primary.disabled = busy || !doc;
      insert.disabled = busy || !doc || !deps.hasActiveDocument();
    }
  };

  const fail = (err: unknown): void => {
    if (!(err instanceof CaselistError)) {
      console.error('Caselist:', err);
      setStatus(status, `Something went wrong: ${err instanceof Error ? err.message : String(err)}`, true);
      return;
    }
    const e = err;
    if (e.kind === 'auth') {
      showSignIn(caselistMessage('auth'));
      return;
    }
    setStatus(status, e.message, true);
  };

  const close = (): void => {
    if (settled) return;
    settled = true;
    openDialog = false;
    generation++;
    seasonGen++;
    popOverlay(token);
    overlay.remove();
    removeKeys();
    offSession();
    restoreFocus();
  };

  // ── Sign-in swap ──
  const showSignIn = (message?: string): void => {
    main.hidden = true;
    primary.hidden = true;
    insert.hidden = true;
    blurb.hidden = true;
    signInHost.replaceChildren();
    if (message) {
      const m = el('p', 'pmd-caselist-status pmd-caselist-status-error', message);
      signInHost.appendChild(m);
    }
    const formCancel = button('Cancel');
    formCancel.addEventListener('click', close);
    const form = buildSignInForm(() => showMain(), { compact: true, before: [formCancel] });
    buttons.hidden = true;
    signInHost.appendChild(form);
    signInHost.hidden = false;
    focusForm(form);
  };
  const showMain = (): void => {
    signInHost.hidden = true;
    signInHost.replaceChildren();
    main.hidden = false;
    buttons.hidden = false;
    primary.hidden = false;
    insert.hidden = false;
    blurb.hidden = false;
    void loadSeason();
    // A pick interrupted by the expired sign-in resumes.
    if (picked) void loadPicked(picked);
    else {
      busy = false;
      refreshButtons();
    }
    input.focus();
  };

  // ── Loading ──
  const loadSeason = async (): Promise<void> => {
    const gen = ++seasonGen;
    try {
      if (caselists.length === 0) {
        setStatus(status, 'Loading caselists…', false);
        caselists = await loadCaselists();
        if (gen !== seasonGen) return;
        caselistSelect.replaceChildren();
        let lastArchived: boolean | null = null;
        let group: HTMLOptGroupElement | null = null;
        for (const c of caselists) {
          if (c.archived !== lastArchived) {
            group = el('optgroup');
            group.label = c.archived ? 'Past seasons' : 'Current seasons';
            caselistSelect.appendChild(group);
            lastArchived = c.archived;
          }
          const opt = el('option', undefined, c.name);
          opt.value = c.slug;
          group!.appendChild(opt);
        }
        const preferred = settings.get('caselistDefault').trim();
        caselistSelect.value = caselists.some((c) => c.slug === preferred) ? preferred : (caselists[0]?.slug ?? '');
      }
      const season = currentCaselist();
      if (!season) {
        setStatus(status, 'No caselists found on openCaselist.', true);
        return;
      }
      setStatus(status, 'Loading schools…', false);
      schools = await loadSchools(season.slug);
      if (gen !== seasonGen) return;
      setStatus(status, picked ? status.textContent ?? '' : '', false);
      refreshSuggestions();
    } catch (err) {
      if (gen === seasonGen) fail(err);
    }
  };

  const loadPicked = async (p: Picked): Promise<void> => {
    const gen = ++generation;
    busy = true;
    refreshButtons();
    setStatus(status, `Loading ${p.team.displayName}…`, false);
    try {
      rounds = await loadRounds(p.caselist.slug, p.school.name, p.team.name);
      if (gen !== generation) return;
      const aff = rounds.filter((r) => r.side === 'A').length;
      const last = rounds[0];
      if (rounds.length === 0) {
        setStatus(status, `${p.team.displayName} hasn’t disclosed any rounds on this caselist.`, false);
      } else {
        setStatus(
          status,
          `${rounds.length} round${rounds.length === 1 ? '' : 's'} disclosed (${aff} Aff, ${rounds.length - aff} Neg). Latest: ${roundLabel(last!)}${last!.disclosedAt ? `, ${shortDate(last!.disclosedAt)}` : ''}.`,
          false,
        );
      }
      if (mode === 'import') renderDocs();
    } catch (err) {
      if (gen === generation) {
        picked = null;
        fail(err);
      }
    } finally {
      if (gen === generation) {
        busy = false;
        refreshButtons();
      }
    }
  };

  const renderDocs = (): void => {
    docsList.replaceChildren();
    const docs = rounds.filter((r) => r.opensource);
    docsLabel.hidden = false;
    docsList.hidden = false;
    if (docs.length === 0) {
      docsList.appendChild(el('div', 'pmd-caselist-empty', 'No open-source documents for this team yet.'));
      refreshButtons();
      return;
    }
    const name = uid('pmd-caselist-doc');
    docs.forEach((r, i) => {
      const row = el('label', 'pmd-checklist-row pmd-caselist-doc-row');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = name;
      radio.value = String(r.id);
      if (i === 0) radio.checked = true;
      const label = el(
        'span',
        'pmd-checklist-label',
        `${roundLabel(r)}, ${r.side === 'A' ? 'Aff' : 'Neg'}${r.opponent ? ` vs ${r.opponent}` : ''}`,
      );
      const detail = el('span', 'pmd-caselist-doc-date', shortDate(r.disclosedAt));
      row.append(radio, label, detail);
      docsList.appendChild(row);
    });
    refreshButtons();
  };

  // ── Type-ahead ──
  const teamsOf = (s: CaselistSchool): CaselistTeam[] | undefined => {
    const season = currentCaselist();
    return season ? teamsCache.get(teamKey(season.slug, s.name)) : undefined;
  };

  const renderSuggestions = (): void => {
    list.replaceChildren();
    suggestions.forEach((s, i) => {
      const li = el('li', 'pmd-caselist-option');
      li.id = `${listId}-${i}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', i === active ? 'true' : 'false');
      li.appendChild(el('span', 'pmd-caselist-option-label', s.label));
      if (s.detail) li.appendChild(el('span', 'pmd-caselist-option-detail', s.detail));
      if (s.kind === 'school') li.appendChild(el('span', 'pmd-caselist-option-hint', 'teams'));
      li.addEventListener('mousedown', (e) => {
        e.preventDefault(); // keep focus in the input
        choose(i);
      });
      list.appendChild(li);
    });
    const open = suggestions.length > 0 && document.activeElement === input;
    list.hidden = !open;
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (active >= 0 && open) input.setAttribute('aria-activedescendant', `${listId}-${active}`);
    else input.removeAttribute('aria-activedescendant');
  };

  const refreshSuggestions = (): void => {
    if (picked && input.value === picked.team.displayName) {
      suggestions = [];
      renderSuggestions();
      return;
    }
    const match = matchOpponents(input.value, schools, teamsOf);
    suggestions = match.suggestions;
    active = suggestions.length > 0 ? 0 : -1;
    renderSuggestions();
    const season = currentCaselist();
    if (match.wantTeamsOf && season) {
      const school = match.wantTeamsOf;
      const gen = seasonGen;
      void loadTeams(season.slug, school.name)
        .then(() => {
          if (gen === seasonGen && !settled) refreshSuggestions();
        })
        .catch((err: unknown) => {
          if (gen === seasonGen && !settled) fail(err);
        });
    }
  };

  const choose = (i: number): void => {
    const s = suggestions[i];
    const season = currentCaselist();
    if (!s || !season) return;
    if (s.kind === 'school') {
      input.value = `${s.school.displayName} `;
      refreshSuggestions();
      return;
    }
    input.value = s.team.displayName;
    picked = { caselist: season, school: s.school, team: s.team };
    suggestions = [];
    renderSuggestions();
    void loadPicked(picked);
  };

  const clearPick = (): void => {
    if (!picked) return;
    picked = null;
    rounds = [];
    generation++;
    busy = false;
    setStatus(status, '', false);
    docsList.replaceChildren();
    docsLabel.hidden = true;
    docsList.hidden = true;
    refreshButtons();
  };

  input.addEventListener('input', () => {
    if (picked && input.value !== picked.team.displayName) clearPick();
    refreshSuggestions();
  });
  input.addEventListener('focus', renderSuggestions);
  input.addEventListener('blur', () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  });
  caselistSelect.addEventListener('change', () => {
    settings.set('caselistDefault', caselistSelect.value);
    clearPick();
    schools = [];
    void loadSeason();
  });
  docsList.addEventListener('change', refreshButtons);

  // ── Actions ──
  const buildPrep = async (): Promise<void> => {
    const p = picked;
    if (!p || busy) return;
    busy = true;
    refreshButtons();
    const gen = generation;
    setStatus(status, `Pulling ${p.team.displayName}’s cites…`, false);
    try {
      const cites = readCites(await caselistClient().cites(p.caselist.slug, p.school.name, p.team.name));
      if (gen !== generation || settled) return;
      const doc = buildPrepDoc({
        teamLabel: p.team.displayName,
        caselistName: p.caselist.name,
        rounds,
        cites,
        downloadUrl: (path) => caselistClient().downloadUrl(path),
        now: new Date(),
      });
      const bytes = serializeNative(doc);
      close();
      await handOff(() => deps.openDocument(prepDocFilename(p.team.displayName), bytes, { dirty: true }));
    } catch (err) {
      if (gen === generation && !settled) fail(err);
    } finally {
      if (gen === generation && !settled) {
        busy = false;
        refreshButtons();
      }
    }
  };

  const fetchDoc = async (into: 'new' | 'current'): Promise<void> => {
    const r = selectedDoc();
    if (!r || busy) return;
    busy = true;
    refreshButtons();
    const gen = generation;
    setStatus(status, 'Downloading…', false);
    try {
      const file = await caselistClient().download(r.opensource);
      if (gen !== generation || settled) return;
      close();
      await handOff(async () => {
        if (into === 'new') await deps.openDocument(file.filename, file.bytes);
        else if (!(await deps.insertDocument(file.filename, file.bytes))) showToast('Open a document to insert into.');
      });
    } catch (err) {
      if (gen === generation && !settled) fail(err);
    } finally {
      if (gen === generation && !settled) {
        busy = false;
        refreshButtons();
      }
    }
  };

  cancel.addEventListener('click', close);
  primary.addEventListener('click', () => void (mode === 'prep' ? buildPrep() : fetchDoc('new')));
  insert.addEventListener('click', () => void fetchDoc('current'));
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  const removeKeys = installModalKeys(dialog, token, (e) => {
    const inInput = e.target === input;
    const listOpen = !list.hidden && suggestions.length > 0;
    if (e.key === 'Escape') {
      if (inInput && listOpen) {
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        return true;
      }
      close();
      return true;
    }
    if (inInput && listOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      active = (active + step + suggestions.length) % suggestions.length;
      renderSuggestions();
      return true;
    }
    if (e.key === 'Enter') {
      if (e.target instanceof HTMLButtonElement) return false; // native activation
      if (signInHost.contains(e.target as Node)) return false; // the form submits itself
      if (inInput && listOpen && active >= 0) {
        choose(active);
        return true;
      }
      if (!primary.disabled) primary.click();
      return true;
    }
    return false;
  });
  const offSession = onCaselistSessionChange(() => {
    if (!isCaselistSignedIn() && !settled && signInHost.hidden) showSignIn(caselistMessage('auth'));
  });

  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', title);
  signInHost.hidden = true;
  if (isCaselistSignedIn()) showMain();
  else showSignIn();
}

// ─── Links in prep docs ───────────────────────────────────────────────

/** Download the open-source document a prep-doc link points at, and open
 *  it. Signs in first when needed. */
export async function openCaselistLink(href: string, deps: CaselistAppDeps): Promise<void> {
  const path = downloadPathFromHref(href);
  if (!path) return;
  if (!isCaselistSignedIn() && !(await promptCaselistSignIn())) return;
  showToast('Downloading from openCaselist…');
  let file;
  try {
    file = await caselistClient().download(path);
  } catch (err) {
    const e = toCaselistError(err);
    if (e.kind === 'auth' && (await promptCaselistSignIn())) {
      await openCaselistLink(href, deps);
      return;
    }
    showToast(e.message);
    return;
  }
  await handOff(() => deps.openDocument(file.filename, file.bytes));
}

export { CaselistError };
