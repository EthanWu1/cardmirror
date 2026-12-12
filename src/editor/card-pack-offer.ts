/**
 * First-run offer (desktop builds with a shared card library link):
 * "Download the card library?"
 *
 * The owner bakes a Google Drive link to a library pack into the build
 * (apps/desktop/card-pack.json, see card-pack-build.ts). When this copy
 * has one and the library has no pack yet, the user is asked once, after
 * the window has loaded and nothing else is on screen:
 *   [Download] fetches and sets up the pack in the background (progress in
 *              the card library's Sources tab, a toast when it is ready);
 *   [Not now]  leaves the "Shared card library" row in the Sources tab.
 * The answer is remembered either way (`cardPackOfferAnswered`); it is
 * recorded before the dialog opens, so a second window starting at the
 * same moment stays quiet. A build with no link never asks and never
 * starts the library service to find out.
 */

import { settings } from './settings.js';
import { isAnyOverlayOpen } from './overlay-stack.js';
import { getElectronHost } from './host/index.js';
import { builtInCardPack, cardLibraryAvailable, getCardLibraryClient, type CardLibraryClient } from './card-library-client.js';
import type { CardLibraryBuiltInPack, CardLibraryStatus } from './card-library-protocol.js';

export type CardPackOfferDecision =
  /** Show the dialog. */
  | 'ask'
  /** Nothing to do now; leave the flag alone. */
  | 'skip'
  /** Moot (a pack is already in the library): record as answered. */
  | 'mark-answered';

/** Pure policy: should this profile be asked now? */
export function cardPackOfferDecision(input: { answered: boolean; status: CardLibraryStatus | null }): CardPackOfferDecision {
  if (input.answered) return 'skip';
  const st = input.status;
  // No library, not loaded yet, or no link built in: no prompt.
  if (!st || !st.ready || !st.builtInPack) return 'skip';
  if (st.sources.some((s) => s.kind === 'pack')) return 'mark-answered';
  return 'ask';
}

function sizeText(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;
}

/** The dialog's text. */
export function cardPackOfferText(p: CardLibraryBuiltInPack): { title: string; message: string } {
  const bits = [p.sizeBytes > 0 ? `About ${sizeText(p.sizeBytes)}` : '', p.cards > 0 ? `${p.cards.toLocaleString('en-US')} cards` : ''].filter(Boolean);
  return {
    title: 'Download the card library?',
    message: `${bits.length ? `${bits.join(' · ')}. ` : ''}A ready-made library of cards to search, from Google Drive. CardMirror checks it and sets it up in the background.`,
  };
}

export interface CardPackOfferDeps {
  /** Cheap check (main only): is a pack link built in at all? */
  hasLink: () => Promise<boolean>;
  getClient: () => Promise<CardLibraryClient | null>;
  /** The dialog: true = Download, false = Not now. */
  prompt: (text: { title: string; message: string }) => Promise<boolean>;
  toast: (message: string) => void;
}

async function defaultPrompt(text: { title: string; message: string }): Promise<boolean> {
  const { showConfirm } = await import('./confirm-dialog.js');
  return showConfirm({ title: text.title, message: text.message, confirmLabel: 'Download', cancelLabel: 'Not now' });
}

async function defaultToast(message: string): Promise<void> {
  const { showToast } = await import('./toast.js');
  showToast(message);
}

const defaultDeps: CardPackOfferDeps = {
  hasLink: async () => (await builtInCardPack()) !== null,
  getClient: getCardLibraryClient,
  prompt: defaultPrompt,
  toast: (m) => void defaultToast(m),
};

/** After Download: a toast when the pack is ready (or fails). */
export function watchCardPack(client: CardLibraryClient, toast: (m: string) => void): () => void {
  let seen = false;
  const off = client.onStatus((st) => {
    const pack = [...st.sources].reverse().find((s) => s.kind === 'pack' && s.builtIn);
    if (!pack) {
      if (seen) off();
      return;
    }
    seen = true;
    if (pack.status === 'done') {
      off();
      toast(`Card library ready: ${st.unique.toLocaleString('en-US')} cards`);
    } else if (pack.status === 'error') {
      off();
      toast(pack.error ?? 'The card library could not be downloaded. Try again in the card library’s Sources tab.');
    }
  });
  return off;
}

/** Start the download (from the prompt). */
export async function startCardPackDownload(client: CardLibraryClient, toast: (m: string) => void): Promise<boolean> {
  const r = await client.downloadPack();
  if (!r.started) {
    toast(r.note ?? 'The card library could not be downloaded.');
    return false;
  }
  toast('Downloading the card library. CardMirror sets it up in the background.');
  watchCardPack(client, toast);
  return true;
}

let asking = false;

/** Decide, ask if needed, and act on the answer. Returns what happened,
 *  for tests. */
export async function runCardPackOffer(deps: CardPackOfferDeps = defaultDeps): Promise<'downloading' | 'not-now' | 'not-asked'> {
  if (asking || settings.get('cardPackOfferAnswered')) return 'not-asked';
  if (!(await deps.hasLink().catch(() => false))) return 'not-asked';
  const client = await deps.getClient();
  if (!client) return 'not-asked';
  let status: CardLibraryStatus | null = null;
  try {
    status = await client.status();
  } catch {
    return 'not-asked';
  }
  const decision = cardPackOfferDecision({ answered: settings.get('cardPackOfferAnswered'), status });
  if (decision === 'skip') return 'not-asked';
  if (decision === 'mark-answered') {
    settings.set('cardPackOfferAnswered', true);
    return 'not-asked';
  }
  asking = true;
  settings.set('cardPackOfferAnswered', true);
  try {
    const yes = await deps.prompt(cardPackOfferText(status!.builtInPack!));
    if (!yes) return 'not-now';
    await startCardPackDownload(client, deps.toast).catch((err: unknown) => deps.toast(err instanceof Error ? err.message : String(err)));
    return 'downloading';
  } finally {
    asking = false;
  }
}

function appReady(): boolean {
  return (
    document.documentElement.classList.contains('pmd-home-active') ||
    (document.querySelector('.ProseMirror') !== null && document.getElementById('formatting-panel') !== null)
  );
}

/** Entry point, called once at startup. `afterTour` is the UI tour's end
 *  hook when a tour is about to run for this profile; null when not. */
export function scheduleCardPackOffer(afterTour: ((cb: () => void) => unknown) | null, deps: CardPackOfferDeps = defaultDeps): void {
  if (deps === defaultDeps && (getElectronHost() === null || !cardLibraryAvailable())) return;
  if (settings.get('cardPackOfferAnswered')) return;
  const pollCalm = (): void => {
    let tries = 0;
    let busy = false;
    const timer = window.setInterval(() => {
      tries++;
      if (settings.get('cardPackOfferAnswered') || tries > 240) {
        window.clearInterval(timer);
        return;
      }
      if (busy || !appReady() || !document.hasFocus() || isAnyOverlayOpen()) return;
      busy = true;
      void deps
        .getClient()
        .then((c) => (c ? c.status() : null))
        .then((st) => {
          const d = cardPackOfferDecision({ answered: settings.get('cardPackOfferAnswered'), status: st });
          // Not loaded yet, or a dialog opened meanwhile: the next tick.
          if (d === 'skip' && st && !st.ready) return;
          if (d === 'ask' && isAnyOverlayOpen()) return;
          window.clearInterval(timer);
          if (d !== 'skip') void runCardPackOffer(deps);
        })
        .catch(() => window.clearInterval(timer))
        .finally(() => {
          busy = false;
        });
    }, 500);
  };
  const poll = (): void => {
    // No link in this build: no prompt, and the service is not started.
    void deps
      .hasLink()
      .then((has) => {
        if (has) pollCalm();
      })
      .catch(() => {});
  };
  // Other first-run prompts (the tour, the window-keys offer) go first;
  // polling also waits for no overlay to be open.
  if (afterTour) afterTour(() => window.setTimeout(poll, 1500));
  else window.setTimeout(poll, 1500);
}
