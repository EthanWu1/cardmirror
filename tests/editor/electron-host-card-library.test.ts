// @vitest-environment jsdom
/**
 * The Electron host passes the card library's pack calls through to the
 * preload bridge. Export and the built-in pack check were missing from
 * the host, so Settings said "Exporting needs the desktop app" inside the
 * desktop app, and Import library pack was typed out of the host.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { ElectronHost } from '../../src/editor/host/electron-host.js';

type Bridge = Record<string, unknown>;

function withBridge(bridge: Bridge): ElectronHost {
  (window as unknown as { electronAPI?: Bridge }).electronAPI = bridge;
  return new ElectronHost();
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: Bridge }).electronAPI;
});

describe('ElectronHost card library pack calls', () => {
  it('forwards cardLibraryExport to the bridge', async () => {
    const host = withBridge({ cardLibraryExport: async () => ({ started: true }) });
    await expect(host.cardLibraryExport()).resolves.toEqual({ started: true });
  });

  it('returns null for export when the shell is too old to have it', async () => {
    const host = withBridge({});
    await expect(host.cardLibraryExport()).resolves.toBeNull();
  });

  it('forwards cardLibraryBuiltInPack, and null without it', async () => {
    const info = { sizeBytes: 10, cards: 2 };
    await expect(withBridge({ cardLibraryBuiltInPack: async () => info }).cardLibraryBuiltInPack()).resolves.toEqual(info);
    await expect(withBridge({}).cardLibraryBuiltInPack()).resolves.toBeNull();
  });

  it('passes the pack kind through cardLibraryAdd', async () => {
    const seen: string[] = [];
    const host = withBridge({
      cardLibraryAdd: async (kind: string) => {
        seen.push(kind);
        return { added: 1, errors: [] };
      },
    });
    await expect(host.cardLibraryAdd('pack')).resolves.toEqual({ added: 1, errors: [] });
    expect(seen).toEqual(['pack']);
  });
});
