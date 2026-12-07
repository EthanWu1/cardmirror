/**
 * Pinned embedding models for Meaning search. Every file is fetched from a
 * fixed Hugging Face COMMIT (never a branch) and must match its sha256
 * before it is used; a mismatch deletes the download.
 *
 * Installed under <userData>/semantic-models/<id>@<rev>/.
 */

import * as path from 'node:path';

export interface SemanticModelFile {
  /** Name on disk inside the model folder. */
  name: string;
  url: string;
  sha256: string;
  bytes: number;
}

export interface SemanticModelSpec {
  id: string;
  rev: string;
  /** Output width (hidden size). */
  dim: number;
  /** Max tokens per input, [CLS] and [SEP] included. */
  maxTokens: number;
  model: SemanticModelFile;
  vocab: SemanticModelFile;
  licence: string;
}

const HF = 'https://huggingface.co';

/** sentence-transformers/all-MiniLM-L6-v2, ONNX export with int8 dynamic
 *  quantization by Xenova (Apache-2.0). Mean pooling + L2 normalization. */
export const MINILM_L6_V2: SemanticModelSpec = (() => {
  const repo = 'Xenova/all-MiniLM-L6-v2';
  const rev = '751bff37182d3f1213fa05d7196b954e230abad9';
  return {
    id: 'all-MiniLM-L6-v2',
    rev,
    dim: 384,
    maxTokens: 128,
    model: {
      name: 'model_quantized.onnx',
      url: `${HF}/${repo}/resolve/${rev}/onnx/model_quantized.onnx`,
      sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
      bytes: 22_972_370,
    },
    vocab: {
      name: 'vocab.txt',
      url: `${HF}/${repo}/resolve/${rev}/vocab.txt`,
      sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3',
      bytes: 231_508,
    },
    licence: 'Apache-2.0',
  };
})();

export const DEFAULT_SEMANTIC_MODEL = MINILM_L6_V2;

/** `<id>@<rev>`: the folder name, and the key vectors are stored under. */
export const modelKey = (spec: SemanticModelSpec): string => `${spec.id}@${spec.rev}`;

export const modelDir = (dataDir: string, spec: SemanticModelSpec): string =>
  path.join(dataDir, 'semantic-models', modelKey(spec));

/** Development copy (gitignored) used by model-backed tests. */
export const devModelDir = (repoRoot: string, spec: SemanticModelSpec): string =>
  path.join(repoRoot, '.semantic-models', modelKey(spec));
