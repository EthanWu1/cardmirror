/**
 * The big question bank: every data/flowillion-bank-xl/*.json file
 * (format and rules in that folder's SPEC.md, checked by validate.mjs),
 * bundled at build time and cleaned on load so one slip in the data
 * cannot break the game:
 *
 * - missing alias lists become empty;
 * - a prompt whose id or text repeats an earlier prompt is dropped;
 * - an alias (or a later answer) that would collide with another answer's
 *   key is dropped, so every typed key still names one answer;
 * - a prompt is dropped if it ends up without exactly one vault answer,
 *   without a common one, or with fewer than six answers.
 */

import { answerKeys, normalizeAnswer } from './match.js';
import { EVENTS, RARITIES, type Answer, type DebateEvent, type Prompt, type Rarity } from './types.js';

interface RawAnswer { text?: unknown; aliases?: unknown; rarity?: unknown }
interface RawPrompt { id?: unknown; event?: unknown; theme?: unknown; text?: unknown; answers?: unknown }
interface RawFile { prompts?: unknown }

const FILES = import.meta.glob<RawFile>('../../../data/flowillion-bank-xl/*.json', { eager: true, import: 'default' });

const isString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function cleanPrompt(raw: RawPrompt): Prompt | null {
  if (!isString(raw.id) || !isString(raw.text) || !isString(raw.theme)) return null;
  if (!(EVENTS as readonly unknown[]).includes(raw.event)) return null;
  if (!Array.isArray(raw.answers)) return null;
  const owner = new Map<string, Answer>();
  const answers: Answer[] = [];
  for (const a of raw.answers as RawAnswer[]) {
    if (!isString(a.text) || !(RARITIES as readonly unknown[]).includes(a.rarity)) continue;
    const text = a.text.trim();
    const textKey = normalizeAnswer(text);
    if (!textKey || owner.has(textKey)) continue;
    const aliases: string[] = [];
    const answer: Answer = { text, aliases, rarity: a.rarity as Rarity };
    owner.set(textKey, answer);
    for (const alias of Array.isArray(a.aliases) ? a.aliases : []) {
      if (!isString(alias)) continue;
      const k = normalizeAnswer(alias);
      if (!k || (owner.has(k) && owner.get(k) !== answer)) continue;
      owner.set(k, answer);
      aliases.push(alias.trim());
    }
    answers.push(answer);
  }
  // Double-check the final keys (normalizing can merge different spellings).
  const seen = new Map<string, Answer>();
  for (const answer of answers) {
    for (const k of answerKeys(answer)) {
      const o = seen.get(k);
      if (o && o !== answer) (answer.aliases as string[]).splice(0, answer.aliases.length, ...answer.aliases.filter((al) => normalizeAnswer(al) !== k));
      else seen.set(k, answer);
    }
  }
  if (answers.length < 6) return null;
  if (answers.filter((a) => a.rarity === 'vault').length !== 1) return null;
  if (!answers.some((a) => a.rarity === 'common')) return null;
  return { id: raw.id, event: raw.event as DebateEvent, theme: raw.theme, text: raw.text.trim(), answers };
}

/** The XL prompts that survive cleaning, skipping any whose id or text is
 *  already in `taken` (the hand-written event files win). */
export function loadXlPrompts(taken: readonly Prompt[]): Prompt[] {
  const ids = new Set(taken.map((p) => p.id));
  const texts = new Set(taken.map((p) => normalizeAnswer(p.text)));
  const out: Prompt[] = [];
  for (const path of Object.keys(FILES).sort()) {
    const file = FILES[path];
    for (const raw of Array.isArray(file?.prompts) ? (file.prompts as RawPrompt[]) : []) {
      const p = cleanPrompt(raw);
      if (!p || ids.has(p.id) || texts.has(normalizeAnswer(p.text))) continue;
      ids.add(p.id);
      texts.add(normalizeAnswer(p.text));
      out.push(p);
    }
  }
  return out;
}
