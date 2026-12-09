/**
 * "Open through library": the user's library sign-in link (an EZproxy-style
 * prefix such as https://login.proxy.library.example/login?url=) put in
 * front of the page address, so the page opens through the library's
 * subscription. Stored in extension storage as `researchLibraryPrefix`
 * (the same name and meaning as the app's setting).
 *
 * A prefix may also hold "{url}" where the (encoded) address goes.
 * Only http(s) prefixes and pages are accepted.
 */

export const LIBRARY_PREFIX_KEY = 'researchLibraryPrefix';

const isWeb = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
};

/** Whether `prefix` is a usable library sign-in link. */
export function validLibraryPrefix(prefix: string): boolean {
  const p = prefix.trim();
  return p.length > 0 && p.length <= 2000 && isWeb(p.replace('{url}', 'x'));
}

/** The page's address through the library, or null when either is not http(s). */
export function libraryUrl(prefix: string, pageUrl: string): string | null {
  const p = prefix.trim();
  if (!validLibraryPrefix(p) || !isWeb(pageUrl)) return null;
  // Already through the library: leave it.
  if (pageUrl.startsWith(p.replace('{url}', ''))) return null;
  const out = p.includes('{url}') ? p.replace('{url}', encodeURIComponent(pageUrl)) : p + pageUrl;
  return isWeb(out) ? out : null;
}
