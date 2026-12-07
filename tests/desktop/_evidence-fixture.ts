/**
 * Deterministic evidence corpus for the evidence index tests and bench:
 * rows shaped like extractEvidenceRows output (tags, cites, bodies, ...),
 * with punctuation, curly quotes, repeated labels, and file-name / folder
 * words that only match through the secondary fields.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EvidenceRowKind, EvidenceSearchRow } from '../../src/editor/file-search.js';
import type { EvidenceCorpusFile } from '../../src/editor/evidence-index-protocol.js';

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

export const VOCAB = [
  'climate', 'change', 'warming', 'causes', 'extinction', 'nuclear', 'war', 'escalation',
  'economy', 'collapse', 'recession', 'u.s.', 'china', 'hegemony', 'decline', 'trade',
  'deterrence', 'fails', 'software', 'warrant', 'impact', 'outweighs', 'probability',
  'magnitude', 'timeframe', '(2019)', 'et', 'al.', 'professor', 'university', 'policy',
  'the', 'a', 'of', 'and', 'to', 'in', 'is', 'that', 'it', 'arms', 'race', 'disarm',
  'it’s', '“unprecedented”', 'growth', 'k-turn', 'cp', 'solves', 'net', 'benefit',
  'biodiversity', 'loss', 'ocean', 'acidification', 'pandemic', 'risk', 'ai', 'alignment',
];

const KINDS: EvidenceRowKind[] = ['tag', 'cite', 'body', 'body', 'body', 'analytic', 'undertag', 'paragraph', 'block'];
const DIRS = ['', 'Aff', 'Neg/Warming DA', 'Neg/Counterplans', 'Backfiles/2019'];

export interface FixtureFile {
  entry: EvidenceCorpusFile;
  rows: EvidenceSearchRow[];
}

/** A Zipf-distributed vocabulary (closer to real prose than VOCAB's
 *  uniform 60 words): common function words first, then the debate
 *  words, then 4,000 synthetic ones. */
const FUNCTION_WORDS = ['the', 'of', 'and', 'to', 'a', 'in', 'is', 'that', 'it', 'for', 'as', 'with', 'by', 'on', 'this', 'be', 'are', 'from', 'or', 'not'];
const ZIPF_VOCAB = (() => {
  const syll = ['ka', 'lo', 'mi', 'tre', 'sun', 'vor', 'el', 'dra', 'pin', 'qua', 'ret', 'nos', 'gal', 'bri', 'tex'];
  const r = rng(99);
  const extra: string[] = [];
  while (extra.length < 4000) {
    const n = 2 + Math.floor(r() * 3);
    let w = '';
    for (let i = 0; i < n; i++) w += syll[Math.floor(r() * syll.length)]!;
    extra.push(w);
  }
  return [...FUNCTION_WORDS, ...VOCAB.filter((w) => !FUNCTION_WORDS.includes(w)), ...extra];
})();
const ZIPF_CDF = (() => {
  const w = ZIPF_VOCAB.map((_x, i) => 1 / Math.pow(i + 1, 1.05));
  const total = w.reduce((a, b) => a + b, 0);
  let acc = 0;
  return w.map((x) => (acc += x / total));
})();

function zipfWord(r: () => number): string {
  const u = r();
  let lo = 0;
  let hi = ZIPF_CDF.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ZIPF_CDF[mid]! < u) lo = mid + 1;
    else hi = mid;
  }
  return ZIPF_VOCAB[lo]!;
}

let zipfMode = false;

function words(r: () => number, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(zipfMode ? zipfWord(r) : VOCAB[Math.floor(r() * VOCAB.length)]!);
  return out.join(' ');
}

/** Build `fileCount` files of about `rowsPerFile` rows each. */
export function makeCorpus(
  root: string,
  fileCount: number,
  rowsPerFile: number,
  seed = 7,
  bodyWords = 40,
  zipf = false,
): FixtureFile[] {
  zipfMode = zipf;
  const r = rng(seed);
  const files: FixtureFile[] = [];
  for (let f = 0; f < fileCount; f++) {
    const dir = DIRS[f % DIRS.length]!;
    const name = `${['Warming', 'Hegemony', 'Econ', 'Nukes', 'Kritik'][f % 5]} file ${f}`;
    const relPath = dir ? `${dir}/${name}.cmir` : `${name}.cmir`;
    const abs = path.join(root, ...relPath.split('/'));
    const mtimeMs = 1_700_000_000_000 + f * 1000;
    const rows: EvidenceSearchRow[] = [];
    let label = '';
    let pos = 1;
    for (let i = 0; i < rowsPerFile; i++) {
      const kind = KINDS[Math.floor(r() * KINDS.length)]!;
      const len = kind === 'body' || kind === 'paragraph' ? bodyWords : 3 + Math.floor(r() * 8);
      let text = words(r, len);
      if (r() < 0.05) text = text.toUpperCase();
      if (r() < 0.03) text = `  ${text}\t${words(r, 2)}  `; // irregular whitespace
      if (kind === 'tag' || kind === 'analytic' || kind === 'block') label = text.trim();
      const from = pos;
      const to = pos + text.length;
      pos = to + 2;
      rows.push({
        kind,
        filePath: abs,
        fileName: name,
        relPath,
        mtimeMs,
        label: label || text,
        text,
        snippet: '',
        anchor: { quote: text.slice(0, 40), prefix: '', suffix: '', approxPos: from },
        from,
        to,
      });
    }
    files.push({ entry: { path: abs, relPath, mtimeMs, size: 10 }, rows });
  }
  return files;
}

/** Write each fixture file to disk (content is irrelevant to the fake
 *  parser) and stamp its real mtime back into the entry and rows. */
export function writeCorpus(files: FixtureFile[]): void {
  for (const f of files) {
    fs.mkdirSync(path.dirname(f.entry.path), { recursive: true });
    fs.writeFileSync(f.entry.path, `x${f.entry.relPath}`);
    const t = new Date(f.entry.mtimeMs);
    fs.utimesSync(f.entry.path, t, t);
    const st = fs.statSync(f.entry.path);
    f.entry.mtimeMs = st.mtimeMs;
    f.entry.size = st.size;
    for (const row of f.rows) row.mtimeMs = st.mtimeMs;
  }
}
