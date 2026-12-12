#!/usr/bin/env node
/**
 * Release CI: write apps/desktop/card-pack.json (gitignored) from the
 * CARD_PACK_JSON secret, so installers built in CI carry the shared card
 * library link. The file exists only in CI's throwaway checkout; the
 * service build (build-file-index-service.cjs) bakes it into the bundle.
 * With the secret unset this does nothing (no built-in pack).
 */
const fs = require('node:fs');
const path = require('node:path');

const raw = (process.env.CARD_PACK_JSON || '').trim();
if (!raw) {
  console.log('[write-card-pack] CARD_PACK_JSON not set: no built-in card library link');
  process.exit(0);
}
let parsed;
try {
  parsed = JSON.parse(raw);
} catch (err) {
  console.error('[write-card-pack] CARD_PACK_JSON is not valid JSON');
  process.exit(1);
}
if (!parsed || typeof parsed.url !== 'string' || !parsed.url.trim()) {
  console.error('[write-card-pack] CARD_PACK_JSON has no "url"');
  process.exit(1);
}
// The sha256 is what stops a swapped Drive file from being installed.
if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sha256.trim())) {
  console.error('[write-card-pack] CARD_PACK_JSON needs "sha256" (the .card-pack.json written by Export has it)');
  process.exit(1);
}
const out = path.join(__dirname, '..', 'card-pack.json');
fs.writeFileSync(out, `${JSON.stringify(parsed, null, 2)}\n`);
console.log(`[write-card-pack] wrote ${out}`);
