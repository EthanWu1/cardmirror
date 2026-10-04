/**
 * Shared jsdom setup: geometry stubs ProseMirror needs.
 *
 * jsdom implements no layout, and notably ships NO `Range.getClientRects`
 * / `getBoundingClientRect`. ProseMirror reads those whenever it
 * reconciles a selection change (`DOMObserver.flush` →
 * `scrollToSelection` → `coordsAtPos` → `singleRect`), so any test that
 * moves DOM focus while an EditorView exists — e.g. a modal focusing
 * itself — throws `target.getClientRects is not a function` inside a
 * jsdom event listener. Those surface as vitest "unhandled errors"
 * (non-zero exit) even when every assertion passes.
 *
 * Empty rect lists are the honest answer in a layout-free environment:
 * PM treats "no rects" as "nothing to scroll to" and moves on, which is
 * exactly the intended no-op under jsdom.
 */

import { transferableAbortController } from 'node:util';

interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  x: number;
  y: number;
}

const ZERO_RECT: RectLike = {
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
  width: 0,
  height: 0,
  x: 0,
  y: 0,
};

if (typeof Range !== 'undefined') {
  const proto = Range.prototype as unknown as Record<string, unknown>;
  if (typeof proto['getClientRects'] !== 'function') {
    proto['getClientRects'] = function getClientRects(): RectLike[] {
      return [];
    };
  }
  if (typeof proto['getBoundingClientRect'] !== 'function') {
    proto['getBoundingClientRect'] = function getBoundingClientRect(): RectLike {
      return { ...ZERO_RECT };
    };
  }
}

// Same layout-free gap: jsdom has no `Element.scrollIntoView`. UI code
// calls it after list re-renders (e.g. the palette keeping the active
// row visible); a no-op is the honest jsdom behavior.
if (typeof Element !== 'undefined') {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  if (typeof proto['scrollIntoView'] !== 'function') {
    proto['scrollIntoView'] = function scrollIntoView(): void {};
  }
}

// jsdom replaces the global AbortController/AbortSignal with its own, but
// `fetch` stays Node's (undici). Node 22's undici duck-types a request's
// signal; Node 24's insists on its OWN AbortSignal class and rejects the
// jsdom one ("Expected signal to be an instance of AbortSignal"), which
// fails every relay request in the collab suites under jsdom for a reason
// that has nothing to do with the code under test. Browsers and Electron
// never see a foreign signal, so bridge it here: hand fetch a native signal
// that aborts whenever the jsdom one does.
if (typeof window !== 'undefined' && typeof globalThis.fetch === 'function') {
  const NativeAbortSignal = transferableAbortController().signal.constructor as typeof AbortSignal;
  const nodeFetch = globalThis.fetch;
  const bridgeSignal = (signal: AbortSignal): AbortSignal => {
    const native = transferableAbortController();
    if (signal.aborted) native.abort(signal.reason);
    else signal.addEventListener('abort', () => native.abort(signal.reason), { once: true });
    return native.signal;
  };
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const signal = init?.signal;
    if (signal && !(signal instanceof NativeAbortSignal)) {
      return nodeFetch(input, { ...init, signal: bridgeSignal(signal) });
    }
    return nodeFetch(input, init);
  }) as typeof fetch;
}
