// @vitest-environment jsdom
/**
 * body.pmd-comments-open / body.pmd-timer-open mirror the `hidden`
 * attribute of the comments column and timer panel. They replace
 * `body:has(#x:not([hidden]))` rules, which made Chromium re-style the
 * whole document on every `hidden` write anywhere (a full-editor style
 * recalc per keystroke on large docs).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { installBodyVisibilityClasses, mirrorHiddenToBodyClass } from '../../src/editor/visibility-classes.js';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('mirrorHiddenToBodyClass', () => {
  beforeEach(() => {
    document.body.className = '';
    document.body.innerHTML = '<aside id="comments-column" hidden></aside><section id="timer-panel"></section>';
  });

  it('sets the class from the initial state', () => {
    const col = document.getElementById('comments-column')!;
    const stop = mirrorHiddenToBodyClass(col, 'x-open');
    expect(document.body.classList.contains('x-open')).toBe(false);
    stop();
    const timer = document.getElementById('timer-panel')!;
    const stop2 = mirrorHiddenToBodyClass(timer, 'y-open');
    expect(document.body.classList.contains('y-open')).toBe(true);
    stop2();
  });

  it('follows hidden toggles', async () => {
    const col = document.getElementById('comments-column')!;
    const stop = mirrorHiddenToBodyClass(col, 'x-open');
    col.hidden = false;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(true);
    col.hidden = true;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(false);
    stop();
    col.hidden = false;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(false);
  });

  it('installBodyVisibilityClasses wires both elements once', async () => {
    installBodyVisibilityClasses();
    installBodyVisibilityClasses();
    expect(document.body.classList.contains('pmd-comments-open')).toBe(false);
    expect(document.body.classList.contains('pmd-timer-open')).toBe(true);
    document.getElementById('comments-column')!.hidden = false;
    document.getElementById('timer-panel')!.hidden = true;
    await flush();
    expect(document.body.classList.contains('pmd-comments-open')).toBe(true);
    expect(document.body.classList.contains('pmd-timer-open')).toBe(false);
  });
});

describe('stylesheet', () => {
  it('has no body-level :has() rule keyed on [hidden]', () => {
    const css = readFileSync(resolve(__dirname, '../../src/editor/style.css'), 'utf8');
    // `body:has(... [hidden] ...)` / `html:has(... [hidden] ...)` invalidate the
    // whole document's style on every hidden write. Use a body class instead.
    const bad = css.split('\n').filter((l) => /^\s*(?::root[^{]*\s)?(?:html|body)[^{,]*:has\([^{]*\[hidden\]/.test(l));
    expect(bad).toEqual([]);
  });
});
