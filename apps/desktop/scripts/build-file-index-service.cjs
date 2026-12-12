/**
 * Bundle the file-index service (utilityProcess entry) with esbuild.
 *
 * A script rather than a CLI invocation because esbuild lives in the
 * ROOT node_modules (no workspace hoisting here) and its bin/ entry is
 * the native binary — `node <path>` can't run it, and .bin shims aren't
 * portable to the Windows release runner. Node's module resolution
 * walks up from here and finds the package either way.
 *
 * Bundled (not tsc-compiled) because the service imports the shared
 * matcher from src/editor/file-search.ts — outside the desktop
 * tsconfig's rootDir. Output lands in dist/, which electron-builder
 * already packages.
 */
const { buildSync } = require('esbuild');
const path = require('path');

buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'file-index-service.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'file-index-service.cjs'),
  logLevel: 'warning',
});

// The shared library pack link (apps/desktop/card-pack.json, gitignored)
// is baked into the service bundle only; nothing is written to src/, so
// the link never lands in git. No file, or no url: no built-in pack.
function cardPackDefine() {
  const fs = require('fs');
  const file = path.join(__dirname, '..', 'card-pack.json');
  let pack = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
      // Without the sha256 a swapped Drive file would be accepted.
      if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sha256.trim())) {
        throw new Error('card-pack.json needs "sha256" (the .card-pack.json written by Export has it)');
      }
      pack = {
        url: parsed.url.trim(),
        sizeBytes: Number(parsed.sizeBytes) || 0,
        cards: Number(parsed.cards) || 0,
        sha256: parsed.sha256.trim().toLowerCase(),
      };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw new Error(`card-pack.json could not be read: ${err.message}`);
  }
  console.log(`[build-service] card library pack link: ${pack ? 'built in' : 'none'}`);
  // Main reads this (no link in it) to know, without starting the
  // service, whether to offer the pack at first run.
  const info = path.join(__dirname, '..', 'dist', 'card-pack-info.json');
  fs.mkdirSync(path.dirname(info), { recursive: true });
  fs.writeFileSync(info, JSON.stringify(pack ? { sizeBytes: pack.sizeBytes, cards: pack.cards } : null));
  return { __CM_CARD_PACK__: JSON.stringify(pack) };
}

// The card library service (utilityProcess entry): reads the user's own
// Word files with the app's importer from src/, so it is bundled too.
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'card-library', 'service.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'card-library-service.cjs'),
  define: cardPackDefine(),
  logLevel: 'warning',
});

// The document host (utilityProcess entry): holds documents shown in
// more than one window. Bundled because it imports the editor's schema
// and document plugins from src/.
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'doc-host-main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'doc-host.cjs'),
  logLevel: 'warning',
});

// The learn-store owner (main-process side of the flashcard store) is
// bundled for the same reason: it imports the shared LearnStore from
// src/editor. main.ts `require`s the bundle at runtime.
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'learn-store-owner.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'learn-store-owner.cjs'),
  logLevel: 'warning',
});

// The voice recognizer worker: bundled because it imports the shared
// command vocabulary from src/editor/voice; the native runtime stays an
// external `require` resolved from the (asar-unpacked) node_modules.
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'voice', 'worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['sherpa-onnx-node'],
  outfile: path.join(__dirname, '..', 'dist', 'voice', 'worker.cjs'),
  logLevel: 'warning',
});
