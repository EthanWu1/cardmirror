// @vitest-environment jsdom
/**
 * Session profile circles (status-bar chip + pane footers): one initials
 * avatar per person; a partner's is a button that jumps to their cursor,
 * your own isn't. An unchanged roster must not rebuild the circles (so a
 * click isn't lost to a presence tick swapping the element out).
 */

import { describe, it, expect } from 'vitest';
import {
  renderPresenceAvatars,
  presenceInitials,
  type PresenceAvatarPerson,
} from '../../src/editor/collab/presence-avatars.js';

const roster: PresenceAvatarPerson[] = [
  { peer: '1', name: 'Ethan Wu', color: 'hsl(10, 70%, 45%)', self: true },
  { peer: '2', name: 'Priya', color: 'hsl(200, 70%, 45%)', self: false },
];

describe('presence avatars', () => {
  it('derives up to two initials, falling back to the default name', () => {
    expect(presenceInitials('Ethan Wu')).toBe('EW');
    expect(presenceInitials('priya')).toBe('P');
    expect(presenceInitials('  ')).toBe('P');
  });

  it('renders self as a plain circle and partners as jump buttons', () => {
    const el = document.createElement('span');
    const jumps: string[] = [];
    renderPresenceAvatars(el, roster, (p) => jumps.push(p));
    const [self, partner] = [...el.children] as HTMLElement[];
    expect(self!.className).toBe('pmd-collab-avatar pmd-collab-avatar-self');
    expect(self!.textContent).toBe('EW');
    expect(self!.getAttribute('role')).toBeNull();
    expect(partner!.getAttribute('role')).toBe('button');
    expect(partner!.tabIndex).toBe(0);
    expect(partner!.getAttribute('aria-label')).toBe("Jump to Priya's cursor");

    self!.click();
    partner!.click();
    partner!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    partner!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(jumps).toEqual(['2', '2']);
  });

  it('keeps the same elements while the roster is unchanged', () => {
    const el = document.createElement('span');
    renderPresenceAvatars(el, roster, () => {});
    const first = el.children[1];
    renderPresenceAvatars(el, roster.map((p) => ({ ...p })), () => {});
    expect(el.children[1]).toBe(first);
    renderPresenceAvatars(el, roster.slice(0, 1), () => {});
    expect(el.children).toHaveLength(1);
  });
});
