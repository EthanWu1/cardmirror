/**
 * Download the pinned model files into <userData>/semantic-models/<id>@<rev>/
 * with sha256 verification. Resumable: bytes land in `<name>.part`; a
 * later attempt asks for the rest with a Range request (a server that
 * ignores it sends the whole file and the part restarts). A finished file
 * is hashed before it is renamed into place; a mismatch deletes it.
 *
 * `fetch` is injected (the service passes the global one; tests a fake).
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { modelDir, type SemanticModelFile, type SemanticModelSpec } from './model-spec.js';

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  status: number;
  ok: boolean;
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null;
}>;

export interface DownloadProgress {
  received: number;
  total: number;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return -1;
  }
}

async function* chunks(body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  if (Symbol.asyncIterator in body) {
    yield* body as AsyncIterable<Uint8Array>;
    return;
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** A download that delivers nothing for this long is abandoned (it
 *  resumes from its .part next time). */
export const STALL_TIMEOUT_MS = 30_000;

async function stampOf(file: string, sha: string): Promise<string> {
  const st = await fsp.stat(file);
  return `${sha} ${st.size} ${Math.round(st.mtimeMs)}`;
}

/** Is this file present and verified? A `.ok` stamp (hash + size +
 *  mtime) saves re-hashing 23 MB on every start; a file changed since it
 *  was verified is hashed again. */
async function verified(dir: string, f: SemanticModelFile): Promise<boolean> {
  const file = path.join(dir, f.name);
  if ((await sizeOf(file)) !== f.bytes) return false;
  try {
    if ((await fsp.readFile(`${file}.ok`, 'utf8')).trim() === (await stampOf(file, f.sha256))) return true;
  } catch {
    /* no stamp: hash it */
  }
  if ((await sha256File(file)) !== f.sha256) return false;
  await fsp.writeFile(`${file}.ok`, await stampOf(file, f.sha256)).catch(() => {});
  return true;
}

async function fetchFile(
  dir: string,
  f: SemanticModelFile,
  fetchImpl: FetchLike,
  onBytes: (n: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const part = path.join(dir, `${f.name}.part`);
  let have = Math.max(0, await sizeOf(part));
  if (have > f.bytes) {
    await fsp.rm(part, { force: true });
    have = 0;
  }
  if (have < f.bytes) {
    const headers: Record<string, string> = have > 0 ? { Range: `bytes=${have}-` } : {};
    // Our own controller: the caller's cancel, or a stall, aborts the fetch.
    const ctl = new AbortController();
    const onAbort = (): void => ctl.abort();
    signal?.addEventListener('abort', onAbort);
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStall = (): void => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        ctl.abort();
      }, STALL_TIMEOUT_MS);
    };
    armStall();
    try {
      const res = await fetchImpl(f.url, { headers, signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);
      if (have > 0 && res.status !== 206) have = 0; // Range ignored: start over
      onBytes(have);
      const out = await fsp.open(part, have > 0 ? 'a' : 'w');
      try {
        for await (const chunk of chunks(res.body)) {
          if (stalled) throw new Error('download stalled');
          if (signal?.aborted) throw new Error('download cancelled');
          armStall();
          await out.write(chunk);
          have += chunk.byteLength;
          if (have > f.bytes) throw new Error('download larger than expected');
          onBytes(have);
        }
      } finally {
        await out.close();
      }
    } catch (err) {
      throw stalled ? new Error('download stalled (no data for 30 s)') : err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  if (have !== f.bytes) throw new Error('download incomplete');
  const sum = await sha256File(part);
  if (sum !== f.sha256) {
    await fsp.rm(part, { force: true });
    throw new Error('download failed verification (sha256 mismatch)');
  }
  const final = path.join(dir, f.name);
  await fsp.rm(final, { force: true });
  await fsp.rename(part, final);
  await fsp.writeFile(`${final}.ok`, await stampOf(final, f.sha256)).catch(() => {});
}

/** Is the model fully installed (and verified)? */
export async function modelInstalled(dataDir: string, spec: SemanticModelSpec): Promise<boolean> {
  const dir = modelDir(dataDir, spec);
  return (await verified(dir, spec.vocab)) && (await verified(dir, spec.model));
}

/** Make sure the model is installed; downloads what is missing. Resolves
 *  to the model folder. */
export async function ensureModel(
  dataDir: string,
  spec: SemanticModelSpec,
  fetchImpl: FetchLike,
  onProgress: (p: DownloadProgress) => void = () => {},
  signal?: AbortSignal,
): Promise<string> {
  const dir = modelDir(dataDir, spec);
  await fsp.mkdir(dir, { recursive: true });
  const files = [spec.vocab, spec.model];
  const total = files.reduce((a, f) => a + f.bytes, 0);
  const done = new Map<string, number>();
  const report = (): void => onProgress({ received: [...done.values()].reduce((a, b) => a + b, 0), total });
  for (const f of files) {
    if (await verified(dir, f)) {
      done.set(f.name, f.bytes);
      report();
      continue;
    }
    await fetchFile(
      dir,
      f,
      fetchImpl,
      (n) => {
        done.set(f.name, n);
        report();
      },
      signal,
    );
    done.set(f.name, f.bytes);
    report();
  }
  return dir;
}
