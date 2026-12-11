# Flowillion big question bank: rules for writers

Each writer produces ONE file: `data/flowillion-bank-xl/<slice>.json`. Write it with the Write tool, in parts if it is large (see below). Never write it from a script's string literals.

## File shape
```json
{
  "slice": "policy-args",
  "prompts": [
    {
      "id": "xl-policy-args-kritik",
      "event": "policy",
      "theme": "kritik",
      "text": "Name a kritik",
      "answers": [
        { "text": "Capitalism", "aliases": ["cap", "cap k", "neoliberalism k"], "rarity": "common" },
        { "text": "Settler colonialism", "aliases": ["setcol", "set col"], "rarity": "uncommon" }
      ]
    }
  ]
}
```

- `event`: one of `policy`, `ld`, `pf`, `congress`. Pick the event whose debaters would most likely know it.
- `id`: unique, lowercase, prefixed `xl-<slice>-`.
- `theme`: a short tag. Prompts that share a theme are kept apart in the daily schedule.
- `text`: an open "Name a …" style prompt in sentence case, with no trailing period.
- `rarity`: `common | uncommon | rare | deep | vault`. It means how FEW debaters would think of the answer, not how obscure the thing is in general:
  - roughly the top 10–15% most-said answers are `common`;
  - the next ~20% are `uncommon`;
  - the next ~30% are `rare`;
  - the rest are `deep`;
  - EXACTLY ONE answer per prompt is `vault`: the single most satisfying expert answer. It must be valid and recognisable once revealed, not a technicality.

## The core rule: EVERY valid answer
- List every answer a fair judge would accept, not a sample. Closed sets must be complete:
  - "Name a NATO member": all 32.
  - "Name a constitutional amendment": all 27.
  - "Name a UN member state": all 193.
  - "Name a federal executive department": all 15.
- Open sets (kritiks, philosophers, counterplans) must be as exhaustive as your knowledge allows. Aim for 40–300+ answers. Prefer prompts with big answer sets; at least half your prompts should have 50+ answers.
- Minimum per prompt: 15 answers.
- Aliases: list every common alternate spelling, abbreviation, short form, former name, last name only (for people), and debate slang. Aliases must be unique within a prompt and must not collide with another answer's text or alias. Do not use 1–2 letter aliases unless they are standard (e.g. "UK" is fine).

## Accuracy
- Only include what you are confident is true. When unsure, leave it out. A wrong accepted answer is worse than a missing one.
- No living private individuals: no debaters, coaches or judges by name.
  - Well-known thinkers, authors, officials and historical figures are fine.
  - Avoid "current officeholder" prompts that go stale (e.g. "name a current senator"). Prefer stable sets.
- For time-sensitive sets, state the date in the prompt text, e.g. "Name a NATO member (as of 2025)".
- All prompts and answer lists are written fresh by you. Do not copy question sets from Krillion, Debatillion, OpenKrillion or any other game or site.

## Size
- Target 50 prompts per file.
- If the file would be very large, write it in parts: `<slice>.part1.json`, `<slice>.part2.json`, and so on, each with the same shape.
- After writing, re-read each file and check it parses as JSON. Use `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" <file>`; that is fine because no code is being written through it.
