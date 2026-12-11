// Checks every data/flowillion-bank-xl/*.json file against SPEC.md.
// Usage: node data/flowillion-bank-xl/validate.mjs
// Prints one line per problem and a summary; exits 1 if any problem.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const EVENTS = new Set(['policy', 'ld', 'pf', 'congress']);
const RARITIES = new Set(['common', 'uncommon', 'rare', 'deep', 'vault']);
const norm = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const problems = [];
const ids = new Map();
const texts = new Map();
let prompts = 0;
let answers = 0;
const perEvent = { policy: 0, ld: 0, pf: 0, congress: 0 };
const sizes = [];

for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
  let data;
  try {
    data = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  } catch (e) {
    problems.push(`${f}: does not parse (${e.message})`);
    continue;
  }
  if (!Array.isArray(data.prompts)) { problems.push(`${f}: no prompts array`); continue; }
  for (const p of data.prompts) {
    const where = `${f} ${p.id ?? '(no id)'}`;
    prompts++;
    if (typeof p.id !== 'string' || !p.id) problems.push(`${where}: missing id`);
    else if (ids.has(p.id)) problems.push(`${where}: id also in ${ids.get(p.id)}`);
    else ids.set(p.id, f);
    if (!EVENTS.has(p.event)) problems.push(`${where}: bad event ${p.event}`);
    else perEvent[p.event]++;
    if (typeof p.theme !== 'string' || !p.theme) problems.push(`${where}: missing theme`);
    if (typeof p.text !== 'string' || !p.text) problems.push(`${where}: missing text`);
    else {
      const t = norm(p.text);
      if (texts.has(t)) problems.push(`${where}: same prompt text as ${texts.get(t)}`);
      else texts.set(t, where);
    }
    if (!Array.isArray(p.answers)) { problems.push(`${where}: no answers`); continue; }
    if (p.answers.length < 15) problems.push(`${where}: only ${p.answers.length} answers`);
    sizes.push(p.answers.length);
    answers += p.answers.length;
    let vaults = 0;
    const seen = new Map();
    for (const a of p.answers) {
      if (typeof a.text !== 'string' || !a.text.trim()) { problems.push(`${where}: answer with no text`); continue; }
      if (!RARITIES.has(a.rarity)) problems.push(`${where}: "${a.text}" bad rarity ${a.rarity}`);
      if (a.rarity === 'vault') vaults++;
      const keys = [a.text, ...(Array.isArray(a.aliases) ? a.aliases : [])];
      if (a.aliases !== undefined && !Array.isArray(a.aliases)) problems.push(`${where}: "${a.text}" aliases not an array`);
      for (const k of keys) {
        const n = norm(k);
        if (!n) continue;
        if (seen.has(n) && seen.get(n) !== a.text) problems.push(`${where}: "${k}" matches both "${seen.get(n)}" and "${a.text}"`);
        else if (seen.has(n) && k !== a.text) { /* alias repeats own text: harmless */ }
        seen.set(n, a.text);
      }
    }
    if (vaults !== 1) problems.push(`${where}: ${vaults} vault answers (need exactly 1)`);
  }
}

for (const p of problems) console.log(p);
sizes.sort((a, b) => a - b);
const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
console.log(`\n${prompts} prompts, ${answers} answers (median ${median}/prompt, max ${sizes.at(-1) ?? 0}); by event ${JSON.stringify(perEvent)}; ${problems.length} problems`);
process.exit(problems.length ? 1 : 0);
