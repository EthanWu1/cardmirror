/**
 * Dev-only harness for the Flowillion dialog (dev/flowillion.html).
 * Storage is in memory, so every load starts fresh:
 *   ?state=howto    first open (the how-to)
 *   ?state=play     today's game, how-to already seen
 *   ?state=results  today's game finished, results showing
 *   &theme=light    light theme instead of dark
 *   &timer=0        stop the clock (for screenshots mid-answer)
 */
import '../src/editor/style.css';
import { openFlowillion } from '../src/game/flowillion/flowillion-ui.js';
import { BANK } from '../src/game/flowillion/bank.js';
import { dailySet } from '../src/game/flowillion/daily.js';
import { scoreAnswer } from '../src/game/flowillion/scoring.js';
import { FlowStore, type KeyValue } from '../src/game/flowillion/store.js';

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'light') document.documentElement.removeAttribute('data-theme');

const mem = new Map<string, string>();
const kv: KeyValue = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
const store = new FlowStore(kv);
const now = (): Date => new Date();
const state = params.get('state') ?? 'howto';

if (state !== 'howto') store.markHowToSeen();
if (state === 'results') {
  const { day, prompts } = dailySet(BANK, now());
  // A plausible mixed game: walk down each prompt's list by rarity.
  const picks = ['common', 'deep', '', 'uncommon', 'rare', 'common', 'miss'];
  prompts.forEach((prompt, i) => {
    const want = picks[i];
    const ans = prompt.answers.find((a) => a.rarity === want);
    const guess = want === 'miss' ? 'something wrong' : (ans?.text ?? '');
    store.record(day, i, scoreAnswer(prompt, guess, { timedOut: want === '' }), prompts.length);
  });
}

openFlowillion({
  store,
  now,
  timeLimitMs: params.get('timer') === '0' ? 60 * 60 * 1000 : undefined,
  copy: async (t) => {
    console.log(t);
    return true;
  },
});
