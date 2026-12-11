/**
 * Dev-only harness for the Flowillion game screen (dev/flowillion.html).
 * Storage is in memory, so every load starts fresh:
 *   ?state=title    the title screen, how-to already seen
 *   ?state=howto    first play: the how-to
 *   ?state=play     today's game, third prompt (two answered)
 *   &typed=text     ...with this typed into the answer box
 *   ?state=verdict  two prompts in, the third just answered:
 *   &pick=vault     ...a Vault Find (default); also common, uncommon,
 *                   rare, deep, or miss for a wrong answer
 *   ?state=results  today's game finished, results showing
 *   &theme=light    light app theme instead of dark
 *   &timer=0        stop the clock (for screenshots mid-answer);
 *                   &timer=N sets an N-second clock instead
 */
import '../src/editor/style.css';
import { openFlowillion } from '../src/game/flowillion/flowillion-ui.js';
import { BANK } from '../src/game/flowillion/bank.js';
import { dailySet } from '../src/game/flowillion/daily.js';
import { scoreAnswer } from '../src/game/flowillion/scoring.js';
import { FlowStore, type KeyValue } from '../src/game/flowillion/store.js';
import type { Rarity } from '../src/game/flowillion/types.js';

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'light') document.documentElement.removeAttribute('data-theme');

const mem = new Map<string, string>();
const kv: KeyValue = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
const store = new FlowStore(kv);
const now = (): Date => new Date();
const state = params.get('state') ?? 'title';
const { day, prompts } = dailySet(BANK, now());

/** Record answers for the first prompts: a rarity, '' (timed out) or 'miss'. */
function playAhead(picks: readonly (Rarity | '' | 'miss')[]): void {
  picks.forEach((want, i) => {
    const prompt = prompts[i]!;
    const ans = prompt.answers.find((a) => a.rarity === want);
    const guess = want === 'miss' ? 'something wrong' : (ans?.text ?? '');
    store.record(day, i, scoreAnswer(prompt, guess, { timedOut: want === '' }), prompts.length);
  });
}

if (state !== 'howto') store.markHowToSeen();
if (state === 'results') playAhead(['common', 'vault', '', 'uncommon', 'deep', 'rare', 'miss']);
if (state === 'verdict' || state === 'play') playAhead(['uncommon', 'rare']);

openFlowillion({
  store,
  now,
  timeLimitMs: params.get('timer') === '0' ? 60 * 60 * 1000 : Number(params.get('timer')) > 0 ? Number(params.get('timer')) * 1000 : undefined,
  copy: async (t) => {
    console.log(t);
    return true;
  },
});

const click = (label: string): void =>
  [...document.querySelectorAll<HTMLButtonElement>('.pmd-flow-dialog button')].find((b) => b.textContent === label)?.click();
if (state === 'howto' || state === 'play' || state === 'verdict') click('Play today');
const typed = params.get('typed');
if (state === 'play' && typed) {
  setTimeout(() => {
    document.querySelector<HTMLInputElement>('.pmd-flow-input')!.value = typed;
  }, 10);
}
if (state === 'verdict') {
  const pick = params.get('pick') ?? 'vault';
  const input = document.querySelector<HTMLInputElement>('.pmd-flow-input')!;
  input.value = pick === 'miss' ? 'the wrong thing' : (prompts[2]!.answers.find((a) => a.rarity === pick)?.text ?? '');
  document.querySelector<HTMLFormElement>('.pmd-flow-form')!.requestSubmit();
}
