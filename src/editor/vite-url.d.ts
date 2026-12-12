/** Vite `?url` import shim (see vite-worker.d.ts for why vite/client types
 *  are not included): the asset's served URL as a string. */
declare module '*?url' {
  const url: string;
  export default url;
}
