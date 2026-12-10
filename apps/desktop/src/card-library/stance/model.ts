/**
 * The pinned NLI model for the card library's "for my argument" filter:
 * cross-encoder/nli-deberta-v3-xsmall (Apache-2.0), ONNX export with int8
 * dynamic quantization by Xenova. Fetched from a fixed Hugging Face COMMIT
 * and checked against its sha256 (the model's is the LFS object id the
 * Hub lists for that commit; tokenizer.json's was computed from the file
 * at that commit). Installed under <userData>/semantic-models/<id>@<rev>/
 * by the same verified downloader Meaning search uses.
 *
 * Labels (config.json id2label): 0 contradiction, 1 entailment, 2 neutral.
 */

import type { SemanticModelSpec } from '../../evidence-index/semantic/model-spec.js';

const HF = 'https://huggingface.co';

export const NLI_LABELS = { contradiction: 0, entailment: 1, neutral: 2 } as const;

export const NLI_DEBERTA_V3_XSMALL: SemanticModelSpec = (() => {
  const repo = 'Xenova/nli-deberta-v3-xsmall';
  const rev = '2a4f614a701367a02d51389039afc998faeda637';
  return {
    id: 'nli-deberta-v3-xsmall',
    rev,
    // Not an embedding model: dim is the label count.
    dim: 3,
    maxTokens: 128,
    model: {
      name: 'model_quantized.onnx',
      url: `${HF}/${repo}/resolve/${rev}/onnx/model_quantized.onnx`,
      sha256: '3fac2500c45c75af42c7711de0d1b93d59577456100208be0dc1f9e8811946b6',
      bytes: 87_246_587,
    },
    vocab: {
      name: 'tokenizer.json',
      url: `${HF}/${repo}/resolve/${rev}/tokenizer.json`,
      sha256: 'a86f883318afa11c8c10466f1bf4efaeb6ded28a52cbe57217a8fa0d0a2a87df',
      bytes: 8_656_551,
    },
    licence: 'Apache-2.0',
  };
})();

export const STANCE_MODEL = NLI_DEBERTA_V3_XSMALL;

/** Download size, for the button ("~N MB"). */
export const STANCE_MODEL_BYTES = STANCE_MODEL.model.bytes + STANCE_MODEL.vocab.bytes;
