// @vitest-environment jsdom
/**
 * The home screen hosts a dock for the receive pill: collab invites join a
 * NEW doc, so the pill must stay visible (re-parented above the opaque home
 * layer) while home is up, and return to the editor tray when it hides.
 */

import { describe, it, expect, vi } from 'vitest';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';

function makeCallbacks(): HomeScreenCallbacks {
  return {
    newDoc: vi.fn(),
    newSpeechDoc: vi.fn(),
    newFlow: vi.fn(),
    open: vi.fn(),
    openRecent: vi.fn(),
    manageQuickCards: vi.fn(),
  };
}

describe('home-screen pill dock', () => {
  it('mounts a dock inside the home overlay and reports show/hide transitions only', () => {
    document.body.innerHTML = '';
    homeScreen.mount(document.body, makeCallbacks());
    const dock = homeScreen.pillDock();
    expect(dock).not.toBeNull();
    expect(dock!.classList.contains('pmd-home-pill-dock')).toBe(true);
    expect(dock!.closest('.pmd-home-screen')).not.toBeNull();

    const seen: boolean[] = [];
    homeScreen.onVisibilityChange((v) => seen.push(v));
    homeScreen.show();
    homeScreen.show({ canReturnToDoc: true });
    homeScreen.hide();
    homeScreen.hide();
    expect(seen).toEqual([true, false]);
  });

  it('lets the shell move the receive pill into the dock and back to its tray', () => {
    document.body.innerHTML = '';
    homeScreen.mount(document.body, makeCallbacks());
    const tray = document.createElement('div');
    document.body.appendChild(tray);
    const pill = document.createElement('div');
    tray.appendChild(pill);
    // Same placement rule index.ts wires up.
    homeScreen.onVisibilityChange((homeVisible) => {
      const dock = homeScreen.pillDock();
      if (homeVisible && dock) dock.appendChild(pill);
      else if (pill.parentElement !== tray) tray.appendChild(pill);
    });

    homeScreen.show();
    expect(pill.parentElement).toBe(homeScreen.pillDock());
    homeScreen.hide();
    expect(pill.parentElement).toBe(tray);
  });
});
