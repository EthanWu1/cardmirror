/**
 * Google Drive links for the shared library pack.
 *
 * The owner shares the pack on Drive ("Anyone with the link") and the link
 * is baked into the build (card-pack-build.ts). CardMirror then fetches
 *   https://drive.usercontent.google.com/download?id=<ID>&export=download&confirm=t
 * which skips the "can't scan this file for viruses" page for big files.
 * If Drive still answers with that page, its hidden form (id, export,
 * confirm, uuid) is read and sent once more; anything else is refused.
 *
 * Only Drive's own hosts are ever contacted, https only, never with
 * cookies or credentials: drive.google.com, drive.usercontent.google.com
 * and *.googleusercontent.com (where Drive's redirects land).
 */

export const DRIVE_FAILED =
  'Google Drive would not hand over the file (it may be over its daily download limit). Try again later.';

const FILE_ID = /^[A-Za-z0-9_-]{20,128}$/;

function hostOf(u: URL): string {
  return u.hostname.toLowerCase().replace(/\.+$/, '');
}

/** May CardMirror fetch this URL for a Drive download (or follow a
 *  redirect to it)? */
export function driveHostAllowed(url: string | URL): boolean {
  let u: URL;
  try {
    u = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const h = hostOf(u);
  if (h === 'drive.google.com' || h === 'drive.usercontent.google.com') return true;
  // A real subdomain of googleusercontent.com (doc-0s-…), not a look-alike.
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.googleusercontent\.com$/.test(h);
}

/** The file ID in a Drive share link, or null when the link is not one:
 *    https://drive.google.com/file/d/<ID>/view?usp=sharing (also /edit,
 *      /preview, /u/0/file/d/<ID>, or nothing after the ID)
 *    https://drive.google.com/open?id=<ID>
 *    https://drive.google.com/uc?id=<ID>&export=download
 *    https://drive.usercontent.google.com/download?id=<ID>&…            */
export function driveFileId(link: string): string | null {
  if (typeof link !== 'string' || link.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  const h = hostOf(u);
  if (h === 'drive.google.com') {
    const m = /^\/(?:u\/\d+\/)?file\/d\/([^/]+)(?:\/(?:view|edit|preview)?)?\/?$/.exec(u.pathname);
    if (m) return FILE_ID.test(m[1]!) ? m[1]! : null;
    if (u.pathname === '/open' || u.pathname === '/uc') {
      const id = u.searchParams.get('id') ?? '';
      return FILE_ID.test(id) ? id : null;
    }
    return null;
  }
  if (h === 'drive.usercontent.google.com' && (u.pathname === '/download' || u.pathname === '/uc')) {
    const id = u.searchParams.get('id') ?? '';
    return FILE_ID.test(id) ? id : null;
  }
  return null;
}

/** The direct download URL for a Drive file ID. */
export function driveDownloadUrl(id: string): string {
  if (!FILE_ID.test(id)) throw new Error('not a Drive file id');
  return `https://drive.usercontent.google.com/download?${new URLSearchParams({ id, export: 'download', confirm: 't' }).toString()}`;
}

const decodeEntities = (s: string): string =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/**
 * Drive's "can't scan for viruses" page: the URL its download form would
 * submit to (action + hidden id / export / confirm / uuid), or null when
 * the page is not that form, names another file or points off Drive.
 */
export function driveConfirmUrl(html: string, expectId: string): string | null {
  if (typeof html !== 'string' || html.length > 2 * 1024 * 1024) return null;
  const form = /<form\b[^>]*\bid\s*=\s*["']?download-form["']?[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (!form) return null;
  const openTag = /<form\b[^>]*>/i.exec(form[0])![0];
  const action = attr(openTag, 'action');
  if (!action) return null;
  let u: URL;
  try {
    u = new URL(action, 'https://drive.usercontent.google.com/');
  } catch {
    return null;
  }
  if (!driveHostAllowed(u)) return null;
  const params = new URLSearchParams();
  for (const m of form[1]!.matchAll(/<input\b[^>]*>/gi)) {
    const name = attr(m[0], 'name');
    const value = attr(m[0], 'value') ?? '';
    if (!name || !['id', 'export', 'confirm', 'uuid'].includes(name)) continue;
    if (!/^[A-Za-z0-9_.:-]{0,256}$/.test(value)) return null;
    params.set(name, value);
  }
  if (params.get('id') !== expectId) return null;
  u.search = params.toString();
  u.hash = '';
  return u.toString();
}
