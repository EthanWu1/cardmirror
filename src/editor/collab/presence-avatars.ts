/**
 * Profile circles for the people in a co-editing session — one colored
 * initials avatar per person (self + partners). The status-bar session chip
 * (single pane) and each pane footer (three-pane) render the same avatars.
 * A partner's circle is a button: click / Enter / Space jumps to their
 * cursor. Pure DOM, no collab imports, so the always-loaded multi-pane
 * shell can use it without pulling in the lazily-loaded collab module.
 */

export interface PresenceAvatarPerson {
  /** Presence-store peer id — what a jump-to-cursor targets. */
  peer: string;
  name: string;
  color: string;
  self: boolean;
}

export function presenceDisplayName(name: string): string {
  return name.trim() || 'Partner';
}

/** Up to two initials ("Priya Shah" → "PS", "Partner" → "P"). */
export function presenceInitials(name: string): string {
  const words = presenceDisplayName(name).split(/\s+/).filter(Boolean);
  const letters = words.slice(0, 2).map((w) => Array.from(w)[0] ?? '').join('');
  return (letters || 'P').toUpperCase();
}

/** Fill `container` with one avatar per person. Skips the rebuild when the
 *  roster is unchanged (presence ticks and status updates land here often),
 *  so a hovered / focused avatar isn't swapped out under the pointer — which
 *  is also why `onJump` should resolve its target session at click time. */
export function renderPresenceAvatars(
  container: HTMLElement,
  peers: readonly PresenceAvatarPerson[],
  onJump: (peer: string) => void,
): void {
  const sig = peers.map((p) => `${p.peer}\u0000${p.name}\u0000${p.color}\u0000${p.self ? 1 : 0}`).join('\n');
  if (container.dataset['sig'] === sig) return;
  container.dataset['sig'] = sig;
  container.replaceChildren();
  for (const p of peers) {
    const displayName = presenceDisplayName(p.name);
    const avatar = document.createElement('span');
    avatar.className = 'pmd-collab-avatar' + (p.self ? ' pmd-collab-avatar-self' : '');
    avatar.dataset['peer'] = p.peer;
    avatar.style.background = p.color;
    avatar.textContent = presenceInitials(p.name);
    if (p.self) {
      avatar.title = `${displayName} (you)`;
    } else {
      avatar.title = `${displayName} — click to jump to their cursor`;
      avatar.tabIndex = 0;
      avatar.setAttribute('role', 'button');
      avatar.setAttribute('aria-label', `Jump to ${displayName}'s cursor`);
      avatar.addEventListener('click', () => onJump(p.peer));
      avatar.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        onJump(p.peer);
      });
    }
    container.appendChild(avatar);
  }
}
