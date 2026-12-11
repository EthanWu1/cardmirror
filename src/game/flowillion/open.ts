/**
 * Opens Flowillion, loading the game (and its question bank) only on
 * first use, so the editor's startup bundle does not carry it.
 */

import { showToast } from '../../editor/toast.js';

export function openFlowillionLazy(): void {
  void import('./flowillion-ui.js').then(
    (m) => m.openFlowillion(),
    () => showToast('Debatillion could not load. Try again.'),
  );
}
