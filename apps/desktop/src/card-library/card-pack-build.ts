/**
 * The shared card library pack link, baked in at build time.
 *
 * The owner keeps the link in apps/desktop/card-pack.json (gitignored;
 * see card-pack.example.json):
 *   { "url": "<Google Drive share link>", "sizeBytes": n, "cards": n, "sha256": "..." }
 * scripts/build-file-index-service.cjs reads that file (or, in CI, the
 * CARD_PACK_JSON secret that the release workflow writes into it) and hands
 * it to esbuild as `__CM_CARD_PACK__` when bundling the card library
 * service. Nothing is written into the source tree, so the link never lands
 * in git. With no file, or no url, this is null: no prompt, no button.
 */

declare const __CM_CARD_PACK__: unknown;

export const BUILT_IN_CARD_PACK: unknown = typeof __CM_CARD_PACK__ !== 'undefined' ? __CM_CARD_PACK__ : null;
