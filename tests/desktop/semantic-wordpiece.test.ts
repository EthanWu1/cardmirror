/**
 * WordPiece tokenizer parity: ids must equal the reference (Rust
 * `tokenizers`, the model's own tokenizer.json) for every fixture case.
 *
 * The fixture carries the exact vocab subset its cases can reach (every
 * substring of every word that the full vocab holds), so greedy longest
 * match over it equals the full-vocab result and the test needs no model
 * download. When the full vocab is present locally (.semantic-models/),
 * the same cases run against it too.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  encodeForModel,
  normalizeBert,
  parseVocab,
  preTokenize,
  vocabFromMap,
} from '../../apps/desktop/src/evidence-index/semantic/wordpiece.js';
import { DEFAULT_SEMANTIC_MODEL, devModelDir } from '../../apps/desktop/src/evidence-index/semantic/model-spec.js';

interface Fixture {
  cases: Array<{ text: string; ids: number[] }>;
  vocab: Record<string, number>;
}

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'semantic-wordpiece-ref.json'), 'utf8'),
) as Fixture;

describe('WordPiece tokenizer', () => {
  const vocab = vocabFromMap(new Map(Object.entries(fixture.vocab)));

  it('matches the reference ids on every fixture case', () => {
    for (const c of fixture.cases) {
      expect(encodeForModel(c.text, vocab, 128), JSON.stringify(c.text)).toEqual(c.ids);
    }
  });

  it('truncates to 128 with [SEP] last', () => {
    const long = fixture.cases.find((c) => c.ids.length === 128)!;
    expect(long).toBeTruthy();
    const ids = encodeForModel(long.text, vocab, 128);
    expect(ids.length).toBe(128);
    expect(ids[127]).toBe(vocab.sep);
  });

  it('normalizes: lowercase, accents stripped, controls dropped, CJK isolated', () => {
    expect(normalizeBert('Café\u0000X')).toBe('cafex');
    expect(normalizeBert('a\tb')).toBe('a b');
    expect(preTokenize(normalizeBert('中国'))).toEqual(['中', '国']);
    expect(preTokenize("don't $5")).toEqual(['don', "'", 't', '$', '5']);
  });

  const full = path.join(devModelDir(path.join(__dirname, '..', '..'), DEFAULT_SEMANTIC_MODEL), 'vocab.txt');
  it.skipIf(!fs.existsSync(full))('matches the reference with the full vocab', () => {
    const v = parseVocab(fs.readFileSync(full, 'utf8'));
    expect(v.ids.size).toBe(30522);
    for (const c of fixture.cases) expect(encodeForModel(c.text, v, 128)).toEqual(c.ids);
  });
});
