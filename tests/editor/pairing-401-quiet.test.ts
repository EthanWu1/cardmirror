import { describe, it, expect, vi, beforeEach } from 'vitest';

const postNotice = vi.fn();
let unauthorized: (() => void) | null = null;

vi.mock('../../src/editor/status-notices.js', () => ({ postNotice }));
vi.mock('../../src/editor/host/index.js', () => ({
  getElectronHost: () => ({
    onPairingUnauthorized: (fn: () => void) => {
      unauthorized = fn;
      return () => {};
    },
  }),
}));
vi.mock('../../src/editor/pairing/inbox-store.js', () => ({ inboxStore: { init: async () => {} } }));

describe('relay 401 notice', () => {
  beforeEach(() => {
    postNotice.mockClear();
    unauthorized = null;
  });

  it('stays quiet on the default (upstream) relay', async () => {
    const { settings } = await import('../../src/editor/settings.js');
    settings.set('pairingRelayUrl', '');
    const { initPairingWiring } = await import('../../src/editor/pairing/pairing-wiring.js');
    initPairingWiring();
    expect(unauthorized).toBeTypeOf('function');
    unauthorized!();
    expect(postNotice).not.toHaveBeenCalled();
  });

  it('still reports a decline from a self-hosted relay', async () => {
    const { settings } = await import('../../src/editor/settings.js');
    settings.set('pairingRelayUrl', 'https://relay.example.test/relay');
    const { initPairingWiring } = await import('../../src/editor/pairing/pairing-wiring.js');
    initPairingWiring();
    unauthorized!();
    expect(postNotice).toHaveBeenCalledWith(expect.objectContaining({ key: 'pairing-401' }));
    settings.set('pairingRelayUrl', '');
  });
});
