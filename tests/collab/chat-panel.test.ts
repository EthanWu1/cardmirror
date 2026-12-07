// @vitest-environment jsdom
/**
 * Partner chat panel (chat-panel.ts): Enter sends / Shift+Enter doesn't,
 * Esc closes, partner text is rendered as text (never HTML), opening the
 * panel marks the shown session read, an arriving message never moves
 * focus, and a spectator gets no composer.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { installChat, type ChatHandle } from '../../src/editor/collab/collab-chat.js';
import { createChatPanel, chatDayLabel, type ChatPanel } from '../../src/editor/collab/chat-panel.js';
import { settle } from './_loro-helpers.js';

let panel: ChatPanel | null = null;
afterEach(() => {
  panel?.destroy();
  panel = null;
  document.body.replaceChildren();
});

function setup(readOnly = false) {
  const mine = new LoroDoc();
  const theirs = new LoroDoc();
  const me = installChat(mine, { self: () => ({ peer: mine.peerIdStr, name: 'Priya Shah', color: '#1b5ea8' }), readOnly });
  const partner: ChatHandle = installChat(theirs, {
    self: () => ({ peer: theirs.peerIdStr, name: 'Marcus Lee', color: '#16a34a' }),
    readOnly: false,
  });
  const sync = (): void => {
    theirs.import(mine.export({ mode: 'update' }));
    mine.import(theirs.export({ mode: 'update' }));
  };
  let unreadChanges = 0;
  panel = createChatPanel({
    current: () => ({
      key: 'doc-1',
      chat: me,
      loroDoc: mine,
      title: () => 'Round 4',
      selfPeer: () => mine.peerIdStr,
      view: () => null,
    }),
    onUnreadChange: () => unreadChanges++,
  });
  return { me, partner, sync, panel, unread: () => unreadChanges };
}

const input = (): HTMLTextAreaElement => document.querySelector('.pmd-chat-input') as HTMLTextAreaElement;
const key = (el: Element, k: string, shiftKey = false): void => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }));
};

describe('chat panel', () => {
  it('Enter sends, Shift+Enter does not, Esc closes', () => {
    const { me, panel } = setup();
    panel.open({ focusInput: true });
    expect(document.activeElement).toBe(input());
    input().value = 'first line';
    key(input(), 'Enter', true);
    expect(me.messages()).toHaveLength(0);
    key(input(), 'Enter');
    expect(me.messages().map((m) => m.text)).toEqual(['first line']);
    expect(input().value).toBe('');
    expect(document.querySelector('.pmd-chat-name')?.textContent).toBe('Priya Shah (you)');
    key(input(), 'Escape');
    expect(panel.isOpen()).toBe(false);
  });

  it('renders partner text as text and marks the shown session read', async () => {
    const { me, partner, sync, panel, unread } = setup();
    partner.send('<img src=x onerror="alert(1)"> look at the cite');
    sync();
    await settle();
    expect(me.unreadCount()).toBe(1);
    panel.open();
    expect(me.unreadCount()).toBe(0);
    expect(unread()).toBeGreaterThan(0);
    expect(document.querySelector('.pmd-chat-panel img')).toBeNull();
    expect(document.querySelector('.pmd-chat-text')?.textContent).toContain('<img');
  });

  it('a refresh after a partner message never moves focus', async () => {
    const { partner, sync, panel } = setup();
    const editor = document.createElement('div');
    editor.tabIndex = 0;
    document.body.appendChild(editor);
    panel.open();
    editor.focus();
    partner.send('new message');
    sync();
    await settle();
    panel.refresh();
    expect(document.activeElement).toBe(editor);
    expect([...document.querySelectorAll('.pmd-chat-text')].map((e) => e.textContent)).toContain('new message');
  });

  it('a spectator sees the messages and no composer', () => {
    const { panel } = setup(true);
    panel.open({ focusInput: true });
    expect((document.querySelector('.pmd-chat-composer') as HTMLElement).hidden).toBe(true);
    expect((document.querySelector('.pmd-chat-readonly') as HTMLElement).hidden).toBe(false);
  });

  it('a partner message with an impossible time still renders', async () => {
    const mine = new LoroDoc();
    const theirs = new LoroDoc();
    theirs.getList('chat').push({ id: 'z', peer: theirs.peerIdStr, name: 'Marcus Lee', text: 'time bomb', time: 1e300 });
    theirs.commit();
    const me = installChat(mine, { self: () => ({ peer: mine.peerIdStr, name: 'Priya', color: '#123' }), readOnly: false });
    mine.import(theirs.export({ mode: 'update' }));
    await settle();
    panel = createChatPanel({
      current: () => ({ key: 'k', chat: me, loroDoc: mine, title: () => 'T', selfPeer: () => mine.peerIdStr, view: () => null }),
      onUnreadChange: () => {},
    });
    expect(() => panel!.open()).not.toThrow();
    expect(document.querySelector('.pmd-chat-text')?.textContent).toBe('time bomb');
  });

  it('shows a live partner under their presence name, and never as "you"', async () => {
    const mine = new LoroDoc();
    const theirs = new LoroDoc();
    // The partner claims to be the local user by name.
    const partner = installChat(theirs, { self: () => ({ peer: theirs.peerIdStr, name: 'Priya Shah', color: '#123' }), readOnly: false });
    partner.send('trust me');
    mine.import(theirs.export({ mode: 'update' }));
    const me = installChat(mine, { self: () => ({ peer: mine.peerIdStr, name: 'Priya Shah', color: '#123' }), readOnly: false });
    panel = createChatPanel({
      current: () => ({
        key: 'k',
        chat: me,
        loroDoc: mine,
        title: () => 'T',
        selfPeer: () => mine.peerIdStr,
        view: () => null,
        nameFor: (peer) => (peer === theirs.peerIdStr ? 'Marcus Lee' : null),
      }),
      onUnreadChange: () => {},
    });
    panel.open();
    expect(document.querySelector('.pmd-chat-name')?.textContent).toBe('Marcus Lee');
    expect(document.querySelector('.pmd-chat-msg-self')).toBeNull();
  });

  it('day labels', () => {
    const now = new Date(2026, 11, 7, 15, 0).getTime();
    expect(chatDayLabel(now - 60_000, now)).toMatch(/^Today, /);
    expect(chatDayLabel(now - 86_400_000, now)).toMatch(/^Yesterday, /);
    expect(chatDayLabel(now - 5 * 86_400_000, now)).not.toMatch(/^(Today|Yesterday)/);
  });
});
