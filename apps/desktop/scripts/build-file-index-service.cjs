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

// The evidence index service (utilityProcess entry, Search Evidence) and
// its worker_threads parse worker. The worker is listed in asarUnpack:
// a worker thread cannot load its script from inside app.asar.
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'evidence-index', 'service.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'evidence-index-service.cjs'),
  logLevel: 'warning',
});
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'evidence-index', 'parse-worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'evidence-parse-worker.cjs'),
  logLevel: 'warning',
});

// The card library service (utilityProcess entry) and its worker_threads
// card reader. The worker is listed in asarUnpack, like the evidence one.
// The shared library pack link (apps/desktop/card-pack.json, gitignored)
// is baked into the service bundle only; nothing is written to src/, so
// the link never lands in git. No file, or no url: no built-in pack.
function cardPackDefine() {
  const file = path.join(__dirname, '..', 'card-pack.json');
  let pack = null;
  try {
    const raw = require('fs').readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
      // Without the sha256 a swapped Drive file would be accepted.
      if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sha256.trim())) {
        throw new Error('card-pack.json needs "sha256" (the .card-pack.json written by Export has it)');
      }
      pack = {
        url: parsed.url.trim(),
        sizeBytes: Number(parsed.sizeBytes) || 0,
        cards: Number(parsed.cards) || 0,
        sha256: typeof parsed.sha256 === 'string' ? parsed.sha256.trim() : '',
      };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw new Error(`card-pack.json could not be read: ${err.message}`);
  }
  console.log(`[build-service] card library pack link: ${pack ? 'built in' : 'none'}`);
  // Main reads this (no link in it) to know, without starting the
  // service, whether to offer the pack at first run.
  const info = path.join(__dirname, '..', 'dist', 'card-pack-info.json');
  require('fs').mkdirSync(path.dirname(info), { recursive: true });
  require('fs').writeFileSync(info, JSON.stringify(pack ? { sizeBytes: pack.sizeBytes, cards: pack.cards } : null));
  return { __CM_CARD_PACK__: JSON.stringify(pack) };
}
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'card-library', 'service.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'card-library-service.cjs'),
  define: cardPackDefine(),
  logLevel: 'warning',
});
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'card-library', 'card-worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(__dirname, '..', 'dist', 'card-library-worker.cjs'),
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

// Meaning search (evidence index service): the embed worker (onnxruntime-
// web, bundled) and the top-k search worker, plus the runtime's WASM and
// its threaded .mjs glue, all in dist/semantic/ — listed in asarUnpack,
// because worker threads cannot load from inside app.asar. Only the
// SIMD+threads build is shipped (~15 MB); the package's other variants
// (WebGPU / JSEP / JSPI / asyncify) stay out of the app.
const fs = require('fs');
const semanticOut = path.join(__dirname, '..', 'dist', 'semantic');
fs.mkdirSync(semanticOut, { recursive: true });
for (const name of ['embed-worker', 'search-worker']) {
  buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'evidence-index', 'semantic', `${name}.ts`)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: path.join(semanticOut, `${name}.cjs`),
    // onnxruntime-web's node build is ESM and reads import.meta.url (to
    // find its own files); a CJS bundle has none, so supply this file's.
    banner: { js: "const __cmImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
    define: { 'import.meta.url': '__cmImportMetaUrl' },
    logLevel: 'warning',
  });
}
// The card library's "for my argument" NLI worker: onnxruntime-web too, so
// it lives in dist/semantic/ beside the same wasm (asarUnpack dist/semantic/**).
buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'card-library', 'stance', 'stance-worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(semanticOut, 'stance-worker.cjs'),
  banner: { js: "const __cmImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__cmImportMetaUrl' },
  logLevel: 'warning',
});
const ortDist = path.dirname(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
for (const file of ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']) {
  fs.copyFileSync(path.join(ortDist, file), path.join(semanticOut, file));
}
