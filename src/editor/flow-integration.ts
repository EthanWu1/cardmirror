/**
 * App glue for the Flow integrations: reads Settings, the speech-doc
 * registry and the timer, and runs the Flow commands that need a document
 * (fill from the speech doc, import positions, new sheet from a heading),
 * plus .docx export and print. The Flow modules themselves stay free of
 * app state; this file connects them.
 */
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { settings } from './settings.js';
import { getSpeechDocResolver } from './speech-doc-registry.js';
import {
  getPrepRemainingMs,
  getTimerState,
  getVisibleRemainingMs,
  isStopwatch,
  loadSpeechPreset,
  pauseTimer,
  resetTimer,
  selectMode,
  startTimer,
  subscribeTimer,
} from './timer-state.js';
import type { FlowClockDeps, FlowSpeechRef } from './flow/flow-toolbar.js';
import { showToast } from './toast.js';
import { getHost } from './host/index.js';
import { toDocx } from '../export/index.js';
import { configureFlowAssist, parseShorthand } from './flow/flow-assist.js';
import { configureArgHints, setArgHintsPersist, setArgMeaningSource } from './flow/flow-arg-hints.js';
import { existingEvidenceIndexClient } from './evidence-search-client.js';
import { constructiveSeeds, headingAt, outlineOf, positionSheets } from './flow/flow-outline.js';
import { setFlowSpeechListener, type FlowWorkspace } from './flow/flow-workspace.js';
import { installIncomingFlowEntriesHandler } from './flow/flow-send.js';
import { mayLoadSpeech, speechLengthsMs, speechMinutesFor } from './flow/flow-timer.js';
import { flowRoundToDoc, printFlowRound } from './flow/flow-export.js';
import type { FlowFormat } from './flow/flow-types.js';

let lastDocView: EditorView | null = null;
let activeViewGetter: () => EditorView | null = () => null;
let lastLoadedMs: number | null = null;
let installed = false;

/** Headings per document node, so completion does not re-walk an
 *  unchanged speech doc on every keystroke. */
const phraseCache = new WeakMap<PMNode, string[]>();

function liveViews(): EditorView[] {
  try {
    return getSpeechDocResolver()
      .allViews()
      .map((v) => v.view);
  } catch {
    return [];
  }
}

function isLive(view: EditorView | null): view is EditorView {
  return Boolean(view && !view.isDestroyed && view.dom.isConnected);
}

/** The document a Flow command reads: the speech doc first (`speech`), or
 *  the document being worked in first (`active`). */
export function flowSourceView(prefer: 'speech' | 'active'): EditorView | null {
  let speech: EditorView | null = null;
  try {
    speech = getSpeechDocResolver().getSpeechView();
  } catch {
    speech = null;
  }
  const active = activeViewGetter();
  const last = lastDocView && liveViews().includes(lastDocView) ? lastDocView : null;
  const order = prefer === 'speech' ? [speech, active, last] : [active, last, speech];
  return order.find(isLive) ?? null;
}

function headingPhrases(): string[] {
  const view = flowSourceView('speech');
  if (!view) return [];
  const doc = view.state.doc;
  let phrases = phraseCache.get(doc);
  if (!phrases) {
    phrases = outlineOf(doc)
      .map((item) => item.text)
      .filter((text) => text.length >= 4);
    phraseCache.set(doc, phrases);
  }
  return phrases;
}

let shorthandSource: string | null = null;
function applyAssistSettings(): void {
  const text = settings.get('flowShorthand');
  const next: Parameters<typeof configureFlowAssist>[0] = {
    shorthandEnabled: settings.get('flowShorthandEnabled'),
    autocomplete: settings.get('flowAutocomplete'),
    headingPhrases,
  };
  if (text !== shorthandSource) {
    shorthandSource = text;
    next.shorthand = parseShorthand(text);
  }
  configureFlowAssist(next);
  configureArgHints({ enabled: settings.get('flowArgHints'), fullText: !settings.get('flowArgHintsShortForm') });
}

/** Load the speech's length when the user moves to its column (setting). */
export function followFlowSpeech(focus: { format: FlowFormat; label: string }): boolean {
  if (!settings.get('flowTimerFollowsColumn')) return false;
  const profile = settings.get('timerProfile');
  const minutes = speechMinutesFor(focus.format, focus.label, profile);
  if (!minutes) return false;
  const state = getTimerState();
  const snapshot = {
    mode: state.mode,
    running: state.running,
    stopwatch: state.stopwatch,
    speechRemainingMs: state.mode === 'speech' ? getVisibleRemainingMs(state) : state.speechBaseRemainingMs,
  };
  const presets = settings.get('timerSpeechPresets').map((m) => m * 60_000);
  const full = [...presets, ...speechLengthsMs(focus.format, profile)];
  if (!mayLoadSpeech(snapshot, minutes, full, lastLoadedMs)) return false;
  loadSpeechPreset(minutes);
  lastLoadedMs = minutes * 60_000;
  return true;
}

/** The shared speech / prep timer as the Flow bar's round clock uses it. */
export function flowClock(): FlowClockDeps {
  const fullLengths = (format: FlowFormat, profile: string): number[] => [
    ...settings.get('timerSpeechPresets').map((m) => m * 60_000),
    ...speechLengthsMs(format, profile),
  ];
  /** Minutes Start would load first: an idle speech clock (zero, or a full
   *  speech) takes this speech's length; one paused part-way just resumes. */
  const startLoads = (speech: FlowSpeechRef | null): number | null => {
    if (!speech) return null;
    const s = getTimerState();
    if (s.running && s.mode === 'speech') return null;
    const profile = settings.get('timerProfile');
    const minutes = speechMinutesFor(speech.format, speech.label, profile);
    if (!minutes) return null;
    const snapshot = { mode: 'speech', running: false, stopwatch: s.stopwatch, speechRemainingMs: s.speechBaseRemainingMs };
    return mayLoadSpeech(snapshot, minutes, fullLengths(speech.format, profile), lastLoadedMs) ? minutes : null;
  };
  return {
    read() {
      const s = getTimerState();
      const now = Date.now();
      const up = isStopwatch(s);
      const speechMs =
        s.mode === 'speech' ? getVisibleRemainingMs(s, now) : up ? s.speechStopwatchBaseMs : s.speechBaseRemainingMs;
      return {
        mode: s.mode,
        running: s.running,
        speechMs,
        speechCountingUp: s.stopwatch,
        affPrepMs: getPrepRemainingMs(s, 'aff', now),
        negPrepMs: getPrepRemainingMs(s, 'neg', now),
        expiredMode: s.expiredMode,
      };
    },
    subscribe(listener) {
      return subscribeTimer(() => listener());
    },
    toggleSpeech(speech) {
      const s = getTimerState();
      if (s.running && s.mode === 'speech') {
        pauseTimer();
        return;
      }
      const minutes = startLoads(speech);
      if (s.mode !== 'speech') selectMode('speech');
      if (minutes) {
        loadSpeechPreset(minutes);
        lastLoadedMs = minutes * 60_000;
      }
      startTimer();
    },
    startLoads,
    togglePrep(side) {
      const mode = side === 'aff' ? 'affPrep' : 'negPrep';
      const s = getTimerState();
      if (s.running && s.mode === mode) {
        pauseTimer();
        return;
      }
      selectMode(mode);
      startTimer();
    },
    loadSpeech(speech) {
      const minutes = speechMinutesFor(speech.format, speech.label, settings.get('timerProfile'));
      if (!minutes) return;
      const s = getTimerState();
      if (s.running && s.mode === 'speech') return;
      loadSpeechPreset(minutes);
      lastLoadedMs = minutes * 60_000;
    },
    minutesFor(speech) {
      return speechMinutesFor(speech.format, speech.label, settings.get('timerProfile'));
    },
    reset() {
      resetTimer(settings.get('timerPrepMinutes') * 60_000);
      lastLoadedMs = null;
    },
  };
}

/** Once at boot. `getActiveView` is the editor's focused document. */
export function installFlowIntegration(getActiveView: () => EditorView | null): void {
  activeViewGetter = getActiveView;
  if (installed) return;
  installed = true;
  installIncomingFlowEntriesHandler();
  applyAssistSettings();
  settings.subscribe(() => applyAssistSettings());
  setArgHintsPersist((next) => {
    settings.set('flowArgHints', next.enabled);
    settings.set('flowArgHintsShortForm', !next.fullText);
  });
  // Recognise arguments by meaning too, when Meaning search is on and the
  // service already runs (never started just for this).
  setArgMeaningSource(async () => {
    if (!settings.get('meaningSearch')) return null;
    const client = await (existingEvidenceIndexClient() ?? Promise.resolve(null)).catch(() => null);
    const embed = client?.embed;
    return embed ? { embed: (params) => embed(params) } : null;
  }, () => Boolean(settings.get('meaningSearch')));
  setFlowSpeechListener((focus) => {
    followFlowSpeech(focus);
  });
  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target as Node | null;
      if (!target) return;
      for (const view of liveViews()) {
        if (view.dom.contains(target)) {
          lastDocView = view;
          return;
        }
      }
    },
    true,
  );
}

function needFlow(flow: FlowWorkspace | null): flow is FlowWorkspace {
  if (flow) return true;
  showToast('Open a Flow first (Create Flow or Open Flow).');
  return false;
}

/** Fill the selected speech of the Flow from the speech doc's headings. */
export function runFillFlowFromSpeechDoc(flow: FlowWorkspace | null): void {
  if (!needFlow(flow)) return;
  const view = flowSourceView('speech');
  if (!view) {
    showToast('Mark a speech document (or click into a document) first.');
    return;
  }
  const seeds = constructiveSeeds(outlineOf(view.state.doc));
  if (seeds.length === 0) {
    showToast('That document has no headings to fill the Flow with.');
    return;
  }
  const added = flow.fillActiveColumn(seeds);
  showToast(
    added > 0
      ? `Added ${added} ${added === 1 ? 'entry' : 'entries'} from the speech document.`
      : 'Everything in the speech document is already on this sheet.',
  );
}

/** Each position in the document becomes a sheet. */
export function runImportPositionsToFlow(flow: FlowWorkspace | null, docTitle: string | null): void {
  if (!needFlow(flow)) return;
  const view = flowSourceView('active');
  if (!view) {
    showToast('Click into the document with your positions first.');
    return;
  }
  const title = (docTitle ?? '').replace(/\.(cmir|docx)$/i, '') || 'Positions';
  const sheets = positionSheets(outlineOf(view.state.doc), title);
  if (sheets.length === 0) {
    showToast('That document has no headings to import.');
    return;
  }
  const result = flow.importPositions(sheets, flow.activeSide());
  showToast(
    `Imported ${result.sheets} ${result.sheets === 1 ? 'sheet' : 'sheets'}, ${result.added} ${result.added === 1 ? 'entry' : 'entries'}.`,
  );
}

/** A new sheet named after the heading at the document's cursor. */
export function runNewFlowSheetFromHeading(flow: FlowWorkspace | null): void {
  if (!needFlow(flow)) return;
  const view = flowSourceView('active');
  if (!view) {
    showToast('Put the cursor under a heading in a document first.');
    return;
  }
  const heading = headingAt(outlineOf(view.state.doc), view.state.selection.from);
  if (!heading) {
    showToast('Put the cursor under a heading first.');
    return;
  }
  flow.addNamedFlow(heading.text, heading.side ?? flow.activeSide());
  showToast(`New sheet: ${heading.text.slice(0, 60)}`);
}

/** Word (.docx): one table per sheet, landscape. */
export async function runExportFlowDocx(
  flow: FlowWorkspace | null,
  filename: string | null,
  handle: unknown,
): Promise<boolean> {
  if (!needFlow(flow)) return false;
  try {
    const round = flow.getRound();
    const bytes = await toDocx(flowRoundToDoc(round), {
      landscape: true,
      defaultFont: settings.get('bodyFont'),
    });
    const base = (filename ?? round.title ?? 'flow').replace(/(\.flowline)?\.(cmflow|json)$/i, '') || 'flow';
    const result = await getHost().saveAs(`${base}.docx`, bytes, {
      filters: [{ name: 'Microsoft Word (.docx)', extensions: ['docx'] }],
      ...(typeof handle === 'string' && handle ? { nearPath: handle } : {}),
    });
    if (!result) return false;
    showToast('Flow exported to Word.');
    return true;
  } catch (err) {
    console.error('Flow .docx export failed:', err);
    showToast(`Couldn't export the Flow: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function runPrintFlow(flow: FlowWorkspace | null): void {
  if (!needFlow(flow)) return;
  printFlowRound(flow.getRound());
}
