// @vitest-environment jsdom
/**
 * Settings → Collaboration "Test connection": one plain sentence for each
 * way a relay setup can be right or wrong, and no writes to the relay.
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { settings } from '../../src/editor/settings.js';
import { testRelayConnection } from '../../src/editor/collab/relay-test.js';
import { startRoomsMock, type RoomsMock } from './_rooms-mock.js';

let mock: RoomsMock | null = null;

async function relay(): Promise<RoomsMock> {
  mock ??= await startRoomsMock();
  return mock;
}

afterAll(async () => {
  await mock?.close();
});

beforeEach(() => {
  settings.set('pairingRelayUrl', '');
  settings.set('pairingRelayToken', '');
});

describe('relay Test connection', () => {
  it('without a custom URL, tests the built-in relay (never the network here)', async () => {
    const seen: string[] = [];
    const r = await testRelayConnection((u) => {
      seen.push(u);
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
    // The web edition falls back to the official relay; no token is set.
    expect(seen.length).toBe(1);
    expect(seen[0]).toMatch(/\/health$/);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no relay token/);
  });

  it('rejects a URL without a scheme', async () => {
    settings.set('pairingRelayUrl', 'relay.example.com/relay');
    const r = await testRelayConnection();
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/https:\/\//);
  });

  it('connects with the right token and reports the time', async () => {
    const m = await relay();
    settings.set('pairingRelayUrl', m.url);
    settings.set('pairingRelayToken', m.token);
    const r = await testRelayConnection();
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Connected/);
  });

  it('says the token was refused', async () => {
    const m = await relay();
    settings.set('pairingRelayUrl', m.url);
    settings.set('pairingRelayToken', 'wrong-token');
    const r = await testRelayConnection();
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/refused the token/);
  });

  it('says when the token is missing', async () => {
    const m = await relay();
    settings.set('pairingRelayUrl', m.url);
    const r = await testRelayConnection();
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no relay token/);
  });

  it('says when nothing answers', async () => {
    settings.set('pairingRelayUrl', 'https://relay.invalid/relay');
    settings.set('pairingRelayToken', 't');
    const r = await testRelayConnection(() => Promise.reject(new TypeError('fetch failed')));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Couldn't reach/);
  });

  it('says when the URL is not a CardMirror relay', async () => {
    settings.set('pairingRelayUrl', 'https://example.com');
    settings.set('pairingRelayToken', 't');
    const r = await testRelayConnection(() => Promise.resolve(new Response('nope', { status: 404 })));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/not a CardMirror relay/);
  });
});
