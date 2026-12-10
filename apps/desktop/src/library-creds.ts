/**
 * "Remember my card": the library card number and PIN, encrypted with
 * Electron safeStorage (DPAPI on Windows, Keychain on macOS) and kept in a
 * main-process file readable by this user only.
 *
 * Rules: no save when encryption is not available; the values are never
 * logged, never stored in renderer settings, and never sent back to a
 * renderer (status says only whether a card is saved). Pure apart from the
 * injected safeStorage and file access, so tests use fakes.
 */

import { validCardField } from './library-core.js';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux only: which key store backs safeStorage. */
  getSelectedStorageBackend?(): string;
}

/** Linux backends that do not really protect the data (a hard-coded key). */
const WEAK_LINUX_BACKENDS = new Set(['basic_text', 'unknown', 'plain']);

export interface CardFile {
  read(): string | null;
  write(data: string): void;
  remove(): void;
}

export type SaveResult = { ok: true } | { ok: false; error: string };

export interface LibraryCard {
  card: string;
  pin: string;
}

export class CardStore {
  constructor(
    private readonly safe: SafeStorageLike,
    private readonly file: CardFile,
    private readonly platform: string = process.platform,
  ) {}

  /** On Linux without a real key store (GNOME Keyring / KWallet), safeStorage
   *  falls back to a fixed key: that is not encryption worth trusting. */
  private weakLinuxStore(): boolean {
    if (this.platform !== 'linux') return false;
    try {
      const backend = this.safe.getSelectedStorageBackend?.() ?? 'unknown';
      return WEAK_LINUX_BACKENDS.has(backend);
    } catch {
      return true;
    }
  }

  encryptionAvailable(): boolean {
    try {
      return this.safe.isEncryptionAvailable() && !this.weakLinuxStore();
    } catch {
      return false;
    }
  }

  save(card: unknown, pin: unknown): SaveResult {
    if (this.weakLinuxStore()) {
      return {
        ok: false,
        error: 'This computer has no password key store (GNOME Keyring or KWallet), so the card was not saved. Sign in in the library window instead.',
      };
    }
    if (!this.encryptionAvailable()) {
      return { ok: false, error: 'This computer cannot encrypt saved passwords, so the card was not saved.' };
    }
    if (!validCardField(card) || !validCardField(pin)) {
      return { ok: false, error: 'Type the card number and PIN without spaces.' };
    }
    try {
      const data = JSON.stringify({
        v: 1,
        c: this.safe.encryptString(card).toString('base64'),
        p: this.safe.encryptString(pin).toString('base64'),
      });
      this.file.write(data);
      return { ok: true };
    } catch {
      return { ok: false, error: 'The card could not be saved.' };
    }
  }

  has(): boolean {
    try {
      const raw = this.file.read();
      if (!raw) return false;
      const j = JSON.parse(raw) as { c?: unknown; p?: unknown };
      return typeof j.c === 'string' && typeof j.p === 'string';
    } catch {
      return false;
    }
  }

  /** Main process only (autofill). Null when none is saved or it cannot be read. */
  load(): LibraryCard | null {
    if (!this.encryptionAvailable()) return null;
    try {
      const raw = this.file.read();
      if (!raw) return null;
      const j = JSON.parse(raw) as { c?: unknown; p?: unknown };
      if (typeof j.c !== 'string' || typeof j.p !== 'string') return null;
      const card = this.safe.decryptString(Buffer.from(j.c, 'base64'));
      const pin = this.safe.decryptString(Buffer.from(j.p, 'base64'));
      return validCardField(card) && validCardField(pin) ? { card, pin } : null;
    } catch {
      return null;
    }
  }

  forget(): void {
    try {
      this.file.remove();
    } catch {
      /* already gone */
    }
  }
}
