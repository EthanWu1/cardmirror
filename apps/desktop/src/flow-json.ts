/**
 * Plain `.json` Flow files (Flowline exports, or a CardMirror Flow saved
 * with a .json name). Main serves a .json by path only when the user put
 * that exact file in play (read-scope.ts isFileGranted) AND its content is
 * a Flow — never just because it sits in a library folder.
 */

/** Larger than any real Flow; refuses to parse anything bigger. */
export const MAX_FLOW_JSON_BYTES = 32 * 1024 * 1024;

export function isJsonPath(filePath: string): boolean {
  return /\.json$/i.test(String(filePath ?? ''));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface FlowJsonReadDeps {
  /** Exact-file grant (read-scope.ts isFileGranted), never a folder. */
  isFileGranted(p: string): Promise<boolean>;
  size(p: string): Promise<number>;
  read(p: string): Promise<Uint8Array>;
}

/** The bytes of a `.json` Flow the path reader may serve, or null: the
 *  exact file must be granted, small enough, and a Flow by content. */
export async function readGrantedFlowJson(filePath: string, deps: FlowJsonReadDeps): Promise<Uint8Array | null> {
  if (!isJsonPath(filePath)) return null;
  try {
    if (!(await deps.isFileGranted(filePath))) return null;
    if ((await deps.size(filePath)) > MAX_FLOW_JSON_BYTES) return null;
    const bytes = await deps.read(filePath);
    return looksLikeFlowJson(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/** True when `bytes` parse as a CardMirror Flow wrapper or a Flowline
 *  round (an object with a `flows` array, possibly under `round`). */
export function looksLikeFlowJson(bytes: Uint8Array): boolean {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_FLOW_JSON_BYTES) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, ''));
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (parsed.kind === 'cardmirror-flow') return isRecord(parsed.round);
  if (typeof parsed.kind === 'string') return false;
  const round = isRecord(parsed.round) ? parsed.round : parsed;
  return Array.isArray(round.flows);
}
