/**
 * The Verba card library, renderer side: the desktop's `verba*` bridge
 * (apps/desktop/src/verba-library-ipc.ts; the search itself is
 * verba-library-core.ts, read-only, in a utility process).
 */

import { settings } from '../settings.js';

/** One card as the library answers it (verba-library-core.ts VerbaCard). */
export interface VerbaCard {
  id: string;
  tag: string;
  cite: string;
  shortCite: string;
  school: string;
  division: string;
  preview: string;
  bodyMarkdown: string;
  fullCite: boolean;
  otherSchools: number;
  variants: number;
}

export type VerbaCheck = { ok: true; path: string } | { ok: false; reason: string; message: string; path: string };
export type VerbaSearchReply = { ok: true; path: string; cards: VerbaCard[]; ms: number } | { ok: false; reason: string; message: string; path: string };

export interface VerbaApi {
  verbaCheck(path: string | null): Promise<VerbaCheck>;
  verbaSearch(path: string | null, query: string, strict: boolean, prefix: boolean): Promise<VerbaSearchReply>;
}

/** The desktop bridge, or null (web edition, older shell). */
export function verbaApi(): VerbaApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { electronAPI?: Partial<VerbaApi> }).electronAPI;
  return api && typeof api.verbaSearch === 'function' && typeof api.verbaCheck === 'function' ? (api as VerbaApi) : null;
}

/** The path setting as the bridge takes it: null = Verba's usual place. */
export function verbaPathSetting(): string | null {
  return settings.get('verbaLibraryPath');
}

/** The library is turned off (the path was emptied on purpose). */
export function verbaOff(): boolean {
  return settings.get('verbaLibraryPath') === '';
}
