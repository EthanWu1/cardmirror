/**
 * The Scout dialog: one search box (schools and teams together), a side
 * toggle (Aff / Neg / Both) and a small topic (caselist) picker. Picking a
 * team or a school and pressing Scout pulls their disclosure from
 * openCaselist and opens it as one new document (scout-doc.ts).
 *
 * A school is pulled one team at a time, with a progress line and a Stop
 * button. Signed out, the dialog shows the inline sign-in form first.
 * Every failure is one calm line (see caselistMessage).
 */

import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import { settings } from '../settings.js';
import { showToast } from '../toast.js';
import { serializeNative } from '../../index.js';
import { CaselistError, caselistMessage } from './caselist-api.js';
import { readCites, roundLabel, type CaselistInfo, type CaselistSchool, type CaselistTeam } from './caselist-model.js';
import { caselistClient, isCaselistSignedIn, onCaselistSessionChange } from './caselist-session.js';
import {
  buildSignInForm,
  button,
  cachedTeams,
  el,
  focusForm,
  handOff,
  loadCaselists,
  loadRounds,
  loadSchools,
  loadTeams,
  setStatus,
  uid,
  type CaselistAppDeps,
} from './caselist-ui.js';
import { newestFirst, shortDate } from './prep-out.js';
import { buildScoutDoc, gatherSchool, gatherTeam, scoutDocFilename, sidesOf, type ScoutLoaders, type ScoutSide, type ScoutTeamResult } from './scout-doc.js';
import { openSourceNote, pullOpenSourceDocs, SCHOOL_MAX_DOCS, timeLeft, type OpenSourcePull } from './scout-cards.js';
import { teamsInPeriod, topicCalendar, topicLabel, topicNameKey, topicPeriods } from './scout-topics.js';
import { openDocxOffThread } from '../docx-open.js';
import { assertSafeDocxSize } from './scout-cards.js';
import { pickDefaultCaselist, scoutSearch, shortTeamLabel, type ScoutSuggestion } from './scout-search.js';

type Target = { kind: 'team'; school: CaselistSchool; team: CaselistTeam } | { kind: 'school'; school: CaselistSchool };

let openDialog = false;
/** The side last scouted, for this window's session. */
let lastSide: ScoutSide = 'both';

const targetLabel = (t: Target): string => (t.kind === 'team' ? t.team.displayName : t.school.displayName);

export function openScoutDialog(deps: CaselistAppDeps): void {
  if (openDialog) return;
  openDialog = true;
  const restoreFocus = captureFocusForDialog();
  const token = pushOverlay();
  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-text-prompt-dialog pmd-caselist-dialog pmd-scout-dialog');
  const header = el('div', 'pmd-route-header', 'Scout');
  const blurb = el(
    'p',
    'pmd-text-prompt-detail',
    'Type a team or a school. Every position they have disclosed this season (or on the topic you pick), with the cards from their open-source documents, goes into one doc.',
  );
  const signInHost = el('div', 'pmd-caselist-signin-host');
  const main = el('div', 'pmd-caselist-main');

  // Search combobox.
  const inputId = uid('pmd-scout-search');
  const listId = uid('pmd-scout-suggestions');
  const searchLabel = el('label', 'pmd-caselist-label', 'Team or school');
  searchLabel.htmlFor = inputId;
  const combo = el('div', 'pmd-caselist-combo');
  const input = el('input', 'pmd-text-prompt-input pmd-caselist-input');
  input.id = inputId;
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'e.g. Westminster AP, or Westminster';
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

  // Side toggle + topic picker, side by side.
  const options = el('div', 'pmd-scout-options');
  const sideGroup = el('div', 'pmd-scout-option');
  const sideLabelEl = el('div', 'pmd-caselist-label', 'Side');
  const sides = el('div', 'pmd-theme-editor pmd-scout-sides');
  sides.setAttribute('role', 'group');
  sides.setAttribute('aria-label', 'Side');
  let side: ScoutSide = lastSide;
  const sideButtons: Array<[ScoutSide, HTMLButtonElement]> = (
    [
      ['A', 'Aff'],
      ['N', 'Neg'],
      ['both', 'Both'],
    ] as const
  ).map(([value, label]) => {
    const b = el('button', 'pmd-theme-editor-btn', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      side = value;
      lastSide = value;
      syncSides();
    });
    sides.appendChild(b);
    return [value, b];
  });
  const syncSides = (): void => {
    for (const [value, b] of sideButtons) b.setAttribute('aria-pressed', value === side ? 'true' : 'false');
  };
  syncSides();
  sideGroup.append(sideLabelEl, sides);

  const seasonGroup = el('div', 'pmd-scout-option pmd-scout-topic');
  const seasonId = uid('pmd-scout-season');
  const seasonLabel = el('label', 'pmd-caselist-label', 'Season');
  seasonLabel.htmlFor = seasonId;
  const seasonSelect = el('select', 'pmd-caselist-select');
  seasonSelect.id = seasonId;
  seasonGroup.append(seasonLabel, seasonSelect);
  options.append(sideGroup, seasonGroup);

  // Topic (LD / PF only): which resolution period's rounds to use.
  const periodGroup = el('div', 'pmd-scout-option pmd-scout-period');
  const periodId = uid('pmd-scout-period');
  const periodLabelEl = el('label', 'pmd-caselist-label', 'Topic');
  periodLabelEl.htmlFor = periodId;
  const periodRow = el('div', 'pmd-scout-period-row');
  const periodSelect = el('select', 'pmd-caselist-select');
  periodSelect.id = periodId;
  const periodName = el('input', 'pmd-text-prompt-input pmd-caselist-input');
  periodName.type = 'text';
  periodName.maxLength = 40;
  periodName.placeholder = 'Name this topic, e.g. Space col';
  periodName.setAttribute('aria-label', 'Topic name');
  periodName.hidden = true;
  const renameBtn = button('Rename');
  renameBtn.title = 'Name this topic period so you recognise it next time';
  periodRow.append(periodSelect, periodName, renameBtn);
  periodGroup.append(periodLabelEl, periodRow);
  periodGroup.hidden = true;

  const status = el('p', 'pmd-caselist-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  main.append(searchLabel, combo, options, periodGroup, status);

  const buttons = el('div', 'pmd-text-prompt-buttons');
  const cancel = button('Cancel');
  const primary = button('Scout', true);
  primary.disabled = true;
  buttons.append(cancel, primary);
  dialog.append(header, blurb, signInHost, main, buttons);
  overlay.appendChild(dialog);

  // ── State ──
  let caselists: CaselistInfo[] = [];
  let schools: CaselistSchool[] = [];
  let suggestions: ScoutSuggestion[] = [];
  let active = -1;
  let target: Target | null = null;
  let running = false;
  let generation = 0; // drops answers to superseded picks and runs
  let seasonGen = 0; // drops answers to superseded topic / school loads
  let settled = false;
  /** Schools whose teams the type-ahead already asked for. */
  const prefetched = new Set<string>();

  /** Drop whatever pick or run is in flight; a run that was going is
   *  over, so the buttons go back to Cancel / Scout. */
  const supersede = (): number => {
    generation++;
    if (running) {
      running = false;
      refreshButtons();
    }
    return generation;
  };

  const currentCaselist = (): CaselistInfo | null => caselists.find((c) => c.slug === seasonSelect.value) ?? null;
  const refreshButtons = (): void => {
    primary.disabled = running || !target;
    cancel.textContent = running ? 'Stop' : 'Cancel';
  };

  const fail = (err: unknown): void => {
    if (!(err instanceof CaselistError)) {
      console.error('Scout:', err);
      setStatus(status, `Something went wrong: ${err instanceof Error ? err.message : String(err)}`, true);
      return;
    }
    if (err.kind === 'auth') {
      showSignIn(caselistMessage('auth'));
      return;
    }
    setStatus(status, err.message, true);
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
    generation++;
    running = false;
    main.hidden = true;
    blurb.hidden = true;
    buttons.hidden = true;
    signInHost.replaceChildren();
    if (message) signInHost.appendChild(el('p', 'pmd-caselist-status pmd-caselist-status-error', message));
    const formCancel = button('Cancel');
    formCancel.addEventListener('click', close);
    const form = buildSignInForm(() => showMain(), { compact: true, before: [formCancel] });
    signInHost.appendChild(form);
    signInHost.hidden = false;
    focusForm(form);
  };
  const showMain = (): void => {
    signInHost.hidden = true;
    signInHost.replaceChildren();
    main.hidden = false;
    blurb.hidden = false;
    buttons.hidden = false;
    running = false;
    refreshButtons();
    void loadSeason();
    if (target) void preview(target);
    input.focus();
  };

  // ── Loading ──
  const loadSeason = async (): Promise<void> => {
    const gen = ++seasonGen;
    try {
      if (caselists.length === 0) {
        setStatus(status, 'Loading topics…', false);
        caselists = await loadCaselists();
        if (gen !== seasonGen) return;
        seasonSelect.replaceChildren();
        let lastArchived: boolean | null = null;
        let group: HTMLOptGroupElement | null = null;
        for (const c of caselists) {
          if (c.archived !== lastArchived) {
            group = el('optgroup');
            group.label = c.archived ? 'Past seasons' : 'Current seasons';
            seasonSelect.appendChild(group);
            lastArchived = c.archived;
          }
          const opt = el('option', undefined, c.name);
          opt.value = c.slug;
          group!.appendChild(opt);
        }
        seasonSelect.value =
          pickDefaultCaselist(caselists, settings.get('caselistDefault'))?.slug ?? '';
      }
      const season = currentCaselist();
      if (!season) {
        setStatus(status, 'No caselists found on openCaselist.', true);
        return;
      }
      if (!target) setStatus(status, 'Loading schools…', false);
      schools = await loadSchools(season.slug);
      if (gen !== seasonGen) return;
      if (!target) setStatus(status, '', false);
      refreshSuggestions();
    } catch (err) {
      if (gen === seasonGen) fail(err);
    }
  };

  // ── Gathering a pick (rounds and cites), and the topic choice ──
  /** The pick's disclosure, gathered ahead for the topic choice (LD / PF). */
  let gathered: { key: string; teams: ScoutTeamResult[] } | null = null;
  const pickKey = (t: Target, season: CaselistInfo): string =>
    [season.slug, t.kind, t.school.name, t.kind === 'team' ? t.team.name : ''].join('\u0000');

  /** A team's, or every team of a school's, rounds and cites (school
   *  teams one at a time, with progress). Null when superseded. */
  const gatherPick = async (
    t: Target,
    season: CaselistInfo,
    pickSide: ScoutSide,
    stale: () => boolean,
  ): Promise<ScoutTeamResult[] | null> => {
    const client = caselistClient();
    const loaders: ScoutLoaders = {
      rounds: (team) => loadRounds(season.slug, t.school.name, team),
      cites: async (team) => readCites(await client.cites(season.slug, t.school.name, team)),
    };
    if (t.kind === 'team') {
      setStatus(status, `Pulling ${t.team.displayName}’s cites…`, false);
      return [await gatherTeam({ name: t.team.name, label: t.team.displayName }, pickSide, loaders)];
    }
    setStatus(status, `Loading ${t.school.displayName}’s teams…`, false);
    const list = await loadTeams(season.slug, t.school.name);
    if (stale()) return null;
    return gatherSchool(
      list.map((team) => ({ name: team.name, label: shortTeamLabel(t.school, team) })),
      pickSide,
      loaders,
      {
        cancelled: stale,
        onProgress: (done, total, label) => {
          if (!stale() && done < total) setStatus(status, `Loading ${label}: ${done + 1} of ${total} teams…`, false);
        },
      },
    );
  };

  const forgetPeriods = (): void => {
    gathered = null;
    periodGroup.hidden = true;
    endRename(false);
  };

  /** List the pick's topic periods (newest first, then All topics), with
   *  the user's names; keeps the current choice when it still exists. */
  const renderPeriods = (): void => {
    const season = currentCaselist();
    const cal = topicCalendar(season);
    if (!season || !cal || !gathered) {
      periodGroup.hidden = true;
      return;
    }
    const school = gathered.key.split('\u0000')[1] === 'school';
    const periods = topicPeriods(
      gathered.teams.filter((tm) => tm.status === 'ok').map((tm) => ({ label: school ? tm.label : '', rounds: tm.rounds, cites: tm.cites })),
      cal,
    );
    if (periods.length === 0) {
      periodGroup.hidden = true;
      return;
    }
    const names = settings.get('scoutTopicNames');
    const prev = periodSelect.value;
    periodSelect.replaceChildren();
    for (const p of periods) {
      const opt = el('option', undefined, topicLabel(p, names[topicNameKey(season.slug, p.id)]));
      opt.value = p.id;
      periodSelect.appendChild(opt);
    }
    const all = el('option', undefined, 'All topics');
    all.value = 'all';
    periodSelect.appendChild(all);
    periodSelect.value = prev === 'all' || periods.some((p) => p.id === prev) ? prev : periods[0]!.id;
    periodGroup.hidden = false;
    syncRename();
  };

  const syncRename = (): void => {
    renameBtn.disabled = periodSelect.value === 'all';
  };
  const startRename = (): void => {
    const season = currentCaselist();
    if (!season || periodSelect.value === 'all') return;
    periodName.value = settings.get('scoutTopicNames')[topicNameKey(season.slug, periodSelect.value)] ?? '';
    periodSelect.hidden = true;
    renameBtn.hidden = true;
    periodName.hidden = false;
    periodName.focus();
    periodName.select();
  };
  /** Close the name box; `save` keeps what was typed (empty clears it). */
  function endRename(save: boolean): void {
    if (periodName.hidden) return;
    const season = currentCaselist();
    if (save && season && periodSelect.value !== 'all') {
      const names = { ...settings.get('scoutTopicNames') };
      const key = topicNameKey(season.slug, periodSelect.value);
      const name = periodName.value.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (name) names[key] = name;
      else delete names[key];
      settings.set('scoutTopicNames', names);
    }
    periodName.hidden = true;
    periodSelect.hidden = false;
    renameBtn.hidden = false;
    if (save) {
      renderPeriods();
      periodSelect.focus();
    }
  }
  renameBtn.addEventListener('click', startRename);
  periodSelect.addEventListener('change', syncRename);
  periodName.addEventListener('blur', () => endRename(true));

  /** One line about the pick: a team's rounds, or a school's teams. For
   *  LD and PF, also gathers the pick's rounds to offer the topic choice. */
  const preview = async (t: Target): Promise<void> => {
    const season = currentCaselist();
    if (!season) return;
    const gen = supersede();
    forgetPeriods();
    setStatus(status, `Loading ${targetLabel(t)}…`, false);
    try {
      let line: string;
      if (t.kind === 'team') {
        const rounds = await loadRounds(season.slug, t.school.name, t.team.name);
        if (gen !== generation) return;
        const aff = rounds.filter((r) => r.side === 'A').length;
        const last = rounds[0];
        line = last
          ? `${rounds.length} round${rounds.length === 1 ? '' : 's'} disclosed (${aff} Aff, ${rounds.length - aff} Neg). Latest: ${roundLabel(last)}${last.disclosedAt ? `, ${shortDate(last.disclosedAt)}` : ''}.`
          : `${t.team.displayName} hasn’t disclosed any rounds this season.`;
        if (!last) {
          setStatus(status, line, false);
          return;
        }
      } else {
        const teams = await loadTeams(season.slug, t.school.name);
        if (gen !== generation) return;
        line =
          teams.length === 0
            ? `${t.school.displayName} has no teams this season.`
            : `${t.school.displayName}: ${teams.length} team${teams.length === 1 ? '' : 's'}. Scout pulls them one at a time.`;
        if (teams.length === 0) {
          setStatus(status, line, false);
          return;
        }
      }
      setStatus(status, line, false);
      if (!topicCalendar(season)) return;
      // LD / PF: read the rounds now, so the topic periods can be offered.
      const teams = await gatherPick(t, season, 'both', () => gen !== generation || settled);
      if (!teams || gen !== generation || settled) return;
      gathered = { key: pickKey(t, season), teams };
      renderPeriods();
      setStatus(status, line, false);
    } catch (err) {
      if (gen === generation) fail(err);
    }
  };

  // ── Type-ahead ──
  const teamsOf = (s: CaselistSchool): CaselistTeam[] | undefined => {
    const season = currentCaselist();
    return season ? cachedTeams(season.slug, s.name) : undefined;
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
      li.appendChild(el('span', 'pmd-caselist-option-hint', s.kind === 'school' ? 'School' : 'Team'));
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
    if (target && input.value === targetLabel(target)) {
      suggestions = [];
      renderSuggestions();
      return;
    }
    const match = scoutSearch(input.value, schools, teamsOf);
    suggestions = match.suggestions;
    active = suggestions.length > 0 ? 0 : -1;
    renderSuggestions();
    const season = currentCaselist();
    // Background prefetch: each school at most once per dialog, and a
    // failure only stops prefetching it (picking the school still loads
    // its teams and reports any error then). Signed out is the exception.
    if (match.wantTeamsOf && season) {
      const school = match.wantTeamsOf;
      const key = `${season.slug}\u0000${school.name}`;
      if (prefetched.has(key)) return;
      prefetched.add(key);
      const gen = seasonGen;
      void loadTeams(season.slug, school.name)
        .then(() => {
          if (gen === seasonGen && !settled) refreshSuggestions();
        })
        .catch((err: unknown) => {
          if (gen === seasonGen && !settled && err instanceof CaselistError && err.kind === 'auth') fail(err);
        });
    }
  };

  const choose = (i: number): void => {
    const s = suggestions[i];
    if (!s) return;
    target = s.kind === 'team' ? { kind: 'team', school: s.school, team: s.team } : { kind: 'school', school: s.school };
    input.value = targetLabel(target);
    suggestions = [];
    renderSuggestions();
    refreshButtons();
    void preview(target);
  };

  const clearPick = (): void => {
    if (!target) return;
    target = null;
    supersede();
    forgetPeriods();
    setStatus(status, '', false);
    refreshButtons();
  };

  input.addEventListener('input', () => {
    if (target && input.value !== targetLabel(target)) clearPick();
    refreshSuggestions();
  });
  input.addEventListener('focus', renderSuggestions);
  input.addEventListener('blur', () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  });
  seasonSelect.addEventListener('change', () => {
    settings.set('caselistDefault', seasonSelect.value);
    clearPick();
    forgetPeriods();
    schools = [];
    void loadSeason();
  });

  // ── Scout ──
  const run = async (): Promise<void> => {
    const t = target;
    const season = currentCaselist();
    if (!t || !season || running) return;
    settings.set('caselistDefault', season.slug);
    running = true;
    refreshButtons();
    const gen = ++generation;
    const stale = (): boolean => gen !== generation || settled;
    const chosenSide = side;
    const client = caselistClient();
    const cal = topicCalendar(season);
    const chosenPeriod = cal && !periodGroup.hidden ? periodSelect.value : 'all';
    try {
      // Gathered already for the topic choice, or now.
      let teams = gathered?.key === pickKey(t, season) ? gathered.teams : await gatherPick(t, season, chosenSide, stale);
      if (!teams || stale()) return;
      // Only the chosen topic period's rounds (LD / PF).
      if (cal && chosenPeriod !== 'all') teams = teamsInPeriod(teams, cal, chosenPeriod);
      // The real cards: the rounds' open-source documents, paced and capped.
      const wanted = sidesOf(chosenSide);
      const withDocs = teams
        .filter((tm) => tm.status === 'ok')
        .flatMap((tm) =>
          tm.rounds
            .filter((r) => wanted.includes(r.side) && r.opensource.trim())
            .map((round) => ({ round, team: t.kind === 'school' ? tm.label : '' })),
        )
        .sort((a, b) => newestFirst(a.round, b.round));
      let openSource: OpenSourcePull | null = null;
      if (withDocs.length > 0) {
        openSource = await pullOpenSourceDocs(withDocs, {
          download: (path) => client.download(path),
          parse: async (bytes) => {
            assertSafeDocxSize(bytes);
            return (await openDocxOffThread(bytes)).doc;
          },
          // Every document of a team; a school's newest SCHOOL_MAX_DOCS.
          ...(t.kind === 'school' ? { maxDocs: SCHOOL_MAX_DOCS } : {}),
          cancelled: stale,
          onProgress: (done, total, waitingMs, etaMs) => {
            if (stale() || done >= total) return;
            const left = timeLeft(etaMs);
            setStatus(
              status,
              waitingMs > 0
                ? `Waiting ${Math.ceil(waitingMs / 1000)} s for openCaselist’s download limit (document ${done + 1} of ${total}${left ? ` · ${left}` : ''})…`
                : `Downloading ${done + 1} of ${total}${left ? ` · ${left}` : ''}…`,
              false,
            );
          },
        });
        if (!openSource || stale()) return;
      }
      const subject = targetLabel(t);
      const doc = buildScoutDoc({ kind: t.kind, side: chosenSide, teams, openSource });
      const bytes = serializeNative(doc);
      // Notes stay out of the document: what could not be read or loaded
      // is said once, as the dialog closes.
      const notes = [
        ...teams.filter((tm) => tm.status === 'error').map((tm) => `${tm.label} could not be loaded`),
        ...(openSource ? [openSourceNote(openSource)] : []),
      ].filter(Boolean);
      close();
      await handOff(() => deps.openDocument(scoutDocFilename(subject, chosenSide), bytes, { dirty: true }));
      if (notes.length > 0) showToast(`Scout: ${notes.join('. ')}.`);
    } catch (err) {
      if (!stale()) fail(err);
    } finally {
      if (!stale()) {
        running = false;
        refreshButtons();
      }
    }
  };

  const stop = (): void => {
    generation++;
    running = false;
    setStatus(status, 'Stopped. Nothing was opened.', false);
    refreshButtons();
  };

  cancel.addEventListener('click', () => (running ? stop() : close()));
  primary.addEventListener('click', () => void run());
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  const removeKeys = installModalKeys(dialog, token, (e) => {
    if (e.target === periodName && (e.key === 'Enter' || e.key === 'Escape')) {
      endRename(e.key === 'Enter');
      if (e.key === 'Escape') periodSelect.focus();
      return true;
    }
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
  armDialogFocus(dialog, 'dialog', 'Scout');
  signInHost.hidden = true;
  if (isCaselistSignedIn()) showMain();
  else showSignIn();
}
