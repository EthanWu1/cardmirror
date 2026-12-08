/**
 * Web Worker for the home screen's outline preview (see home-outline.ts).
 *
 * Protocol: { id, bytes, format } -> { id, outline }   (outline null: none)
 */

import { extractOutline } from './home-outline.js';

self.onmessage = (e: MessageEvent): void => {
  const req = e.data as { id: number; bytes: Uint8Array; format: string } | null;
  if (!req || typeof req.id !== 'number') return;
  const outline = req.bytes instanceof Uint8Array ? extractOutline(req.bytes, req.format) : null;
  (self as unknown as { postMessage(m: unknown): void }).postMessage({ id: req.id, outline });
};
