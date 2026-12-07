/**
 * Model download: sha256-verified, resumable (Range), restart when the
 * server ignores Range, and a corrupt download is deleted, not used.
 * No network: a fake fetch serves in-memory bytes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bytes, fakeFetch, fakeSpec } from './_semantic-fixture.js';
import { ensureModel, modelInstalled } from '../../apps/desktop/src/evidence-index/semantic/download.js';
import { modelDir } from '../../apps/desktop/src/evidence-index/semantic/model-spec.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-semdl-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ensureModel', () => {
  it('downloads, verifies and reports progress; then is a no-op', async () => {
    const model = bytes(25_000, 1);
    const vocab = bytes(3_000, 2);
    const spec = fakeSpec(model, vocab);
    const log: string[] = [];
    const seen: number[] = [];
    const dir = await ensureModel(tmp, spec, fakeFetch({ [spec.model.url]: model, [spec.vocab.url]: vocab }, { log }), (p) =>
      seen.push(p.received),
    );
    expect(dir).toBe(modelDir(tmp, spec));
    expect(fs.readFileSync(path.join(dir, 'model.onnx'))).toEqual(Buffer.from(model));
    expect(seen[seen.length - 1]).toBe(28_000);
    expect(await modelInstalled(tmp, spec)).toBe(true);
    log.length = 0;
    await ensureModel(tmp, spec, fakeFetch({}, { log }));
    expect(log).toEqual([]); // nothing fetched the second time
  });

  it('resumes a broken download with a Range request', async () => {
    const model = bytes(25_000, 3);
    const vocab = bytes(500, 4);
    const spec = fakeSpec(model, vocab);
    const files = { [spec.model.url]: model, [spec.vocab.url]: vocab };
    await expect(ensureModel(tmp, spec, fakeFetch(files, { cutAfter: 10_000 }))).rejects.toThrow(/reset/);
    const part = path.join(modelDir(tmp, spec), 'model.onnx.part');
    expect(fs.statSync(part).size).toBe(10_000);
    const log: string[] = [];
    await ensureModel(tmp, spec, fakeFetch(files, { log }));
    expect(log).toEqual([`${spec.model.url} bytes=10000-`]);
    expect(await modelInstalled(tmp, spec)).toBe(true);
    expect(fs.existsSync(part)).toBe(false);
  });

  it('starts over when the server ignores Range', async () => {
    const model = bytes(8_000, 5);
    const vocab = bytes(500, 6);
    const spec = fakeSpec(model, vocab);
    const files = { [spec.model.url]: model, [spec.vocab.url]: vocab };
    await expect(ensureModel(tmp, spec, fakeFetch(files, { cutAfter: 3_000 }))).rejects.toThrow();
    await ensureModel(tmp, spec, fakeFetch(files, { ignoreRange: true }));
    expect(fs.readFileSync(path.join(modelDir(tmp, spec), 'model.onnx'))).toEqual(Buffer.from(model));
  });

  it('deletes a download whose sha256 does not match', async () => {
    const model = bytes(5_000, 7);
    const vocab = bytes(500, 8);
    const spec = fakeSpec(model, vocab);
    const tampered = Uint8Array.from(model);
    tampered[100] = tampered[100]! ^ 1;
    await expect(
      ensureModel(tmp, spec, fakeFetch({ [spec.model.url]: tampered, [spec.vocab.url]: vocab })),
    ).rejects.toThrow(/sha256/);
    const dir = modelDir(tmp, spec);
    expect(fs.existsSync(path.join(dir, 'model.onnx'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'model.onnx.part'))).toBe(false);
    expect(await modelInstalled(tmp, spec)).toBe(false);
  });

  it('fails cleanly on an HTTP error', async () => {
    const spec = fakeSpec(bytes(10, 1), bytes(10, 2));
    await expect(ensureModel(tmp, spec, fakeFetch({}))).rejects.toThrow(/HTTP 404/);
  });
});
