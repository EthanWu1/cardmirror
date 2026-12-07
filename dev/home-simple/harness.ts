/**
 * Dev-only harness: mounts the home screen with made-up sample data (fake
 * file names, recents, a workspace) so the design can be checked in a
 * browser without real user files.
 *
 *   /dev/home-simple/?theme=dark   dark theme
 *   /dev/home-simple/?empty=1      first launch: no recents, no workspace
 *   /dev/home-simple/?q=states     typed-search state
 *   /dev/home-simple/?back=1       opened over a document (Back shows)
 */

import { homeScreen } from '../../src/editor/home-screen.js';
import { settings } from '../../src/editor/settings.js';

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'dark') document.documentElement.dataset['theme'] = 'dark';
const empty = params.get('empty') === '1';

const now = Date.now();
const min = 60e3;
const hr = 60 * min;
const day = 24 * hr;
const root = 'C:\\Debate\\2026-27';

localStorage.clear();
if (!empty) {
  localStorage.setItem(
    'pmd-recent-files',
    JSON.stringify([
      { handle: `${root}\\Aff\\1AC - Fusion Energy.docx`, filename: '1AC - Fusion Energy.docx', format: 'docx', lastOpenedAt: now - 6 * min },
      { handle: `${root}\\Neg\\Cap K.cmir`, filename: 'Cap K.cmir', format: 'cmir', lastOpenedAt: now - 2 * hr, pinned: true },
      { handle: 'C:\\Debate\\Flows\\R4 Neg vs Westwood.cmflow', filename: 'R4 Neg vs Westwood.cmflow', format: 'cmflow', lastOpenedAt: now - 40 * min },
      { handle: `${root}\\Neg\\States CP.cmir`, filename: 'States CP.cmir', format: 'cmir', lastOpenedAt: now - 3 * hr },
      { handle: `${root}\\Aff\\2AC Frontlines.cmir`, filename: '2AC Frontlines.cmir', format: 'cmir', lastOpenedAt: now - 5 * hr },
      { handle: `${root}\\Neg\\Politics DA.docx`, filename: 'Politics DA.docx', format: 'docx', lastOpenedAt: now - day - 2 * hr },
      { handle: `${root}\\Speech\\Speech 1NC R4.cmir`, filename: 'Speech 1NC R4.cmir', format: 'cmir', lastOpenedAt: now - 2 * day },
    ]),
  );
  settings.set('lastWorkspaceEnabled', true);
  localStorage.setItem(
    'pmd-last-workspace',
    JSON.stringify({
      savedAt: now - 2 * hr,
      mode: 'panes',
      pinned: false,
      excluded: [],
      docs: [
        { path: `${root}\\Aff\\1AC - Fusion Energy.docx`, filename: '1AC - Fusion Energy.docx', format: 'docx', slot: 'slot1' },
        { path: `${root}\\Aff\\2AC Frontlines.cmir`, filename: '2AC Frontlines.cmir', format: 'cmir', slot: 'slot2' },
        { path: `${root}\\Neg\\Politics DA.docx`, filename: 'Politics DA.docx', format: 'docx', slot: 'slot2' },
        { path: `${root}\\Speech\\Speech 2AC R5.cmir`, filename: 'Speech 2AC R5.cmir', format: 'cmir', slot: 'slot3' },
      ],
    }),
  );
}

const folderFiles = [
  `Neg\\States CP.cmir`,
  `Neg\\States CP - Uniformity.cmir`,
  `Neg\\Topicality - States.docx`,
  `Aff\\AT States CP.docx`,
  `Aff\\1AC - Fusion Energy.docx`,
  `Neg\\Cap K.cmir`,
].map((rel, i) => ({ path: `${root}\\${rel}`, relPath: rel, mtimeMs: 10 - i }));

homeScreen.mount(document.body, {
  newDoc: () => console.log('newDoc'),
  newSpeechDoc: () => console.log('newSpeechDoc'),
  newFlow: () => console.log('newFlow'),
  open: () => console.log('open'),
  openRecent: (r) => console.log('openRecent', r.filename),
  manageQuickCards: () => console.log('quick cards'),
  reopenWorkspace: () => console.log('reopen workspace'),
  openFilePath: (p) => console.log('open', p),
  searchFiles: async (q) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return folderFiles.filter((f) => words.every((w) => f.relPath.toLowerCase().includes(w)));
  },
  openSettings: () => console.log('settings'),
  bulkConvert: () => console.log('convert'),
});
homeScreen.show({ canReturnToDoc: params.get('back') === '1' });

const q = params.get('q');
if (q) {
  const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
  input.focus();
  input.value = q;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
