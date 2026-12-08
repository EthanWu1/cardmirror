/**
 * Web Worker for the home screen's file previews (see home-outline.ts and
 * home-thumbnail.ts).
 *
 * Protocol: { id, job: 'outline', bytes, format } -> { id, outline }
 *           { id, job: 'preview', bytes, format } -> { id, preview }
 * (null: none). A request with no job is an outline request.
 */

import { extractOutline } from './home-outline.js';
import { extractPreview } from './home-thumbnail.js';

self.onmessage = (e: MessageEvent): void => {
  const req = e.data as { id: number; job?: string; bytes: Uint8Array; format: string } | null;
  if (!req || typeof req.id !== 'number') return;
  const post = (m: unknown): void => (self as unknown as { postMessage(m: unknown): void }).postMessage(m);
  const bytes = req.bytes instanceof Uint8Array ? req.bytes : null;
  if (req.job === 'preview') {
    post({ id: req.id, preview: bytes ? extractPreview(bytes, req.format) : null });
  } else {
    post({ id: req.id, outline: bytes ? extractOutline(bytes, req.format) : null });
  }
};
