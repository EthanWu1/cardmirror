/**
 * Synthetic "evidence files" for Flow's From your files ranking: invented
 * block names and tags (no real debate files), laid out the way the
 * evidence index stores them: one row per pocket / hat / block heading,
 * tag and analytic, in document order. Includes distractors on purpose:
 * the other side's own shells ("Condo Bad - 2AC"), answers to the
 * OPPOSITE argument ("AT: Condo Good"), the same words in unrelated
 * contexts ("Condo Housing Advantage"), and cards that make the argument
 * rather than answer it.
 */
import type { EvidenceRowKind } from '../../src/editor/file-search.js';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import type { FileRow } from '../../src/editor/flow/flow-arg-files.js';

type Item = [EvidenceRowKind, string];

export interface FixtureFileRows {
  fileName: string;
  rows: FileRow[];
}

const BLOCKISH = new Set<EvidenceRowKind>(['pocket', 'hat', 'block']);

function file(fileName: string, items: Item[]): FixtureFileRows {
  const filePath = `/fake/evidence/${fileName}.docx`;
  let parent: string | undefined;
  let pos = 1;
  const rows = items.map(([kind, text]): FileRow => {
    const row: FileRow = {
      kind,
      text,
      fileName,
      filePath,
      relPath: `${fileName}.docx`,
      anchor: { quote: text.slice(0, 40), prefix: '', suffix: '', approxPos: pos },
      ...(!BLOCKISH.has(kind) && parent ? { parent } : {}),
    };
    if (BLOCKISH.has(kind)) parent = text;
    pos += text.length + 2;
    return row;
  });
  return { fileName, rows };
}

export const FIXTURE_FILES: FixtureFileRows[] = [
  file('Neg Theory Blocks', [
    ['hat', 'Theory'],
    ['block', 'AT: Condo Bad'],
    ['tag', 'Conditionality is good - weighing options is how real policy gets made'],
    ['tag', 'Neg flexibility is needed to test a well prepared aff'],
    ['analytic', 'Reject the argument, not the team - kick the CP'],
    ['block', 'Condo Good - 2NC'],
    ['tag', 'Condo good - the 2AC already gets new answers in the 1AR'],
    ['block', 'AT: Perm Do Both'],
    ['tag', 'The perm links to the net benefit - it still triggers the spending link'],
    ['block', 'AT: Perm Do the CP'],
    ['block', 'AT: PICs Bad'],
    ['block', 'AT: Reasonability'],
    ['tag', 'Reasonability invites judge intervention - no stable bright line'],
    ['block', 'A2 Dispo'],
  ]),
  file('Aff Theory', [
    ['hat', 'Aff Theory'],
    ['block', 'Condo Bad - 2AC'],
    ['tag', 'Conditionality bad - it splits the 2AC across contradictory worlds'],
    ['block', 'AT: Condo Good'],
    ['tag', 'Neg flex is not needed - the neg already has the block'],
    ['block', 'Perm Do Both'],
    ['tag', 'Perm do both shields the link - both actions together avoid the DA'],
    ['block', 'PICs Bad - 2AC'],
    ['block', 'Reasonability - 2AC'],
    ['block', 'Competing Interps Bad'],
    ['block', '1AR - AT: Dispo'],
  ]),
  file('Politics DA', [
    ['pocket', 'Politics DA'],
    ['block', 'Politics DA - 1NC'],
    ['tag', 'The bill passes now but it is close - capital is key'],
    ['block', '2NC - AT: Non-Unique'],
    ['tag', 'Their uniqueness evidence is old - the whip count changed this week'],
    ['block', 'Uniqueness - Bill Will Pass'],
    ['block', 'AT: Link Turn'],
  ]),
  file('Aff Answers - Politics', [
    ['pocket', 'Aff Answers'],
    ['block', '2AC - Politics DA'],
    ['tag', 'Political capital is a myth - presidents do not spend it'],
    ['block', 'Politics - Non-Unique'],
    ['block', 'Politics - No Link'],
    ['tag', 'Politics DA non-unique - the bill is already dead in committee'],
  ]),
  file('Econ', [
    ['hat', 'Econ'],
    ['block', 'AT: Econ Decline Causes War'],
    ['tag', 'Economic decline does not cause war - decades of recessions without conflict'],
    ['block', 'Econ Advantage'],
    ['tag', 'Economic decline causes war - leaders divert attention abroad'],
    ['tag', 'Econ decline causes war through trade collapse'],
  ]),
  file('Housing Aff', [
    ['pocket', '1AC'],
    ['block', 'Condo Housing Advantage'],
    ['tag', 'Condo construction boosts local economies and jobs'],
    ['block', 'Warming Advantage'],
    ['tag', 'Warming causes extinction - feedback loops'],
  ]),
  file('Neg - Impact D and Misc', [
    ['block', 'Impact Defense Grab Bag'],
    ['tag', 'Econ decline does not cause war - trade keeps rising through downturns'],
    ['tag', 'Condo good - it models real policy choices'],
    ['tag', 'Reasonability is arbitrary - no one can say what is good enough'],
    ['tag', 'Condo bad arguments are a time suck - judges rarely vote on them'],
  ]),
  file('Theory Master', [
    ['block', 'Perm Do Both - 2AC'],
    ['tag', 'PICs are bad for the aff - they steal all our ground'],
    ['block', 'Reasonable Doubt Kritik'],
    ['block', 'Econ Decline DA - 1NC'],
    ['tag', 'Econ decline causes war - the 1930s prove it'],
  ]),
  file('Aff - Condo Theory', [
    ['block', 'Condo - 2AC Block'],
    ['tag', 'Condo is not a reason to reject the team - but kicking it is'],
  ]),
  file('Neg - Cap K', [
    ['hat', 'Capitalism K'],
    ['block', 'Cap K - Alt Is Conditional Rejection'],
    ['block', 'Framework - 1NC'],
    ['block', 'AT: Framework'],
  ]),
];

export const FIXTURE_ROWS: FileRow[] = FIXTURE_FILES.flatMap((f) => f.rows);

/** Minimal library patterns (names and triggers as a debater would write
 *  them), so the eval does not move when the library text is rewritten. */
const pattern = (id: string, name: string, side: 'aff' | 'neg', triggers: string[]): ArgPattern => ({
  id,
  name,
  family: 'theory',
  side,
  summary: '',
  sheetHints: [],
  triggers,
  examples: [],
  answers: [],
});

export interface FileCase {
  name: string;
  text: string;
  side: 'aff' | 'neg';
  sheet: string;
  pattern: ArgPattern | null;
  /** Rows that answer it (any order). */
  relevant: string[];
  /** Rows that must never be shown. */
  excluded: string[];
}

export const FILE_CASES: FileCase[] = [
  {
    name: 'condo bad (aff) -> neg answers',
    text: 'condo bad - strat skew',
    side: 'aff',
    sheet: 'Condo',
    pattern: pattern('theory-condo-bad', 'Conditionality bad', 'aff', ['condo', 'conditionality', 'condo bad', '2 condo', 'time skew']),
    // Cards filed under a listed block are not listed again: the block is.
    // The last one is a known miss: "condo bad" in an answer card's tag reads
    // like the argument itself, so the ranker leaves it out.
    relevant: [
      'AT: Condo Bad',
      'Condo Good - 2NC',
      'Condo good - it models real policy choices',
      'Condo bad arguments are a time suck - judges rarely vote on them',
    ],
    excluded: [
      'Condo Bad - 2AC',
      'AT: Condo Good',
      'Conditionality bad - it splits the 2AC across contradictory worlds',
      'Condo Housing Advantage',
      'Condo construction boosts local economies and jobs',
      'Cap K - Alt Is Conditional Rejection',
      'Condo - 2AC Block',
      'Condo is not a reason to reject the team - but kicking it is',
    ],
  },
  {
    name: 'perm do both (aff) -> AT perm do both',
    text: 'perm dbth',
    side: 'aff',
    sheet: 'States CP',
    pattern: pattern('cp-perm-do-both', 'Perm: do both', 'aff', ['perm', 'perm do both', 'perm dbth', 'do both']),
    relevant: ['AT: Perm Do Both'],
    excluded: ['Perm Do Both', 'Perm Do Both - 2AC', 'AT: Perm Do the CP', 'Perm do both shields the link - both actions together avoid the DA'],
  },
  {
    name: 'reasonability (aff) -> AT reasonability',
    text: 'reas > CI',
    side: 'aff',
    sheet: 'T - Subs',
    pattern: pattern('t-reasonability', 'Reasonability', 'aff', ['reasonability', 'reasonable', 'reas']),
    relevant: ['AT: Reasonability', 'Reasonability is arbitrary - no one can say what is good enough'],
    excluded: ['Reasonability - 2AC', 'Competing Interps Bad', 'Reasonable Doubt Kritik'],
  },
  {
    name: 'PICs bad (aff) -> AT PICs bad',
    text: 'PICs bad - steals aff',
    side: 'aff',
    sheet: 'Word PIC',
    pattern: pattern('theory-pics-bad', 'PICs bad', 'aff', ['pics bad', 'pics', 'pic']),
    relevant: ['AT: PICs Bad'],
    excluded: ['PICs Bad - 2AC', 'PICs are bad for the aff - they steal all our ground'],
  },
  {
    name: 'dispo (neg) -> aff answers to dispo',
    text: 'dispo solves',
    side: 'neg',
    sheet: 'Condo',
    pattern: pattern('theory-dispo', 'Dispositionality', 'neg', ['dispo', 'dispositional']),
    relevant: ['1AR - AT: Dispo'],
    excluded: ['A2 Dispo'],
  },
  {
    name: 'N/U on the politics sheet (aff) -> 2NC AT non-unique',
    text: 'N/U - bill already dead',
    side: 'aff',
    sheet: 'Politics DA',
    pattern: pattern('da-non-unique', 'Non-unique', 'aff', ['n/u', 'non-unique', 'nonunique', 'non unique']),
    relevant: ['2NC - AT: Non-Unique'],
    excluded: [
      'Politics - Non-Unique',
      'Politics DA non-unique - the bill is already dead in committee',
      'Politics DA - 1NC',
    ],
  },
  {
    name: 'politics DA (neg, not in the library) -> aff politics answers',
    text: 'Politics DA',
    side: 'neg',
    sheet: 'Politics DA',
    pattern: null,
    relevant: ['2AC - Politics DA', 'Politics - Non-Unique', 'Politics - No Link'],
    excluded: ['Politics DA - 1NC', '2NC - AT: Non-Unique', 'Uniqueness - Bill Will Pass', 'AT: Link Turn'],
  },
  {
    name: 'card tag with a cite (aff, not in the library) -> AT block and the answer card',
    text: 'Econ decline causes war – Royal 10',
    side: 'aff',
    sheet: 'Econ Adv',
    pattern: null,
    relevant: ['AT: Econ Decline Causes War', 'Econ decline does not cause war - trade keeps rising through downturns'],
    excluded: [
      'Econ Advantage',
      'Economic decline causes war - leaders divert attention abroad',
      'Econ decline causes war through trade collapse',
      'Econ Decline DA - 1NC',
      'Econ decline causes war - the 1930s prove it',
    ],
  },
  {
    name: 'framework (neg) -> AT framework',
    text: 'fw - weigh the aff vs the alt',
    side: 'neg',
    sheet: 'Cap K',
    pattern: pattern('k-framework', 'Framework', 'neg', ['framework', 'fw']),
    relevant: [],
    excluded: ['Framework - 1NC', 'AT: Framework'],
  },
  {
    name: 'nothing in the files: warming impact',
    text: 'Warming causes extinction',
    side: 'aff',
    sheet: 'Case',
    pattern: null,
    relevant: [],
    excluded: ['Warming Advantage', 'Warming causes extinction - feedback loops'],
  },
  {
    name: 'cross-ex note',
    text: 'cx - plan text says "substantially"',
    side: 'aff',
    sheet: 'Case',
    pattern: null,
    relevant: [],
    excluded: [],
  },
];
