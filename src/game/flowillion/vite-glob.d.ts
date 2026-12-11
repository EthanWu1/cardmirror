/** Vite's `import.meta.glob` (tsconfig doesn't include vite/client; see
 *  src/editor/vite-worker.d.ts). Only the eager, default-import form is used. */
interface ImportMeta {
  glob<T = unknown>(pattern: string, options: { eager: true; import: 'default' }): Record<string, T>;
}
