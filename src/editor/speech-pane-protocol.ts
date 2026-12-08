/**
 * What a Flow window's speech pane asks the three-pane workspace window,
 * and the answers. Main only relays (host:speech-pane-request); the
 * workspace window answers (index.ts `answerSpeechPaneRequest`).
 */

export type SpeechPaneRequest =
  /** Share a document with the asking window through the document host.
   *  `uid` names it; without one, the marked speech doc. With
   *  `createIfNone`, no speech doc marked makes a blank one (marked). */
  | { kind: 'share'; uid?: string | null; createIfNone?: boolean }
  /** The documents open in the workspace, for the pane's picker. */
  | { kind: 'list' }
  /** Mark an open document as the speech doc. */
  | { kind: 'mark'; uid: string }
  /** Open a file (a path; none = the Open dialog) and mark it. */
  | { kind: 'open'; path?: string | null }
  /** A new blank speech doc, marked. */
  | { kind: 'new' };

/** What the pane can ask the workspace to do with a shared document:
 *  save it, or save a Send Doc copy of it (ribbon-commands.ts
 *  `saveSendDoc`). */
export type SpeechPaneAsk = 'save' | 'send-doc';

export interface SpeechPaneDoc {
  uid: string;
  name: string;
  isSpeech: boolean;
}

export type SpeechPaneAnswer =
  | {
      ok: true;
      kind: 'share';
      uid: string;
      /** The document's name at the document host. */
      linkDoc: string;
      name: string;
      dirty: boolean;
      /** A co-edited document: the pane gets a read-only copy. */
      readOnly: boolean;
    }
  | { ok: true; kind: 'list'; docs: SpeechPaneDoc[] }
  | { ok: true; kind: 'mark' | 'open' | 'new'; uid: string | null }
  | {
      ok: false;
      /** no-speech: nothing marked; not-open: the uid is not open there;
       *  unavailable: the document cannot be shared; no-workspace: no
       *  workspace window answered. */
      reason: 'no-speech' | 'not-open' | 'unavailable' | 'no-workspace';
      message?: string;
    };

export function isSpeechPaneRequest(v: unknown): v is SpeechPaneRequest {
  const k = (v as { kind?: unknown } | null)?.kind;
  return k === 'share' || k === 'list' || k === 'mark' || k === 'open' || k === 'new';
}
