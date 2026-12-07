/**
 * Meaning search (desktop): keeps the evidence index service's semantic
 * engine in step with the `meaningSearch` setting. Off by default; turning
 * it on makes the service download the pinned model (~23 MB, verified)
 * and build the meaning index in the background. Never in Lite (no
 * downloads there) or the web edition (no service).
 *
 * The setting is re-sent to every newly connected service client, so a
 * restarted service picks it up again.
 */

import { settings } from './settings.js';
import { isLiteBuild } from './lite.js';
import { getElectronHost } from './host/index.js';
import {
  existingEvidenceIndexClient,
  getEvidenceIndexClient,
  onEvidenceClientConnected,
} from './evidence-search-client.js';
import type { SemanticStatus } from './evidence-index-protocol.js';

let started = false;

/** Whether this edition can offer Meaning search at all. */
export function meaningSearchOffered(): boolean {
  return !isLiteBuild() && !!getElectronHost();
}

export function startMeaningSearch(): void {
  if (started || !meaningSearchOffered()) return;
  started = true;
  onEvidenceClientConnected((client) => {
    void client.semantic({ enabled: settings.get('meaningSearch') });
  });
  let last = settings.get('meaningSearch');
  // Enabled at boot: connect now (the background indexing needs the
  // service running). The connect hook above sends the setting.
  if (last) void getEvidenceIndexClient();
  settings.subscribe(() => {
    const now = settings.get('meaningSearch');
    if (now === last) return;
    last = now;
    void applyMeaningSearch(now);
  });
}

/** Send the setting now; connects the service only when turning it on. */
export async function applyMeaningSearch(enabled: boolean): Promise<SemanticStatus | null> {
  const pending = enabled ? getEvidenceIndexClient() : existingEvidenceIndexClient();
  const client = await pending?.catch(() => null);
  return client ? client.semantic({ enabled }) : null;
}

/** One line for a semantic status (settings row, palette hint). */
export function meaningStatusText(st: SemanticStatus | undefined | null): string {
  if (!st) return 'Not available in this version of the search service.';
  switch (st.state) {
    case 'unavailable':
      return 'Not available in this edition.';
    case 'off':
      return st.enabled ? 'Starting…' : 'Off.';
    case 'downloading':
      return `Downloading the meaning model… ${st.downloadPct}%`;
    case 'loading':
      return 'Loading the meaning model…';
    case 'indexing':
      return `Meaning index ${st.indexPct}% (${st.embedded.toLocaleString()} of ${st.cards.toLocaleString()} cards)`;
    case 'ready':
      return `Ready — ${st.cards.toLocaleString()} cards indexed by meaning.`;
    case 'error':
      return `Stopped: ${st.error ?? 'unknown error'}. Searches use keywords only.`;
    default:
      return '';
  }
}
