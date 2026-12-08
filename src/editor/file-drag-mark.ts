/**
 * The CardMirror mark in the status bar's bottom-right corner: a drag
 * handle for the focused document's file. Drag it into Slack, Mail,
 * Teams, Finder or Explorer and the OS receives the saved file — the
 * cross-platform counterpart of the macOS title-bar proxy icon (which
 * Windows and Linux lack). A click reveals the file in the file manager.
 *
 * Desktop only: the web build has no file paths, so the mark stays
 * hidden there (and on a packaged shell too old to start a native drag).
 * Dimmed while the focused doc has no file on disk — untitled, a
 * recovered draft, the home screen — because what travels is the file
 * as saved.
 *
 * The drag itself is Electron's `webContents.startDrag`, which must be
 * triggered from the renderer's own `dragstart` (see `host:drag-file-out`
 * in main.ts); the mark image doubles as the drag icon (Windows insists
 * on one).
 */

/** The app icon (apps/desktop/build/icon-source.svg, tight crop) at
 *  48px: the status-bar glyph and the drag icon. */
export const FILE_MARK_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAIzElEQVR4nOxaW4glRxn+/+rLmXOZ7CVZWReyiihZfPBJSGKS1fUyi8EFwSv7Jsqi5sVAxCfRYMgKSgQf1JAnn0TzEgiKObOZGXYN4ppozAYiXrISiWbdrDo7tzPnnK4/f926qrr7zJyZDSQLqaFOV1dVV/3ff6/uEXCdFwHXebnuAaTwOpTjX1t7O8LwOEq8tZByL0l8GQpamH94/6/U+B2PDD6WCroLUjxIApZFmj69QYOl353sXYJrLAi7LJ/4xtU7ocA5IpojCbeSlEAEIKX6IX1t7UmeLd4zs7pBdAQEAip2JaoKs3NKz0AqFkVCiwsn8vOwizI1gLu/vnowy5I5pnJOKqILeUARrAmX6ko8xIQXqpMgnxXwjqOzIBOgi5eK5cFYjrW8ldImqIGgEBaQ7nsVElrivsVxJ1k8dxQvT0PXlgA+/e3RB5idc0wjc1nergjUhEpLuOU4uarGC3M9fEcPujemIHmHtSGNXvzPaFlJQYFARbAiXoHR92jawgDTfQJ+T4hLaS4W5u/Ep3cE4LMPjO5jIu8lkodClTAcjwmuj0voMOGHb+sB6zuQ3eXiq+PltU050lKwBJcSSA3xCph6BlMLKClBvSJS+PGTtyU/qtJa80KfOz3+BV++x0sdUjtjiRMb0WLDb+9tmX+KzLzZFua6h1D3lWupNvl9VBukWxvtGmz8hPd/+Dw9siWAz58ePcSc/YxWhWmrU51AOkp1FN1Sgunnn+6MyIzOubmgf0jXWKpmHsT3hX72k8fOF/c3Ajh5evAuvr0XAo779gRdI6xIAiDvCGjdkBjdIc/JmRTTPNHaH6wu+CrAz6rK0kjMrWP7vnr0At1cA1BgdsKgBY3YIY85Dpal5qIapsuOc1tz3407Zipb4dpTUpCG+2bcSAAKt6ftl05S5UYlXaqmYzheA8A4bwEIkfrfqSXCpXcgi3UcvI53tR1MkgBUJNBkc7a/gHe7njISsxeRTRynkuNVnQ/vva53QgmgHROGg50cs5LDmhapr6gmFEpbbL+eoyoau9diVIQ7zpCEqgQE4vPQyIutQgVGsukx8dqnV8fJ7QHYayeZsZ1gLLAVIIz5X/FSerwQf64BoPFoHgJOVmup+xBz3EuJPc3+FEIdp1Cvbe1kkENpX17FIVinXFP6fvIGpeLCUg3Az78583eecCHkaMjJUCKTZNK9KavNrs1Rhqz6ZXM8mCQZtN4IWVPOvB9fqgFQRRI+UbMBWdF32RwDshmEvJtoBrkUw0VnsH5fxYVMALtT5iH5eGDSEqnXA5eqaFDG//t4wLdFsRTSHAFg1H2HufrbVEJZ9G7Kawt6/fSrqr5uS2TxOlt7I9/Lz8t0EZr2UOXRb2XzjH4t8jwQxAOAIB6EbfY++1LdJ4lslDXq6vyFU19V2zm708Cva+6DLO2E3BrS256N4KsLH8SzEwFonOikEOK2v+TbEbfQBDCto4ANnPSbqftOCzNDVKjzItb5xhUg4r5bMypShnYAkf5Nyoc6ezPP5Sg3gkDPbW6kOQvYaYncicXMsxIoArsDo/8mUqvnYv1vBJDIoh/64Ek+KWwp7mMQE7BhbrWvq6QQePyaXBuy1mKUbS+BRx9oX2Ru/Mm6AWjKhbxvN+3O3lSPyyifAW8HQXXufCbleFDmPFBmp0EQifcBuHD2OP5zWwC29GFiiX1T3ubss5tYjtVjBE5YoZWKJE9VdhpyWpi8Q5pZpWT02rTYRE0jAHJ2IOOcqFH/2fuUpzNVZaz7UvpzAVT62rnI4j1CbxRLPSnS6QE89mD7Sca+EutnMy97+zLvMygcqWxSGVNz25xW+BzHeKIyHgQ5EANZOfNx/A1MC8AsQP1qrhNyhayNOP2Hio6HXJf2CtLHA/VMOxOZ8/FlPHDeSLp4QAwiWZhE5kQAstEOYll02X0Ky72ynyqeiGLJqHvh52MnV+50ixyI/6gYL8FOASQw7Mccr8eDzp7EnrZ8lC31vOJ9ygpURmgVM2YyzHzO4yQrozPxpsgXdwzgse/u+weH2D/6nnoEVvrv2lX9F9U+qq+ipNfOzCkttrfgnEzw3G9P8KvKnQLQRbIaRR4hzD4TyFpJo4+XFRsA6fMin+OYvIlfASVZIqLstHRlSgKIC1uRuM3baSrtoBoze3vMaRStjkc6D9AYD+p9ZkUd1KI5AhxpfP5dgt0CePz7swvM8atN/r99Q1pKo8w6pT3KBnmP0+vwfKAFY21APavsQM8r3PrWG0laXvxU9tSuARgW4BNN/JvpJn5KOJ0a4gF5CcZexpSW0C8ToZ4D4UTjnR6AlP3Gs3Gg80H6EtkDEHiul94reC6IDSasxDmQRLp2AEMG4O88r4cbRTSvKes092FmG89zkhoVVBjJxPGgWJns/6cGcOaH+19if/yH6hnh6pVh4FXinKfkrLQnNCe1YJ4MbGd9QJvhO1Ar0Wef+mL3X9cMQBW0dhBy9/+XNmFzrdg253GnsGi9oI+5P14dyEE9j022dJ/RntsWSf0oFoDR55f/ugrDgXRHhzL6ujymjAf2bBDGCc3sMRSXl8crpX2Bm6cGt3afriBMWebu+e8VJmR/9ctMwm/ibjzchr0HZ5wTMTRopUZ9taptYpoVyeqGHPxvvVgvlK3aDxzmgwYPJ+LK0hdaR6aha+qvlFLKHzAl33FvDMiycTSU8O+/rMArXNucWnT35XzEzCHtJMYSyYBShrrBX2jWhzRcHxYj4tirX0MqYAWWc82rRfrJtHRNLQFVPvrlK79kwu+ufmLy91C2MwbQPdB6AWfz4VDg4c0xFS7ANnxCMh/9GBBLaP7cqfbJaWnaEQBVPnLq8sP8JfIUBd/EXFTlxovc5tOc7A830v4zjx9aV8/c/hC1xdX1YwLoGKX4IUzonUZVsArip2e/0rlvJ/TsGIAG8aVL7ysKVB9EbmGxF0z08zQezp/72c3PTfP8XQ9uvhfF+BhkeISJVuT/jbLk12fvab0AOyy7AvBmKm/9s8cbXV4DAAD//0TL42IAAAAGSURBVAMAczQy1m5KCsAAAAAASUVORK5CYII=';

export interface FileDragHost {
  /** False on a packaged shell whose preload predates the drag surface. */
  canDragFileOut(): boolean;
  dragFileOut(path: string, iconDataUrl: string): void;
  showItemInFolder?(path: string): Promise<void>;
}

export interface FileDragMarkState {
  hidden: boolean;
  /** Shown but dimmed and inert: no file on disk to hand out. */
  inert: boolean;
  title: string;
}

export const DRAG_TITLE = 'Drag to share this file · Click to show it in its folder';
export const INERT_TITLE = 'Save the document to share its file from here';

/** Pure: what the mark should show for a host + the focused doc's handle
 *  (the absolute path on desktop; null when there is no file). */
export function fileDragMarkState(host: FileDragHost | null, handle: unknown): FileDragMarkState {
  if (!host || !host.canDragFileOut()) return { hidden: true, inert: true, title: '' };
  const path = typeof handle === 'string' && handle.length > 0 ? handle : null;
  return path
    ? { hidden: false, inert: false, title: DRAG_TITLE }
    : { hidden: false, inert: true, title: INERT_TITLE };
}

/** Wire the mark element. Returns the sync function the window-title
 *  path calls with the focused doc's handle on every identity change. */
export function installFileDragMark(
  el: HTMLElement,
  getHost: () => FileDragHost | null,
): (handle: unknown) => void {
  let currentPath: string | null = null;
  el.style.backgroundImage = `url("${FILE_MARK_DATA_URL}")`;
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    // Electron: cancel the DOM drag and start the native one from here.
    e.preventDefault();
    const host = getHost();
    if (!host || !currentPath) return;
    host.dragFileOut(currentPath, FILE_MARK_DATA_URL);
  });
  el.addEventListener('click', () => {
    const host = getHost();
    if (!host || !currentPath) return;
    void host.showItemInFolder?.(currentPath);
  });
  return (handle: unknown): void => {
    const state = fileDragMarkState(getHost(), handle);
    currentPath = state.hidden || state.inert ? null : (handle as string);
    el.hidden = state.hidden;
    if (state.inert) el.dataset['inert'] = 'true';
    else delete el.dataset['inert'];
    el.title = state.title;
    el.setAttribute('aria-label', state.title || 'CardMirror');
    el.setAttribute('aria-disabled', state.inert ? 'true' : 'false');
  };
}
