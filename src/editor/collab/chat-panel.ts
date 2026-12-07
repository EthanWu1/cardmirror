/**
 * Partner chat panel: one per window, docked to the right edge between the
 * ribbon and the status bar. It always shows the FOCUSED document's session
 * (three-pane: each doc session has its own chat; moving focus switches it).
 *
 * Calm by design: arriving messages never open the panel, never move focus
 * and never toast — they bump the unread badge on the session chip / pane
 * footer, and land in the list if the panel is already open.
 */

import type { EditorView } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';
import type { LoroDoc } from 'loro-crdt';
import { icon } from '../icons.js';
import { CHAT_MAX_TEXT, type ChatAnchor, type ChatCardRef, type ChatHandle, type ChatMessage } from './collab-chat.js';
import { anchorAt, cardAt, resolveAnchor, resolveCard } from './chat-anchor.js';
import { presenceInitials } from './presence-avatars.js';
import { peerColor } from './collab-cursors.js';

export interface ChatPanelSource {
  /** Owner doc uid — identity of the session the panel shows. */
  key: string;
  chat: ChatHandle;
  loroDoc: LoroDoc;
  title(): string;
  selfPeer(): string;
  /** Live presence name for a peer, when they are in the room now. */
  nameFor?(peer: string): string | null;
  view(): EditorView | null;
}

export interface ChatPanelDeps {
  /** The focused document's session, or null. */
  current(): ChatPanelSource | null;
  /** Unread counts changed (repaint the chip / pane footers). */
  onUnreadChange(): void;
}

export interface ChatPanel {
  readonly el: HTMLElement;
  isOpen(): boolean;
  /** `focusInput`: the user opened it (command, chip click) — put the
   *  caret in the message box. */
  open(opts?: { focusInput?: boolean }): void;
  close(opts?: { restoreFocus?: boolean }): void;
  toggle(): void;
  /** Re-render from the current source (focus moved, messages changed). */
  refresh(): void;
  /** The key of the session the open panel shows (null when closed). */
  showingKey(): string | null;
  destroy(): void;
}

const GROUP_MS = 5 * 60_000;
const BREAK_MS = 15 * 60_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function chatClockTime(t: number): string {
  return new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Separator text: "Today, 3:42 PM", "Yesterday, 9:05 AM", "Mar 4, 3:42 PM". */
export function chatDayLabel(t: number, now = Date.now()): string {
  const d = new Date(t);
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  const time = chatClockTime(t);
  if (sameDay(d, today)) return `Today, ${time}`;
  if (sameDay(d, yesterday)) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

export function createChatPanel(deps: ChatPanelDeps): ChatPanel {
  const root = el('aside', 'pmd-chat-panel');
  root.id = 'pmd-chat-panel';
  root.hidden = true;
  root.setAttribute('role', 'complementary');
  root.setAttribute('aria-label', 'Session chat');

  const header = el('div', 'pmd-chat-header');
  const titleWrap = el('div', 'pmd-chat-title');
  const titleMain = el('span', 'pmd-chat-title-main', 'Session chat');
  const titleDoc = el('span', 'pmd-chat-title-doc');
  titleWrap.append(titleMain, titleDoc);
  const closeBtn = el('button', 'pmd-chat-icon-btn');
  closeBtn.type = 'button';
  closeBtn.title = 'Close chat (Esc)';
  closeBtn.setAttribute('aria-label', 'Close chat');
  closeBtn.appendChild(icon('close'));
  header.append(titleWrap, closeBtn);

  const list = el('div', 'pmd-chat-list');
  list.setAttribute('role', 'log');
  list.setAttribute('aria-live', 'polite');
  list.tabIndex = 0;

  const notice = el('div', 'pmd-chat-notice');
  notice.hidden = true;
  notice.setAttribute('role', 'status');

  const composer = el('div', 'pmd-chat-composer');
  const attachments = el('div', 'pmd-chat-attachments');
  const input = el('textarea', 'pmd-chat-input');
  input.rows = 1;
  input.maxLength = CHAT_MAX_TEXT;
  input.placeholder = 'Message your partner';
  input.setAttribute('aria-label', 'Message');
  const actions = el('div', 'pmd-chat-actions');
  const whereBtn = el('button', 'pmd-chat-text-btn');
  whereBtn.type = 'button';
  whereBtn.title = 'Attach a link to where your cursor is';
  whereBtn.append(icon('target'), el('span', '', 'Share where I am'));
  const cardBtn = el('button', 'pmd-chat-text-btn');
  cardBtn.type = 'button';
  cardBtn.title = 'Attach the card your cursor is in';
  cardBtn.append(icon('tag'), el('span', '', 'Share card'));
  const counter = el('span', 'pmd-chat-counter');
  const sendBtn = el('button', 'pmd-chat-send');
  sendBtn.type = 'button';
  sendBtn.textContent = 'Send';
  sendBtn.title = 'Send (Enter). Shift+Enter adds a line.';
  actions.append(whereBtn, cardBtn, counter, sendBtn);
  composer.append(attachments, input, actions);

  const readOnlyNote = el('div', 'pmd-chat-readonly', 'You’re watching this session. You can read the chat but not send messages.');
  readOnlyNote.hidden = true;

  root.append(header, list, notice, composer, readOnlyNote);
  document.body.appendChild(root);

  let open = false;
  let shownKey: string | null = null;
  let renderedSig = '';
  let pendingAnchor: ChatAnchor | null = null;
  let pendingCard: ChatCardRef | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;

  const place = (): void => {
    // Dock between the ribbon (incl. tab strip) and the status bar.
    const ribbon = document.getElementById('ribbon');
    const status = document.getElementById('status-bar');
    const top = ribbon ? Math.max(0, ribbon.getBoundingClientRect().bottom) : 0;
    const bottom = status ? Math.max(0, window.innerHeight - status.getBoundingClientRect().top) : 0;
    root.style.top = `${Math.round(top)}px`;
    root.style.bottom = `${Math.round(bottom)}px`;
  };
  const onResize = (): void => {
    if (open) place();
  };
  window.addEventListener('resize', onResize);

  const showNotice = (text: string): void => {
    notice.textContent = text;
    notice.hidden = false;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice.hidden = true;
    }, 6000);
  };

  /** Move `view` (the view the position was resolved against) to `pos`. */
  const jumpTo = (view: EditorView | null, pos: number | null, what: string): void => {
    if (!view || view.isDestroyed) return;
    if (pos === null) {
      showNotice(`That ${what} isn’t in the document anymore.`);
      return;
    }
    const p = Math.max(0, Math.min(pos, view.state.doc.content.size));
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(p))).scrollIntoView());
    } catch {
      return;
    }
    // The user clicked a link: moving them to the document is the point.
    view.focus();
  };

  const renderAttachments = (): void => {
    attachments.replaceChildren();
    const add = (kind: 'anchor' | 'card', label: string): void => {
      const chip = el('span', `pmd-chat-attach pmd-chat-attach-${kind}`);
      chip.append(icon(kind === 'anchor' ? 'target' : 'tag'), el('span', 'pmd-chat-attach-label', label));
      const x = el('button', 'pmd-chat-attach-remove');
      x.type = 'button';
      x.setAttribute('aria-label', `Remove ${kind === 'anchor' ? 'location' : 'card'}`);
      x.appendChild(icon('close'));
      x.addEventListener('click', () => {
        if (kind === 'anchor') pendingAnchor = null;
        else pendingCard = null;
        renderAttachments();
        input.focus();
      });
      chip.appendChild(x);
      attachments.appendChild(chip);
    };
    if (pendingAnchor) add('anchor', pendingAnchor.label || pendingAnchor.snippet || 'My position');
    if (pendingCard) add('card', pendingCard.title);
    attachments.hidden = !pendingAnchor && !pendingCard;
  };

  const renderLink = (kind: 'anchor' | 'card', label: string, onClick: () => void): HTMLButtonElement => {
    const b = el('button', `pmd-chat-link pmd-chat-link-${kind}`);
    b.type = 'button';
    b.title = kind === 'anchor' ? 'Jump to this spot in the document' : 'Jump to this card';
    b.append(icon(kind === 'anchor' ? 'target' : 'tag'), el('span', 'pmd-chat-link-label', label));
    b.addEventListener('click', onClick);
    return b;
  };

  const renderMessages = (src: ChatPanelSource, force: boolean): void => {
    const msgs = src.chat.messages();
    const sig = `${src.key}|${msgs.length}|${msgs[msgs.length - 1]?.id ?? ''}`;
    if (!force && sig === renderedSig) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    const lastWasMine = msgs.length > 0 && msgs[msgs.length - 1]!.peer === src.selfPeer();
    renderedSig = sig;
    list.replaceChildren();
    if (msgs.length === 0) {
      const empty = el('div', 'pmd-chat-empty');
      empty.append(
        el('p', 'pmd-chat-empty-lead', 'No messages yet.'),
        el(
          'p',
          'pmd-chat-empty-hint',
          src.chat.readOnly
            ? 'Messages your partners send in this session show up here.'
            : 'Chat stays with this session and is end-to-end encrypted. It is never saved into the file.',
        ),
      );
      list.appendChild(empty);
      return;
    }
    const self = src.selfPeer();
    let prev: ChatMessage | null = null;
    for (const m of msgs) {
      const brk = !prev || m.time - prev.time >= BREAK_MS || !sameDay(new Date(m.time), new Date(prev.time));
      if (brk) list.appendChild(el('div', 'pmd-chat-sep', chatDayLabel(m.time)));
      const grouped = !brk && prev !== null && prev.peer === m.peer && m.time - prev.time < GROUP_MS;
      const row = el('div', 'pmd-chat-msg' + (grouped ? ' pmd-chat-msg-cont' : '') + (m.peer === self ? ' pmd-chat-msg-self' : ''));
      // m.peer is the VERIFIED author (collab-chat reads it from the CRDT op);
      // a live partner's name comes from presence over what the entry claims.
      const name = src.nameFor?.(m.peer) ?? m.name;
      row.dataset['id'] = m.id;
      const gutter = el('div', 'pmd-chat-gutter');
      if (!grouped) {
        const av = el('span', 'pmd-collab-avatar pmd-chat-avatar', presenceInitials(name));
        // Same deterministic per-peer color as the presence avatars and carets.
        av.style.background = peerColor(m.peer);
        av.setAttribute('aria-hidden', 'true');
        gutter.appendChild(av);
      }
      const body = el('div', 'pmd-chat-body');
      if (!grouped) {
        const meta = el('div', 'pmd-chat-meta');
        meta.append(
          el('span', 'pmd-chat-name', m.peer === self ? `${name} (you)` : name),
          el('time', 'pmd-chat-time', chatClockTime(m.time)),
        );
        const when = new Date(m.time);
        if (!Number.isNaN(when.getTime())) (meta.lastChild as HTMLElement).setAttribute('datetime', when.toISOString());
        body.appendChild(meta);
      } else {
        row.title = chatClockTime(m.time);
      }
      // textContent only: partner text is never parsed as HTML.
      body.appendChild(el('div', 'pmd-chat-text', m.text));
      if (m.anchor || m.card) {
        const links = el('div', 'pmd-chat-links');
        const anchor = m.anchor;
        const card = m.card;
        if (anchor) {
          links.appendChild(
            renderLink('anchor', anchor.label || anchor.snippet || 'Their position', () => {
              const view = src.view();
              jumpTo(view, view ? resolveAnchor(view.state, src.loroDoc, anchor) : null, 'spot');
            }),
          );
        }
        if (card) {
          links.appendChild(
            renderLink('card', card.title, () => {
              const view = src.view();
              jumpTo(view, view ? resolveCard(view.state.doc, card) : null, 'card');
            }),
          );
        }
        body.appendChild(links);
      }
      row.append(gutter, body);
      list.appendChild(row);
      prev = m;
    }
    if (atBottom || lastWasMine || force) list.scrollTop = list.scrollHeight;
  };

  const updateCounter = (): void => {
    const left = CHAT_MAX_TEXT - input.value.length;
    counter.textContent = left <= 200 ? `${left}` : '';
    sendBtn.disabled = input.value.trim().length === 0;
  };

  const autoGrow = (): void => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
  };

  const markReadIfVisible = (src: ChatPanelSource): void => {
    if (!open || document.visibilityState === 'hidden') return;
    if (src.chat.unreadCount() > 0) {
      src.chat.markRead();
      deps.onUnreadChange();
    }
  };

  const refresh = (force = false): void => {
    if (!open) return;
    const src = deps.current();
    if (!src) {
      shownKey = null;
      renderedSig = '';
      titleDoc.textContent = '';
      list.replaceChildren(
        (() => {
          const empty = el('div', 'pmd-chat-empty');
          empty.append(
            el('p', 'pmd-chat-empty-lead', 'This document isn’t in a co-editing session.'),
            el('p', 'pmd-chat-empty-hint', 'Start or join a session to chat with your partner.'),
          );
          return empty;
        })(),
      );
      composer.hidden = true;
      readOnlyNote.hidden = true;
      return;
    }
    const switched = src.key !== shownKey;
    if (switched) {
      shownKey = src.key;
      pendingAnchor = null;
      pendingCard = null;
      renderAttachments();
    }
    titleDoc.textContent = src.title();
    titleDoc.title = src.title();
    composer.hidden = src.chat.readOnly;
    readOnlyNote.hidden = !src.chat.readOnly;
    renderMessages(src, force || switched);
    updateCounter();
    markReadIfVisible(src);
  };

  const send = (): void => {
    const src = deps.current();
    if (!src || src.chat.readOnly) return;
    const sent = src.chat.send(input.value, { anchor: pendingAnchor, card: pendingCard });
    if (!sent) return;
    input.value = '';
    pendingAnchor = null;
    pendingCard = null;
    renderAttachments();
    autoGrow();
    updateCounter();
    renderMessages(src, true);
  };

  const selectionPos = (src: ChatPanelSource): { view: EditorView; pos: number } | null => {
    const view = src.view();
    if (!view || view.isDestroyed) return null;
    return { view, pos: view.state.selection.head };
  };

  whereBtn.addEventListener('click', () => {
    const src = deps.current();
    const at = src && selectionPos(src);
    if (!src || !at) return;
    pendingAnchor = anchorAt(at.view.state, src.loroDoc, at.pos);
    renderAttachments();
    input.focus();
  });
  cardBtn.addEventListener('click', () => {
    const src = deps.current();
    const at = src && selectionPos(src);
    if (!src || !at) return;
    const ref = cardAt(at.view.state, at.pos);
    if (!ref) {
      showNotice('Put your cursor in a card first.');
      return;
    }
    pendingCard = ref;
    renderAttachments();
    input.focus();
  });
  sendBtn.addEventListener('click', () => {
    send();
    input.focus();
  });
  closeBtn.addEventListener('click', () => api.close({ restoreFocus: true }));
  input.addEventListener('input', () => {
    autoGrow();
    updateCounter();
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      send();
    }
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      api.close({ restoreFocus: true });
    }
  });
  const onVisible = (): void => {
    const src = deps.current();
    if (src && document.visibilityState === 'visible') markReadIfVisible(src);
  };
  document.addEventListener('visibilitychange', onVisible);

  const api: ChatPanel = {
    el: root,
    isOpen: () => open,
    open(opts) {
      if (!open) {
        open = true;
        root.hidden = false;
        place();
        document.body.classList.add('pmd-chat-open');
        // Next frame so the slide-in transition runs from the closed state.
        requestAnimationFrame(() => root.classList.add('pmd-chat-panel-in'));
      }
      refresh(true);
      if (opts?.focusInput && !input.closest('[hidden]')) input.focus();
    },
    close(opts) {
      if (!open) return;
      open = false;
      shownKey = null;
      renderedSig = '';
      root.classList.remove('pmd-chat-panel-in');
      root.hidden = true;
      document.body.classList.remove('pmd-chat-open');
      if (opts?.restoreFocus) {
        const v = deps.current()?.view();
        if (v && !v.isDestroyed) v.focus();
      }
    },
    toggle() {
      if (open) api.close({ restoreFocus: true });
      else api.open({ focusInput: true });
    },
    refresh: () => refresh(false),
    showingKey: () => (open ? shownKey : null),
    destroy() {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisible);
      if (noticeTimer) clearTimeout(noticeTimer);
      document.body.classList.remove('pmd-chat-open');
      root.remove();
    },
  };
  return api;
}
