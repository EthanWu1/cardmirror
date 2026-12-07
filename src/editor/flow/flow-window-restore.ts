/**
 * Reload survival for a Flow window.
 *
 * A Flow window (spawned from the three-pane workspace, URL `?flowWindow=1`)
 * gets its Flow from a one-shot spawn payload. A reload (Ctrl+R, a renderer
 * crash recovery) finds no payload, so without help the window came back as
 * an empty single-pane window. The window keeps a small record in its own
 * sessionStorage (per window, survives reloads, gone when the window closes):
 *
 * - the Flow's file name, path and save format, written on every mount and
 *   save, so even a crash reload reopens the saved file;
 * - on page hide, the Flow's current bytes when there is anything a reread
 *   from disk would lose (unsaved edits, or no file yet).
 *
 * On a payload-less boot the window remounts from the bytes when present,
 * else rereads the path.
 */

export const FLOW_WINDOW_RESTORE_KEY = 'cardmirror.flowWindowRestore';

export interface FlowWindowRestore {
  filename: string;
  /** Desktop path of the saved `.cmflow`, or null for a never-saved Flow. */
  handle: string | null;
  format: 'cmflow' | 'flowline-json' | null;
  /** The Flow had edits not on disk when the record was written. */
  dirty: boolean;
  /** Serialized Flow (base64) — present when a reread would lose edits. */
  bytesB64?: string;
}

export type FlowWindowRestorePlan =
  | { kind: 'bytes'; filename: string; handle: string | null; format: FlowWindowRestore['format']; bytes: Uint8Array; dirty: boolean }
  | { kind: 'path'; filename: string; path: string };

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function writeFlowWindowRestore(storage: StorageLike | null | undefined, record: FlowWindowRestore): void {
  if (!storage) return;
  try {
    storage.setItem(FLOW_WINDOW_RESTORE_KEY, JSON.stringify(record));
  } catch {
    // Over quota (a very large unsaved Flow): keep at least the file record.
    try {
      const { bytesB64: _drop, ...rest } = record;
      storage.setItem(FLOW_WINDOW_RESTORE_KEY, JSON.stringify(rest));
    } catch {
      // Storage blocked: a reload falls back to an empty window.
    }
  }
}

export function readFlowWindowRestore(storage: StorageLike | null | undefined): FlowWindowRestore | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(FLOW_WINDOW_RESTORE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<FlowWindowRestore> | null;
    if (!v || typeof v.filename !== 'string' || !v.filename) return null;
    const handle = typeof v.handle === 'string' && v.handle ? v.handle : null;
    const format = v.format === 'cmflow' || v.format === 'flowline-json' ? v.format : null;
    const out: FlowWindowRestore = { filename: v.filename, handle, format, dirty: v.dirty === true };
    if (typeof v.bytesB64 === 'string' && v.bytesB64) out.bytesB64 = v.bytesB64;
    return out;
  } catch {
    return null;
  }
}

export function clearFlowWindowRestore(storage: StorageLike | null | undefined): void {
  try {
    storage?.removeItem(FLOW_WINDOW_RESTORE_KEY);
  } catch {
    // ignore
  }
}

/** How to bring the Flow back: its saved bytes, else its file. */
export function flowWindowRestorePlan(record: FlowWindowRestore | null): FlowWindowRestorePlan | null {
  if (!record) return null;
  if (record.bytesB64) {
    const bytes = base64ToBytes(record.bytesB64);
    if (bytes) {
      return {
        kind: 'bytes',
        filename: record.filename,
        handle: record.handle,
        format: record.format,
        bytes,
        dirty: record.dirty,
      };
    }
  }
  if (record.handle && record.format === 'cmflow') {
    return { kind: 'path', filename: record.filename, path: record.handle };
  }
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
