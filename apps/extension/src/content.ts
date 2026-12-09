/* Injected on demand (activeTab + scripting) when the user cuts: defines
   the collector the background then calls. No persistent content script. */
import { collect } from './collect.js';

(globalThis as unknown as { __cardmirrorCollect?: () => unknown }).__cardmirrorCollect = () =>
  collect(document, window.getSelection(), location.href);
