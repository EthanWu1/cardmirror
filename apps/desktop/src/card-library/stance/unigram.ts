/**
 * A SentencePiece Unigram tokenizer read from a Hugging Face tokenizer.json
 * (the one nli-deberta-v3-xsmall ships): NFKC normalization, Metaspace
 * pre-tokenization ("▁" before each word), Viterbi segmentation by piece
 * score, unknown characters fused into one [UNK] (scored min - 10, as the
 * tokenizers library does). Pure: no file or runtime wiring.
 */

export interface UnigramTokenizer {
  /** Piece ids for `text` (no special tokens). */
  encode(text: string): number[];
  cls: number;
  sep: number;
  pad: number;
  unk: number;
}

interface TokenizerJson {
  model?: { type?: string; unk_id?: number; vocab?: Array<[string, number]> };
  added_tokens?: Array<{ id: number; content: string }>;
}

const UNK_PENALTY = 10;

export function parseUnigramTokenizer(json: string | TokenizerJson): UnigramTokenizer {
  const j = (typeof json === 'string' ? JSON.parse(json) : json) as TokenizerJson;
  const m = j.model;
  if (!m || m.type !== 'Unigram' || !Array.isArray(m.vocab)) throw new Error('not a Unigram tokenizer.json');
  const pieces = new Map<string, { id: number; score: number }>();
  let minScore = Infinity;
  let maxLen = 1;
  m.vocab.forEach(([piece, score], id) => {
    if (typeof piece !== 'string' || typeof score !== 'number') return;
    pieces.set(piece, { id, score });
    if (score < minScore) minScore = score;
    if (piece.length > maxLen) maxLen = piece.length;
  });
  const special = new Map((j.added_tokens ?? []).map((t) => [t.content, t.id]));
  const unk = m.unk_id ?? special.get('[UNK]') ?? 0;
  const unkScore = minScore - UNK_PENALTY;
  // Specials are never produced from text.
  for (const s of special.keys()) pieces.delete(s);
  maxLen = Math.min(maxLen, 64);

  function viterbi(word: string): number[] {
    const chars = Array.from(word);
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1).fill(-1);
    const tok = new Int32Array(n + 1).fill(-1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      let s = '';
      let matched = false;
      for (let l = 1; l <= maxLen && i + l <= n; l++) {
        s += chars[i + l - 1];
        const p = pieces.get(s);
        if (!p) continue;
        if (l === 1) matched = true;
        const v = best[i]! + p.score;
        if (v > best[i + l]!) {
          best[i + l] = v;
          from[i + l] = i;
          tok[i + l] = p.id;
        }
      }
      if (!matched) {
        const v = best[i]! + unkScore;
        if (v > best[i + 1]!) {
          best[i + 1] = v;
          from[i + 1] = i;
          tok[i + 1] = unk;
        }
      }
    }
    const out: number[] = [];
    for (let e = n; e > 0; e = from[e]!) {
      if (from[e]! < 0) return [unk];
      out.push(tok[e]!);
    }
    out.reverse();
    // Runs of unknowns become one.
    return out.filter((id, i) => !(id === unk && out[i - 1] === unk));
  }

  return {
    encode(text: string): number[] {
      const norm = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (!norm) return [];
      const ids: number[] = [];
      for (const w of norm.split(' ')) ids.push(...viterbi(`▁${w}`));
      return ids;
    },
    cls: special.get('[CLS]') ?? 1,
    sep: special.get('[SEP]') ?? 2,
    pad: special.get('[PAD]') ?? 0,
    unk,
  };
}

/** [CLS] premise [SEP] hypothesis [SEP], the premise cut to fit `max`. */
export function encodePair(tok: UnigramTokenizer, premise: string, hypothesis: string, max = 128): number[] {
  const h = tok.encode(hypothesis).slice(0, Math.floor(max / 2));
  const p = tok.encode(premise).slice(0, Math.max(1, max - h.length - 3));
  return [tok.cls, ...p, tok.sep, ...h, tok.sep];
}
