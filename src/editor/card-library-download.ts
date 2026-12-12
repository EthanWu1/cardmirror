/**
 * Starting an openCaselist bulk download for the card library, from the
 * renderer, with the user's own openCaselist session (caselist-session.ts).
 * The renderer asks openCaselist which bulk files exist (GET
 * /caselists/{c}/downloads, Bearer token, one request at a time through the
 * shared client) and hands the newest "-all-" zip's link to the card library
 * service, which fetches it. When that link is openCaselist's own signed-in
 * route, the token goes along for that one download (kept in the service's
 * memory, sent only to api.opencaselist.com); a public link gets no token.
 * A 429 waits and asks again, a few times, never in parallel.
 */

import { CaselistError } from './caselist/caselist-api.js';
import { caselistClient, caselistToken } from './caselist/caselist-session.js';
import { latestAllZip, needsCaselistToken, type CardLibraryDownloadRequest } from './card-library-protocol.js';

export interface ResolveOptions {
  /** List call (default: the signed-in shared client). */
  list?: (caselist: string) => Promise<unknown>;
  /** The session token (default: this window's openCaselist session). */
  token?: () => string | null;
  sleep?: (ms: number) => Promise<void>;
  /** Called while waiting out openCaselist's rate limit. */
  onWait?: (ms: number) => void;
  cancelled?: () => boolean;
  /** Tries on 429, at most. */
  maxTries?: number;
}

export type ResolveResult =
  | { ok: true; request: CardLibraryDownloadRequest }
  | { ok: false; kind: 'auth' | 'none' | 'rate-limit' | 'offline' | 'other' | 'cancelled'; message: string };

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The newest bulk "all" zip of `caselist`, ready for the service. */
export async function resolveBulkDownload(caselist: string, o: ResolveOptions = {}): Promise<ResolveResult> {
  const list = o.list ?? ((c: string) => caselistClient().bulkDownloads(c));
  const sleep = o.sleep ?? realSleep;
  const maxTries = Math.max(1, o.maxTries ?? 3);
  for (let attempt = 0; ; attempt++) {
    if (o.cancelled?.()) return { ok: false, kind: 'cancelled', message: '' };
    try {
      const zip = latestAllZip(await list(caselist), caselist);
      if (!zip) return { ok: false, kind: 'none', message: `openCaselist has no bulk file for ${caselist} yet.` };
      const request: CardLibraryDownloadRequest = { caselist, name: zip.name, url: zip.url };
      if (needsCaselistToken(zip.url)) {
        const token = (o.token ?? caselistToken)();
        if (!token) return { ok: false, kind: 'auth', message: 'Sign in to openCaselist first.' };
        request.token = token;
      }
      return { ok: true, request };
    } catch (err) {
      const e = err instanceof CaselistError ? err : new CaselistError('offline');
      if (e.kind === 'rate-limit' && attempt + 1 < maxTries) {
        const wait = 30_000 * 2 ** attempt;
        o.onWait?.(wait);
        await sleep(wait);
        if (o.cancelled?.()) return { ok: false, kind: 'cancelled', message: '' };
        continue;
      }
      const kind = e.kind === 'auth' || e.kind === 'rate-limit' || e.kind === 'offline' ? e.kind : 'other';
      return { ok: false, kind, message: e.message };
    }
  }
}
