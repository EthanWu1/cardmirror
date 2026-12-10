// Builds the "Cut to CardMirror" extension into apps/extension/dist with the
// esbuild already installed for the repo (no new dependency), then checks
// that every file the manifest names is there. Takes no arguments.
import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'dist');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: ['background', 'content', 'panel'].map((n) => join(here, 'src', `${n}.ts`)),
  outdir: out,
  bundle: true,
  format: 'iife',
  target: 'chrome110',
  platform: 'browser',
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
});

for (const f of readdirSync(join(here, 'static'))) copyFileSync(join(here, 'static', f), join(out, f));

// The manifest must parse and name only files that exist.
const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
const referenced = [manifest.background?.service_worker, manifest.side_panel?.default_path].filter(Boolean);
const html = readFileSync(join(out, manifest.side_panel.default_path), 'utf8');
for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) referenced.push(m[1]);
referenced.push('content.js');
const missing = referenced.filter((f) => !existsSync(join(out, f)));
if (missing.length) {
  console.error(`Missing files named by the manifest: ${missing.join(', ')}`);
  process.exit(1);
}
if (manifest.manifest_version !== 3) {
  console.error('manifest_version must be 3');
  process.exit(1);
}
console.log(`Built ${out} (${readdirSync(out).length} files; manifest OK)`);
