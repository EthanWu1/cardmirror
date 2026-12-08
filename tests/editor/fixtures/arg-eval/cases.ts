/**
 * Blind labeled eval set for Flow argument recognition.
 *
 * Written from how policy, LD and PF debaters actually jot entries on a
 * flow, WITHOUT looking at the library's triggers, examples or the matcher.
 * Only the label list (id, name, family, side, summary) was used.
 *
 * - expect: the library id a chip should show, or null when the entry is
 *   not a stock argument (a false chip is worse than a missing one).
 * - alsoOk: other ids that are equally acceptable where library entries
 *   legitimately overlap.
 * - holdout: about a third of cases, chosen by a fixed-seed shuffle below.
 *   Tuners must NOT read or tune against holdout cases.
 *
 * Fake, original wording only.
 */

export interface ArgEvalCase {
  text: string;
  sheetName?: string;
  side?: 'aff' | 'neg';
  parents?: string[];
  expect: string | null;
  alsoOk?: string[];
  holdout?: boolean;
  note?: string;
}

type Row = [text: string, expect: string | null, alsoOk?: string[], extra?: { parents?: string[]; note?: string }];

const out: ArgEvalCase[] = [];

function sheet(sheetName: string | undefined, side: 'aff' | 'neg' | undefined, rows: Row[]): void {
  for (const [text, expect, alsoOk, extra] of rows) {
    const c: ArgEvalCase = { text, expect };
    if (sheetName !== undefined) c.sheetName = sheetName;
    if (side) c.side = side;
    if (alsoOk && alsoOk.length) c.alsoOk = alsoOk;
    if (extra?.parents) c.parents = extra.parents;
    if (extra?.note) c.note = extra.note;
    out.push(c);
  }
}

// ---------------------------------------------------------------- theory

sheet('Condo', 'aff', [
  ['condo bad - strat skew, 2AC has to answer 3 advocacies', 'theory-condo-bad'],
  ['Condo - vote aff, kills 2AC strategic thinking', 'theory-condo-bad'],
  ['CONDO BAD: time skew + depth over breadth', 'theory-condo-bad'],
  ['interp: neg gets 1 uncondo CP + the squo', 'theory-condo-bad', [], { note: 'aff counter-interp on condo' }],
  ['2 condo advocacies is too many -> contradictions', 'theory-condo-bad', ['theory-perf-con']],
  ['condo = voter, neg can kick out of 2AC offense', 'theory-condo-bad'],
  ['dispo doesnt solve - still kicks if we perm', 'theory-condo-bad', ['theory-dispo']],
  ['CI > reas on theory - reas is arbitrary', 'theory-competing-interps-theory', ['t-competing-interps']],
  ['fairness is a voter - debate is a competitive game', 'theory-fairness-voter', ['fw-fairness', 't-voter']],
  ['extend condo', null, [], { note: 'bare extension, not the argument itself' }],
  ['they read 2 CPs + K in the 1NC', null, [], { note: 'violation fact only' }],
  ['1NC: States CP, Cap K', null],
  ['dropped', null],
]);

sheet('Condo', 'neg', [
  ['condo gd - neg flex, best policy option testing', 'theory-condo-good'],
  ['condo good -> offsets aff side bias + real world policy comparison', 'theory-condo-good'],
  ['Condo Good: logical policymaker can choose squo', 'theory-condo-good', ['theory-judge-kick', 'cp-judge-kick']],
  ['dispo solves their offense - we only kick if straight turned', 'theory-dispo'],
  ['dispo checks', 'theory-dispo'],
  ['judge kick - squo is always an option', 'theory-judge-kick', ['cp-judge-kick']],
  ['reject the arg not the team', 'theory-reject-arg-not-team'],
  ['no in round abuse - 2AC still read 4 perms and a DA', 'theory-no-abuse'],
  ['reasonability on theory - default to substance', 'theory-reasonability-theory', ['t-reasonability']],
  ['education outweighs fairness - skills last beyond debate', 'theory-education-voter', ['fw-skills']],
  ['2AC only read 2 args on this', null],
  ['they kicked the K anyway', null],
]);

sheet('Theory', 'aff', [
  ['perf con - cap K + states CP contradict', 'theory-perf-con'],
  ['Perf Con bad: K says state bad, CP uses the state', 'theory-perf-con'],
  ['RVI - theory is a time skew, if they lose it they lose', 'theory-rvi', ['ld-rvi']],
  ['new 2NR args - ignore them, 2AR cant answer', 'theory-new-2nr-args'],
  ['multi actor fiat bad - fiat US + China at once', 'theory-multi-actor-fiat-bad'],
  ['object fiat bad - moots the core question', 'theory-object-fiat-bad'],
  ['plan plus CPs not competitive - do the whole plan', 'theory-plan-plus'],
  ['topical CPs bad - neg has to negate the res', 'theory-topical-cp-bad'],
  ['word PIKs bad - replaces topic ed w/ semantics', 'theory-word-pic-bad', ['theory-pics-bad']],
  ['the 1NC was 8 off', null],
  ['theory on this was dropped in the block', null],
]);

sheet('Theory', 'neg', [
  ['new affs bad - no prep possible, should lose', 'theory-new-affs-bad'],
  ['ASPEC - didnt spec agent, kills agent CP ground', 'theory-aspec'],
  ['funding spec - no stable DA links w/o funding source', 'theory-spec'],
  ['plan is too vague -> no stable links, they spike out of everything', 'theory-vagueness'],
  ['new 1AR args bad - 2NR cant answer them fairly', 'theory-new-1ar-args'],
  ['CX checks - could have asked in cx', 'theory-cx-checks'],
  ['RtA not team', 'theory-reject-arg-not-team'],
  ['cx: aff said normal means', null],
]);

sheet('Disclosure', 'neg', [
  ['disclosure - nothing on the wiki, vote neg', 'theory-disclosure', ['pf-disclosure-theory']],
  ['must disclose 30 min before round', 'theory-disclosure', ['pf-disclosure-theory']],
  ['they posted cites but no full text', null, [], { note: 'factual note' }],
]);

sheet('Lobbyists PIC', 'aff', [
  ['PICs bad - steal aff ground, infinitely regressive', 'theory-pics-bad', ['cp-theory-answer', 'cp-plan-minus']],
  ['PICS BAD -> neg can pic out of any word', 'theory-pics-bad', ['theory-word-pic-bad', 'cp-theory-answer']],
  ['CP is plan minus - just a PIC', 'cp-plan-minus', ['theory-pics-bad']],
  ['lobbying reform passed the house in 2019', null],
]);

sheet('Lobbyists PIC', 'neg', [
  ['pics good - force aff to defend the whole plan', 'theory-pics-good'],
  ['PICs gd, lit checks - aff authors debate the exclusion', 'theory-pics-good'],
  ['lobbyists capture the regulatory process – Drutman 15', null, [], { note: 'card tag' }],
]);

sheet('Consult NATO CP', 'aff', [
  ['consult bad - uncompetitive, steals aff', 'theory-consult-cp-bad', ['cp-theory-answer']],
  ['Consult CPs bad: no lit, any actor could be consulted', 'theory-consult-cp-bad', ['cp-theory-answer']],
  ['perm do the CP', 'cp-perm-do-the-cp', ['theory-perm-do-the-cp']],
  ['perm - do both', 'cp-perm-do-both'],
  ['NATO says no -> plan never happens', 'cp-solvency-deficit', ['cp-doesnt-solve-case'], { note: 'consult says no = solvency deficit' }],
  ['NATO summit is in July', null],
]);

sheet('Consult NATO CP', 'neg', [
  ['consult NATO, do plan only if they agree', 'cp-consult'],
  ['Consult CPs good - real world, allies expect it', 'theory-consult-cp-good'],
  ['perm is severance - severs certainty and immediacy', 'cp-perm-severance', ['theory-severance-perm-bad']],
  ['NATO says yes – Kupchan 20', null, [], { note: 'card tag for CP solvency, not a stock arg' }],
  ['allies feel ignored on burden-sharing', null],
]);

sheet('Conditions CP', 'neg', [
  ['condition the plan on China cutting tariffs', 'cp-conditions'],
]);

sheet('Conditions CP', 'aff', [
  ['conditions CPs bad - plan isnt conditional, unpredictable', 'theory-conditions-cp-bad', ['cp-theory-answer']],
]);

sheet('Delay CP', 'aff', [
  ['delay cps bad - steal 100% of aff, only compete off timing', 'theory-delay-cp-bad', ['cp-theory-answer']],
  ['perm: do the aff then the CP', 'cp-perm-do-aff-then-cp', ['theory-timeframe-perm']],
  ['timeframe perm', 'theory-timeframe-perm', ['cp-perm-do-aff-then-cp']],
]);

sheet('Delay CP', 'neg', [
  ['delay - do the plan after the midterms', 'cp-delay'],
  ['delay CPs good, timing is part of policy', 'theory-delay-cp-good'],
]);

sheet('Commission CP', 'aff', [
  ['process CPs bad: artificially competitive, no lit', 'theory-process-cp-bad', ['cp-theory-answer']],
  ['commission recs get ignored - 9/11 commission', 'cp-solvency-deficit', ['cp-doesnt-solve-case', 'cp-circumvention']],
]);

sheet('Commission CP', 'neg', [
  ['process CPs good - test the aff mechanism', 'theory-process-cp-good'],
  ['establish a blue ribbon commission to do the plan', 'cp-process'],
]);

sheet('XO CP', 'aff', [
  ['agent cps bad - object of the topic is USFG', 'theory-agent-cp-bad', ['cp-theory-answer']],
  ['rollback - next admin reverses the XO', 'cp-durability-rollback'],
  ['links to politics - prez still spends PC', 'cp-links-to-nb'],
]);

sheet('XO CP', 'neg', [
  ['XO CP - executive order solves, no congress fight', 'cp-executive-order'],
  ['agent CPs good - they chose congress', 'theory-agent-cp-good'],
  ['Biden signed 3 XOs on chips last year', null],
]);

sheet('EU CP', 'aff', [
  ["Int'l fiat bad - no single decision maker, topic is USFG", 'theory-international-fiat-bad', ['cp-theory-answer']],
]);

sheet('EU CP', 'neg', [
  ['EU should do the plan instead', 'cp-international-actor'],
  ['intl fiat good - whether US acts is a core question', 'theory-international-fiat-good'],
  ['EU green deal funding hits 1 trillion', null],
]);

sheet('States CP', 'aff', [
  ['50 state fiat bad - uniform fiat is utopian', 'theory-50-state-fiat-bad', ['cp-theory-answer']],
  ['perm do both', 'cp-perm-do-both'],
  ['Perm - do both, shields the fed link', 'cp-perm-do-both'],
  ['solvency deficit - states cant do it uniformly', 'cp-solvency-deficit', ['cp-doesnt-solve-case']],
  ['SD: no federal signal to investors', 'cp-solvency-deficit', ['cp-doesnt-solve-case']],
  ['CP doesnt solve adv 2 - needs a fed signal', 'cp-doesnt-solve-case', ['cp-solvency-deficit']],
  ['states get circumvented - race to the bottom', 'cp-circumvention', ['case-circumvention']],
  ['no solvency advocate for 50 states', 'theory-solvency-advocate', ['cp-theory-answer']],
  ['presumption flips aff - CP is also change', 'cp-presumption-flips-aff'],
  ['NB is non-unique - fed already spending', 'cp-net-benefit-nonunique'],
  ['California already passed a version of this', null, [], { note: 'case-specific fact' }],
  ['Texas will refuse', null, [], { note: 'specific fact; could feed a deficit but is not stock text' }],
]);

sheet('States CP', 'neg', [
  ['50 states + territories should do the plan', 'cp-states'],
  ['States CP: same mandates thru state legislatures', 'cp-states'],
  ['50 state fiat good - federalism is core topic lit', 'theory-50-state-fiat-good'],
  ['sev perms bad - moving target, voter', 'theory-severance-perm-bad', ['cp-perm-severance']],
  ['intrinsic perm bad - adds a new mechanism', 'theory-intrinsic-perm-bad', ['cp-perm-intrinsic']],
  ['perm is intrinsic', 'cp-perm-intrinsic', ['theory-intrinsic-perm-bad']],
  ['sufficiency framing - solve enough, NB outweighs', 'cp-sufficiency-framing'],
  ['judge kick the CP', 'cp-judge-kick', ['theory-judge-kick']],
  ['states have models – NCSL 21', null, [], { note: 'card tag' }],
  ['state budgets have a surplus this year', null],
]);

sheet('Courts CP', 'aff', [
  ['CP links to politics - court rulings get blamed on prez', 'cp-links-to-nb'],
  ['links to the NB', 'cp-links-to-nb'],
  ['perm do the CP - plan doesnt specify actor', 'cp-perm-do-the-cp', ['theory-perm-do-the-cp']],
  ['courts cant enforce - Rosenberg hollow hope', 'cp-solvency-deficit', ['cp-doesnt-solve-case', 'cp-circumvention']],
  ['Roberts court overturned Chevron', null],
]);

sheet('Courts CP', 'neg', [
  ['courts CP - SCOTUS rules, avoids politics', 'cp-courts'],
  ['the Supreme Court should rule the ban unconstitutional', 'cp-courts'],
]);

sheet('Lopez CP', 'neg', [
  ['lopez CP - fed reaffirms limits, states keep the issue', 'cp-no-action'],
]);

sheet('Private CP', 'neg', [
  ['private sector CP - companies fund it', 'cp-private-actor'],
  ['philanthropy + NGOs do the plan', 'cp-private-actor'],
]);

sheet('Adv CP', 'neg', [
  ['advantage CP - solve the econ adv thru the fed reserve', 'cp-advantage-cp'],
  ['adv cp solves heg via arms sales', 'cp-advantage-cp'],
]);

sheet('Ports PIC', 'neg', [
  ['PIC - do the plan except for military ports', 'cp-pic'],
  ['plan minus the Jones Act repeal', 'cp-pic'],
]);

sheet('Congress CP', 'neg', [
  ['congress CP - legislation is more durable than courts', 'cp-congress'],
]);

// ----------------------------------------------------------- topicality

sheet('T - Subsets', 'aff', [
  ['Reas > CI - CI causes a race to the bottom', 't-reasonability', ['theory-reasonability-theory']],
  ['reasonability - good is good enough', 't-reasonability', ['theory-reasonability-theory']],
  ['W/M - we reduce restrictions on all of them', 't-we-meet'],
  ['C/I: "any" means one or more', 't-counter-interp'],
  ['overlimits - 3 affs on their interp', 't-overlimiting'],
  ['aff flex - need room to innovate thru the season', 't-aff-flex'],
  ['potential abuse isnt a voter', 't-potential-abuse'],
  ['lit checks - affs need a solvency advocate', 't-lit-checks'],
  ['functional limits check', 't-functional-limits'],
  ['their brightline is arbitrary', 't-arbitrary'],
  ['PTIV', 't-plan-text-vacuum'],
  ['pragmatics > semantics', 't-pragmatics-first'],
  ['debatability first - deep balanced debates', 't-debatability'],
  ['plan affects 40% of exports', null, [], { note: 'factual claim' }],
  ['they read 3 defs', null],
]);

sheet('T - Subsets', 'neg', [
  ['Limits - their interp allows 100+ affs, neg cant prep', 't-limits'],
  ['explodes limits', 't-limits'],
  ['LIMITS outweigh - research burden', 't-limits'],
  ['lim key to neg prep + clash', 't-limits', ['fw-clash']],
  ['ground - lose core DAs (politics, spending)', 't-ground'],
  ['prefer CI - reas is arbitrary + judge intervention', 't-competing-interps', ['theory-competing-interps-theory']],
  ['competing interps -> best topic', 't-competing-interps', ['theory-competing-interps-theory']],
  ['predictability - our interp is what the topic says', 't-predictability'],
  ['precision - their def is vague, ours defines the term', 't-precision'],
  ['caselist: their interp allows solar, wind, nuclear, geo, hydro affs', 't-case-list'],
  ['T is a voter - fairness + edu, DTD', 't-voter', ['theory-fairness-voter']],
  ['semantics first', 't-semantics-first'],
  ['topic ed - in depth research on the res', 't-topic-education'],
  ['"all" in the res means the whole class', null, [], { note: 'interp text, not a stock arg' }],
  ['Merriam-Webster 22 defines "subset"', null],
]);

sheet('T - Substantial', 'neg', [
  ['substantial = 10% increase, aff is less', 't-substantial'],
  ['aff is too small to be substantial', 't-substantial'],
  ['field context - our ev is from the energy law literature', 't-field-context'],
  ['intent to define', 't-field-context'],
  ['jurisdiction - judge can only vote for topical affs', 't-jurisdiction'],
  ['aff spends 2 billion', null],
]);

sheet('T - Substantial', 'aff', [
  ['we meet - plan is a substantial increase', 't-we-meet'],
  ['C/I: substantial = more than 1%', 't-counter-interp', ['t-substantial']],
  ['reasonability', 't-reasonability', ['theory-reasonability-theory']],
]);

sheet('T - Its', 'neg', [
  ['its = possession, aff acts on non-USFG land', 't-its'],
  ['kills link ground to the econ DA', 't-ground'],
]);

sheet('T - Its', 'aff', [
  ['counter interp - its means associated with', 't-counter-interp', ['t-its']],
]);

sheet('T - Should', 'neg', [
  ['Should = mandatory + immediate', 't-should'],
  ['resolved = firm policy decision', 't-resolved'],
]);

sheet('T - FX', 'neg', [
  ['FX T - only topical via effects, explodes', 't-effects'],
  ['extra T - plan does an XT action', 't-extra'],
]);

sheet('T - FX', 'aff', [
  ['extra T and FX arent voters - sever the part', 't-extra-not-voter'],
  ['plan text in a vacuum', 't-plan-text-vacuum'],
]);

sheet('T - USFG', 'neg', [
  ['TVA - just reduce restrictions on solar exports', 't-tva', ['fw-tva']],
  ['tva solves their offense', 't-tva', ['fw-tva']],
]);

// ------------------------------------------------------------ framework

sheet('Framework', 'neg', [
  ['fairness first - ballot can only resolve fairness', 'fw-fairness', ['theory-fairness-voter']],
  ['procedural fairness outweighs', 'fw-fairness', ['theory-fairness-voter']],
  ['clash - stable topic = both sides research same controversy', 'fw-clash'],
  ['iterative testing', 'fw-iterative-testing'],
  ['portable skills - policy ed > their pedagogy', 'fw-skills', ['theory-education-voter']],
  ['SSD solves dogmatism', 'fw-switch-side'],
  ['TVA - a plan to cut police funding', 'fw-tva', ['t-tva']],
  ['debate is a game', 'fw-ballot-game'],
  ['cede the political', 'fw-cede-political'],
  ['agonism - structured disagreement needs a predictable topic', 'fw-deliberation', ['ld-agonism']],
  ['fiat is illusory - plan never happens', 'fw-fiat-illusory'],
  ['the 1AC had no plan text', null],
  ['ask about their method in cx', null],
]);

sheet('Framework', 'aff', [
  ['debate = pedagogy, ballot should reward best ed', 'fw-debate-pedagogy'],
  ['fairness is exclusionary - impact turn', 'fw-impact-turn-fairness', ['fw-dogmatism']],
  ['framework excludes - imposes one model of debate', 'fw-dogmatism', ['fw-impact-turn-fairness']],
  ['ballot spills over - voting aff builds movements', 'fw-ballot-spillover'],
  ['ROB: vote for the debater who best resists anti-blackness', 'fw-rob'],
  ['C/I: aff must be in the direction of the topic', 't-counter-interp', ['fw-rob'], { note: 'K-aff counter-interp on FW' }],
  ['our method was in the 1AC', null],
]);

sheet('Cap K', 'aff', [
  ['perm do both', 'k-perm-do-both'],
  ['perm double bind - either alt overcomes link or cant solve', 'k-perm-double-bind'],
  ['perm: plan + alt in all other instances', 'k-perm-all-other-instances'],
  ['alt fails - no mechanism to end capitalism', 'k-alt-fails'],
  ['N/L', 'k-no-link'],
  ['no link - plan is a regulation on markets, not pro-cap', 'k-no-link'],
  ['links of omission', 'k-link-of-omission'],
  ['cap good - lifted billions out of poverty', 'k-cap-good'],
  ['transition wars - moving off cap = violence', 'k-transition-impossible'],
  ['weigh the aff - moots 8 min of the 1AC', 'fw-weigh-the-aff'],
  ['util - only way govts can weigh policy', 'fw-util-good', ['ld-util']],
  ['extinction outweighs the K', 'k-extinction-outweighs', ['fw-extinction-first', 'case-extinction-framing']],
  ['case outweighs - 1AC impacts are faster + bigger', 'k-case-outweighs', ['da-case-outweighs']],
  ['alt is utopian, no path to get there', 'k-alt-utopian'],
  ['reforms good - incremental change builds momentum', 'k-reform-good'],
  ['floating PIKs bad - make them clarify in the block', 'theory-floating-pik-bad'],
  ['ROB is to weigh the consequences of the plan', 'fw-rob', ['fw-weigh-the-aff']],
  ['state is inevitable - engage or cede it', 'fw-state-inevitable'],
  ['amazon warehouse wages up 15% since 2021', null],
  ['Zizek is a white guy citing Lacan', null],
  ['alt = ?', null, [], { note: 'cx-style question mark' }],
]);

sheet('Cap K', 'neg', [
  ['cap K: aff props up capitalism, alt = reject', 'k-cap'],
  ['root cause - cap causes their warming impacts', 'k-root-cause', ['k-alt-solves-case']],
  ['alt solves case - addresses root cause', 'k-alt-solves-case', ['k-root-cause']],
  ['alt is a floating PIK - can include the plan', 'k-floating-pik'],
  ['no perms in a method debate', 'fw-kvk-no-perms'],
  ['util bad - justifies sacrificing the poor', 'fw-util-bad'],
  ['link - aff commodifies carbon via credits', null, [], { note: 'specific link story' }],
  ['link: green growth – Foster 18', null, [], { note: 'specific link card tag' }],
  ['the aff makes Exxon richer', null],
]);

sheet('Security K', 'aff', [
  ['no link - aff doesnt securitize China', 'k-no-link', ['da-no-link']],
  ['threats are real - China capabilities empirically proven', 'k-threats-real'],
  ['extinction first - forecloses all future value', 'fw-extinction-first', ['case-extinction-framing', 'k-extinction-outweighs']],
  ['alt doesnt solve the link', 'k-alt-no-solve-link'],
  ['links must be DAs to the plan', 'k-links-das-to-plan'],
  ['pragmatism - concrete action > abstract critique', 'k-pragmatism', ['fw-policymaking-good']],
  ['alt causes violence - power vacuum', 'k-alt-violence'],
  ['PLA navy has 370 ships', null],
]);

sheet('Security K', 'neg', [
  ['serial policy failure', 'k-serial-policy-failure'],
  ['epistemology first', 'k-epistemology-first'],
  ['security K - threat construction creates self fulfilling wars', 'k-security'],
  ['aff says China is an existential threat', null, [], { note: 'link quote, not stock' }],
]);

sheet('Afropess K', 'neg', [
  ['afropess - antiblackness is structural, reforms cant solve', 'k-afropessimism'],
  ['ontology first', 'fw-ontology-first'],
  ['SV first', 'fw-structural-violence-first'],
]);

sheet('Setcol K', 'neg', [
  ['setcol - aff relies on settler land claims, alt = land back', 'k-setcol'],
]);

sheet('Biopower K', 'neg', [
  ['biopower - aff manages populations through state power over life', 'k-biopolitics'],
]);

sheet('Psycho K', 'neg', [
  ['psycho - desire to solve is a fantasy of lack', 'k-psychoanalysis'],
]);

sheet('Baudrillard', 'neg', [
  ['baudrillard - impacts are simulations, hyperreal', 'k-baudrillard'],
]);

sheet('Neolib K', 'neg', [
  ['neolib - market logic + individual responsibility', 'k-neolib'],
]);

sheet('Neolib K', 'aff', [
  ['case outweighs', 'k-case-outweighs', ['da-case-outweighs']],
]);

sheet('Anthro K', 'neg', [
  ['anthro K - aff only values humans', 'k-anthropocentrism'],
]);

sheet('Militarism K', 'neg', [
  ['militarism - aff normalizes war', 'k-militarism'],
]);

sheet('Fem IR K', 'neg', [
  ['fem IR - masculine power politics', 'k-fem-ir'],
]);

sheet('Fem IR K', 'aff', [
  ['link of omission - K says what we didnt do', 'k-link-of-omission'],
]);

sheet('Death K', 'neg', [
  ['death good - life isnt inherently valuable', 'k-death-good'],
  ['VTL - aff destroys value to life', 'k-value-to-life'],
]);

sheet('Queer K', 'neg', [
  ['queer K - reproductive futurism', 'k-queer'],
]);

sheet('Levinas K', 'neg', [
  ['alt is an ethical obligation, doesnt need to solve', 'k-ethics-alt'],
]);

// ------------------------------------------------------------- disads

sheet('Politics DA', 'aff', [
  ['N/U - healthcare bill already dead', 'da-non-unique', ['da-bill-fails-anyway']],
  ['non unique', 'da-non-unique'],
  ['UQ overwhelms the link', 'da-uq-overwhelms-link'],
  ['N/L - plan flies under the radar', 'da-no-link'],
  ['L/T - plan is popular, boosts PC', 'da-link-turn', ['da-winners-win']],
  ['PC not key - bills pass on merit', 'da-pc-not-key'],
  ['winners win', 'da-winners-win'],
  ['not top of the docket', 'da-not-top-of-docket'],
  ['bill fails anyway', 'da-bill-fails-anyway', ['da-non-unique']],
  ['thumpers - debt ceiling fight, Ukraine aid', 'da-thumpers'],
  ['thumper: govt shutdown', 'da-thumpers'],
  ['no impact - econ decline doesnt cause war', 'da-no-impact'],
  ['zero risk of a link', 'da-zero-risk'],
  ['Schumer scheduled a vote friday', null],
  ['approval rating 41% – Gallup', null],
  ['plan passes thru reconciliation', null],
  ['turn', null, [], { note: 'bare word' }],
]);

sheet('Politics DA', 'neg', [
  ['politics - plan drains PC, kills the infrastructure bill', 'da-politics'],
  ['whip count - 51 yes, two undecided', 'da-vote-counts'],
  ['link UQ - nothing else on the agenda costs PC', 'da-link-uniqueness'],
  ['DA turns case - shutdown kills plan funding', 'da-turns-case'],
  ['PC is finite – Kriner 19', null, [], { note: 'warrant card tag' }],
  ['bill passes now – Politico 3/4', null, [], { note: 'uq card tag' }],
  ['Manchin flipped last week', null],
]);

sheet('Econ DA', 'aff', [
  ['non unique - recession coming now', 'da-non-unique'],
  ['link turn - plan increases growth', 'da-link-turn'],
  ['impact turn - growth bad', 'da-impact-turn', ['case-growth-bad']],
  ['case outweighs the DA', 'da-case-outweighs', ['k-case-outweighs']],
  ['case turns the DA', 'da-case-turns-da'],
  ['try or die for the aff', 'da-try-or-die', ['case-try-or-die']],
  ['no brink', 'da-brink'],
  ['risk calc - small risk of a big impact outweighs', 'da-risk-calculus', ['case-probability-vs-magnitude']],
  ['inflation fell to 3.1% in Oct', null],
  ['consumer spending up – WSJ', null],
]);

sheet('Econ DA', 'neg', [
  ['Econ DA: plan tanks growth -> recession', 'da-econ'],
  ['double turn', 'da-double-turn'],
  ['linear DA - every $ increases risk', 'da-linear'],
  ['business confidence - regulatory uncertainty kills investment', 'da-business-confidence'],
  ['econ decline causes war – Royal 10', 'da-econ', ['case-econ'], { note: 'impact card tag on the Econ DA sheet' }],
  ['Fed will hold rates in March – Reuters', null],
]);

sheet('Spending DA', 'aff', [
  ['no link - plan isnt new spending, it reallocates', 'da-no-link'],
]);

sheet('Spending DA', 'neg', [
  ['spending DA - plan costs 400 billion, deficit spike', 'da-spending'],
  ['social security trust fund runs dry in 2033', null, [], { note: 'shares solvency vocabulary loosely' }],
]);

sheet('Fed DA', 'neg', [
  ['federalism - fed intrusion sets precedent', 'da-federalism'],
]);

sheet('India DA', 'neg', [
  ['relations DA - plan angers India', 'da-relations'],
  ['India relations key to Quad', null],
]);

sheet('Heg DA', 'neg', [
  ['heg DA - plan signals weakness', 'da-heg'],
  ['deterrence DA - plan undermines the nuclear umbrella', 'da-deterrence'],
]);

sheet('NASA Tradeoff DA', 'neg', [
  ['tradeoff - plan pulls money from Artemis', 'da-tradeoff'],
  ['rider DA - plan gets a pork amendment', 'da-rider'],
]);

sheet('Courts DA', 'neg', [
  ['courts DA - ruling spends SCOTUS legitimacy', 'da-courts'],
]);

sheet('Elections DA', 'neg', [
  ['elections DA - plan swings PA, GOP wins', 'da-elections'],
  ['Fetterman up 4 in PA', null],
]);

sheet('Relations DA', 'aff', [
  ['impact D: no escalation', 'da-no-impact', ['case-nuclear-war']],
]);

// ----------------------------------------------------------------- case

sheet('Adv 1 - Econ', 'neg', [
  ['no solv - plan doesnt change investor behavior', 'case-no-solvency'],
  ['Solvency: no mechanism', 'case-no-solvency'],
  ['circumvention - states ignore fed mandates', 'case-circumvention'],
  ['no enforcement mechanism', 'case-enforcement'],
  ['no funding - congress wont appropriate', 'case-funding'],
  ['implementation fails - bureaucratic delays', 'case-implementation'],
  ['no impact - econ decline doesnt cause war', 'case-no-impact', ['da-no-impact']],
  ['harms overstated - only 2% affected', 'case-harms-overstated'],
  ['growth bad - env collapse', 'case-growth-bad'],
  ['presumption - vote neg, no solvency proven', 'case-presumption', ['ld-presumption']],
  ['case links to the DA - 1AC says plan costs money', 'case-links-to-da'],
  ['no solvency advocate', 'case-solvency-advocate', ['theory-solvency-advocate']],
  ['GDP grew 2.4% last quarter', null],
  ['supply chains rerouting to Mexico – Freund 23', null],
  ['cx - they have no ev on small businesses', null],
  ['extend 1NC #3', null],
]);

sheet('Adv 1 - Econ', 'aff', [
  ['econ decline -> war (Royal 10)', 'case-econ', [], { note: 'generic econ advantage impact' }],
  ['try or die - squo leads to collapse', 'case-try-or-die', ['da-try-or-die']],
  ['offense defense - neg only has defense', 'case-offense-defense'],
  ['extinction outweighs - forecloses the future', 'case-extinction-framing', ['fw-extinction-first']],
  ['timeframe - econ collapse comes first', 'case-timeframe', ['pf-timeframe']],
  ['prob > mag', 'case-probability-vs-magnitude', ['pf-probability']],
  ['tariffs cost each household $1,300 – Tax Foundation', null],
  ['manufacturing jobs down 200k since 2019', null],
]);

sheet('Adv 2 - Warming', 'neg', [
  ['alt causes - China emissions', 'case-alt-causes'],
  ['alt cause: deforestation', 'case-alt-causes'],
  ['squo solves - EPA regs already cut emissions', 'case-sq-solves', ['case-already-happening']],
  ['inherency - already happening, DOE doing it', 'case-already-happening', ['case-sq-solves']],
  ['warming not anthro - natural cycles', 'case-warming-not-anthro'],
  ['too late - warming is locked in', 'case-warming-too-late'],
  ['adaptation solves warming', 'case-warming-adaptation'],
  ['carbon limits cut emissions 40% in the EU', null, [], { note: 'hard neg: "limits"' }],
  ['the alt-right is rising in Europe', null, [], { note: 'hard neg: "alt"' }],
  ['global temps up 1.2C', null],
]);

sheet('Adv 2 - Warming', 'aff', [
  ['warming causes extinction – Kareiva 18', null, [], { note: 'specific impact tag, no warming-impact id' }],
  ['coral reefs gone by 2050', null],
  ['methane clathrates trigger runaway warming', null],
]);

sheet('Adv 1 - Heg', 'aff', [
  ['heg solves great power war', 'case-heg-good'],
  ['primacy deters challengers – Brands 18', 'case-heg-good', [], { note: 'stock heg-good card tag' }],
]);

sheet('Adv 1 - Heg', 'neg', [
  ['heg bad - overstretch + backlash', 'case-heg-bad'],
  ['transition inevitable - manage the decline', 'case-heg-transition'],
  ['no nuke war - deterrence + rational leaders', 'case-nuclear-war', ['case-deterrence-holds']],
  ['deterrence holds - 70 yrs no great power war', 'case-deterrence-holds', ['case-nuclear-war']],
  ['ground troops in Taiwan by 2027', null, [], { note: 'hard neg: "ground"' }],
  ['China invades Taiwan in 2027', null],
  ['Russia-NATO war goes nuclear in the Baltics', null, [], { note: 'scenario impact' }],
]);

sheet('Adv - Pandemics', 'aff', [
  ['pandemics cause extinction - surveillance key', 'case-pandemics'],
  ['H5N1 jumped to cattle in Texas', null],
]);

sheet('Adv - Democracy', 'aff', [
  ['democracy promo prevents war - Diamond', 'case-democracy'],
]);

sheet('Adv - Terror', 'aff', [
  ['nuke terror - loose HEU', 'case-terrorism'],
]);

sheet('Adv - Cyber', 'aff', [
  ['cyberattack on the grid -> war', 'case-cyber'],
]);

sheet('Adv - Space', 'aff', [
  ['debris cascade -> lose satellites -> military blind', 'case-space'],
]);

sheet('Adv - AI', 'aff', [
  ['AI arms race - misalignment risk', 'case-ai-risk'],
  ['OpenAI released a new model last month', null],
]);

// ------------------------------------------------------------------- LD

sheet('AC', 'aff', [
  ['V: morality, VC: maximizing well-being', 'ld-value-criterion-clash', ['ld-util']],
  ['value justice, criterion protecting rights', 'ld-value-criterion-clash'],
  ['util - pleasure is the only intrinsic good', 'ld-util', ['fw-util-good']],
  ['spikes: no neg theory, 1AR theory first', 'ld-spikes', ['ld-1ar-theory']],
  ['comparative worlds - compare aff world vs neg world', 'ld-comparative-worlds'],
  ['presumption affirms - statements presumed true', 'ld-presumption'],
  ['hobbes - state of nature is war of all vs all', 'ld-hobbes'],
  ['rawls - veil of ignorance, least advantaged first', 'ld-rawls'],
  ['contention 1: unions raise wages', null],
  ['living wage reduces turnover – Dube 19', null],
]);

sheet('NC', 'neg', [
  ['kant - universalizability, cant treat ppl as means', 'ld-kant'],
  ['their VC doesnt link to their value', 'ld-value-criterion-clash'],
  ['contractualism - principles no one could reasonably reject', 'ld-contractualism'],
  ['virtue ethics', 'ld-virtue-ethics'],
  ['skep - no moral truths, neg wins', 'ld-skep'],
  ['permissibility negates - obligation not proven', 'ld-permissibility', ['ld-permissibility-triggers']],
  ['permissibility triggers - is/ought gap', 'ld-permissibility-triggers', ['ld-skep']],
  ['truth testing', 'ld-truth-testing'],
  ['a priori - ought implies can', 'ld-aprioris'],
  ['NIB - aff must prove all just govts', 'ld-nibs'],
  ['levinas - face of the other comes first', 'ld-levinas'],
  ['agonism - democracy is contestation', 'ld-agonism', ['fw-deliberation']],
  ['golden rule / reciprocity', 'ld-reciprocity'],
  ['burdens - aff must prove a general principle', 'ld-burdens'],
  ['hijack - kant collapses to util', 'ld-framework-hijack'],
  ['K - AC assumes liberal subject', 'ld-k-in-ld', ['pf-k-in-pf']],
  ['Kant lived in Konigsberg', null, [], { note: 'hard neg: shares "Kant"' }],
  ['strikes cost firms 2bn', null],
]);

sheet('Theory', undefined, [
  ['1AR theory - DTD, no RVIs, CI', 'ld-1ar-theory'],
  ['RVIs good - theory is a time skew', 'ld-rvi', ['theory-rvi']],
]);

// ------------------------------------------------------------------- PF

sheet('Pro Case', 'aff', [
  ['outweigh on magnitude - 1 billion ppl', 'pf-magnitude', ['pf-outweighs']],
  ['prob weighing - our impact is more likely', 'pf-probability', ['case-probability-vs-magnitude']],
  ['timeframe - happens sooner', 'pf-timeframe', ['case-timeframe']],
  ['scope - affects more ppl', 'pf-scope', ['pf-magnitude']],
  ['reversibility - deaths cant be undone', 'pf-reversibility'],
  ['clarity of impact', 'pf-clarity'],
  ['strength of link - our ev is more direct', 'pf-strength-of-link'],
  ['prereq - econ stability before climate action', 'pf-prereq'],
  ['link in - we access their econ impact too', 'pf-link-in'],
  ['we outweigh', 'pf-outweighs'],
  ['collapse on C1 in summary', 'pf-collapse'],
  ['FW: CBA', 'pf-framework'],
  ['C1: sanctions cut Iranian oil revenue 50%', null],
  ['Iran enriched to 60% – IAEA 23', null],
]);

sheet('Con Case', 'neg', [
  ['TURN: sanctions actually increase prolif', 'pf-turn', ['da-link-turn']],
  ['NUQ - recession happening anyway', 'pf-non-unique', ['da-non-unique']],
  ['delink - res doesnt affect trade flows', 'pf-delink', ['da-no-link']],
  ['evidence ethics - card is miscut', 'pf-evidence-ethics'],
  ['paraphrased Smith 21 - card doesnt say that', 'pf-paraphrasing', ['pf-evidence-ethics']],
  ['mitigation not terminal D', 'pf-mitigation-vs-terminal'],
  ['paraphrase theory - should read cut cards', 'pf-paraphrase-theory'],
  ['disclosure theory - nothing on the wiki', 'pf-disclosure-theory', ['theory-disclosure']],
  ['not extended in summary - cant go for it in FF', 'pf-extensions-summary'],
  ['K - their case assumes western saviorism', 'pf-k-in-pf', ['ld-k-in-ld']],
  ['Saudi output cut 1M barrels', null],
  ['ask for the Smith card', null],
  ['GC: they conceded C2', null],
]);

// ----------------------------------------------------- parent-context cases

sheet('Cap K', 'aff', [
  ['no link', 'k-no-link', [], { parents: ['link - aff uses market incentives'] }],
]);
sheet('Politics DA', 'aff', [
  ['no link', 'da-no-link', [], { parents: ['plan costs PC - Senate GOP hates it'] }],
  ['non-u', 'da-non-unique', [], { parents: ['bill passes now – Politico'] }],
]);
sheet('States CP', 'aff', [
  ['perm', 'cp-perm-do-both', [], { parents: ['CP: 50 states do the plan'], note: 'bare "perm" under a CP text' }],
]);
sheet('T - Subsets', 'aff', [
  ['we meet', 't-we-meet', [], { parents: ['Interp: aff must reduce restrictions on all exports'] }],
]);
sheet('T - Subsets', 'neg', [
  ['reas bad - arbitrary', 't-competing-interps', ['theory-competing-interps-theory'], { parents: ['reasonability - good is good enough'] }],
]);
sheet('Condo', 'neg', [
  ['no', null, [], { parents: ['condo bad - strat skew'] }],
]);
sheet('Adv 1 - Econ', 'neg', [
  ['ext', null, [], { parents: ['econ decline -> war'] }],
]);

// ------------------------------------------------------ generic negatives

sheet(undefined, undefined, [
  ['', null],
  ['   ', null],
  ['x', null],
  ['?', null],
  ['extend', null],
  ['dropped', null],
  ['turn', null],
  ['ext Smith', null],
  ['cross apply', null],
  ['see above', null],
  ['same as 2AC #3', null],
  ['group 1-4', null],
  ['conceded', null],
  ['no warrant', null],
  ['card is from 2009', null],
  ['who is the author?', null],
  ['->', null],
  ['1.', null],
  ['ok', null],
  ['N/A', null],
  ['roadmap: T, CP, DA, case', null],
  ['1NC 5 off', null],
  ['2NR went for T', null, [], { note: 'round note, not an argument' }],
  ['RFD: aff didnt extend solvency', null, [], { note: 'hard neg: "solvency" in a decision note' }],
  ['prep: 2 min left', null],
  ['judge is a lay parent, go slow', null],
  ['read slower on tags', null],
  ['they ran out of time', null],
  ['CX: plan doesnt specify a timeframe?', null, [], { note: 'cx question, not a spec shell' }],
  ['cx - admitted no ev on Japan', null],
  ['CX: said the CP is condo', null, [], { note: 'hard neg: cx note with "condo"' }],
  ['CX: who funds it? "normal means"', null],
  ['they have no cards on this', null],
  ['ev is powertagged', null],
  ['1AR dropped the 2nd turn', null],
  ['answered in the overview', null],
  ['see doc', null],
  ['TBD', null],
  ['impact calc in the 2NR', null],
  ['blippy', null],
]);

sheet('Adv 1 - Trade', 'neg', [
  ['Perm residency for DACA recipients – Cato 18', null, [], { note: 'hard neg: "perm"' }],
  ['Russia links gas supply to sanctions relief', null, [], { note: 'hard neg: "links"' }],
  ['Turkey turns toward Russia', null, [], { note: 'hard neg: "turns"' }],
  ['fair trade deals boost exports', null, [], { note: 'hard neg: "fair"' }],
  ['the states sued over the mandate in 2022', null, [], { note: 'hard neg: "states"' }],
  ['capitalization of rural banks is low', null, [], { note: 'hard neg: "cap"' }],
  ['security council veto blocks action', null, [], { note: 'hard neg: "security"' }],
  ['Chinese market is unique for soybean exports', null, [], { note: 'hard neg: "unique"' }],
  ['WTO dispute settlement is frozen', null],
  ['tariffs raise consumer prices – Amiti 19', null],
  ['solar panel imports fell 30% – Bloomberg 22', null],
  ['Arctic shipping routes open by 2030', null],
  ['India buys Russian oil despite sanctions', null],
  ['lithium mining drains Andean aquifers', null],
  ['Medicaid expansion cut uninsured rates in KY', null],
  ['offshore wind permits backlogged at BOEM', null],
  ['drone strikes up 40% since 2020', null],
  ['ports are congested in Long Beach', null],
  ['plan only covers steel and aluminum', null],
  ['Mexico is now the top trading partner', null],
]);

sheet('Adv 2 - Courts', 'aff', [
  ['Court packing would end judicial independence', null, [], { note: 'hard neg: "court"' }],
  ['the reasonable person standard in tort law', null, [], { note: 'hard neg: "reasonable"' }],
  ['Kavanaugh is the swing vote', null],
  ['limits on standing block climate suits', null, [], { note: 'hard neg: "limits"' }],
  ['precedent from Brown v. Board', null],
  ['ground water contamination in Flint', null, [], { note: 'hard neg: "ground"' }],
  ['dispositional authority of the Bureau of Prisons', null, [], { note: 'hard neg: "dispositional"' }],
  ['executive orders on immigration were blocked', null],
]);

sheet('Case', 'neg', [
  ['the plan text says "substantially" twice', null],
  ['their solvency author works for the industry', null, [], { note: 'author indict, not stock' }],
  ['1AC Smith says 2030, not 2025', null],
  ['the advantage is about Europe, plan is domestic', null],
  ['aff cites a 2015 study', null],
  ['Brazil already has a similar program', null],
  ['only 12 countries signed', null],
  ['vaccine rates fell to 70%', null],
  ['ask: what is the enforcement agency', null],
  ['private prisons hold 8% of inmates', null, [], { note: 'hard neg: "private"' }],
  ['consulting firms got the contract – McKinsey', null, [], { note: 'hard neg: "consult"' }],
  ['delays at the FDA average 10 months', null, [], { note: 'hard neg: "delay"' }],
  ['process of ratification takes years in the EU', null, [], { note: 'hard neg: "process"' }],
  ['condition of bridges is poor – ASCE', null, [], { note: 'hard neg: "condition"' }],
  ['agents at the border report shortages', null, [], { note: 'hard neg: "agent"' }],
  ['the root of the problem is lack of nurses', null, [], { note: 'hard neg: "root"' }],
  ['their impact is a 2% GDP drop', null],
  ['brink: 3 more bank failures', null, [], { note: 'specific uq claim, borderline' }],
]);

sheet('Cap K', 'neg', [
  ['K of the mining industry in Chile', null],
  ['Marx 1867 on commodity fetishism', null],
  ['the alternative energy sector grew 9%', null, [], { note: 'hard neg: "alternative"' }],
  ['capital gains tax cut in 2017', null, [], { note: 'hard neg: "capital"' }],
]);

sheet('Politics DA', 'neg', [
  ['political capital index at a low', null],
  ['Senate recess starts Aug 1', null],
  ['the farm bill expires in Sept', null],
  ['GOP leader called the plan "dead on arrival"', null],
  ['midterm turnout among young voters', null],
]);

sheet('T - Subsets', 'neg', [
  ['their interp card is from a blog', null],
  ['"restrictions" means legal limits – Lexis 12', null, [], { note: 'definition card tag' }],
  ['2AC read 3 we meets', null],
  ['the topic committee rejected this wording', null],
]);

sheet('Framework', 'neg', [
  ['their 1AC is a poem', null],
  ['the aff cites Wilderson 10', null],
  ['ask what the ballot does in cx', null],
]);

sheet('Pro Case', 'aff', [
  ['C2: refugees flee to Jordan', null],
  ['3 million displaced – UNHCR', null],
  ['the con case has two contentions', null],
  ['in crossfire they said trade is down', null],
  ['Grand crossfire - they conceded the link', null],
]);

sheet('NC', 'neg', [
  ['unions represent 10% of workers', null],
  ['the AC read no definitions', null],
  ['minimum wage is $7.25 federally', null],
]);

// ------------------------------------- terse, on-sheet, non-stock entries

sheet('Econ DA', 'neg', [
  ['uq - econ strong now, jobs report beat', null, [], { note: 'neg uq claim, no stock id' }],
  ['UQ: consumer confidence rebounding', null],
  ['link - plan spikes energy prices', null, [], { note: 'specific link claim' }],
  ['I/L: higher prices cut manufacturing output', null],
  ['impact - China lashes out to divert attention', null, [], { note: 'scenario impact' }],
  ['2AC #4 conceded growth is up', null],
  ['ext Royal - diversionary war', null],
  ['their N/U ev is from 2022', null, [], { note: 'hard neg: comments on N/U ev' }],
]);

sheet('Politics DA', 'neg', [
  ['uq: Dems have the votes on the IRA fix', null],
  ['link: GOP hates the plan – Hill 3/2', null, [], { note: 'specific link card tag' }],
  ['impact: debt default -> global recession', null],
  ['thumpers dont spend PC - already priced in', null, [], { note: 'answer to thumpers; no stock id for it' }],
  ['their winners win ev is about Obama', null, [], { note: 'hard neg: mentions winners win' }],
]);

sheet('Spending DA', 'neg', [
  ['link: plan costs $200B over 10 yrs – CBO', null],
  ['bond markets panic over deficits', null],
  ['interest payments exceed defense budget', null],
]);

sheet('States CP', 'neg', [
  ['CP text: the 50 states should ban noncompetes', 'cp-states', [], { note: 'CP text itself' }],
  ['Ohio + Michigan already moving on this', null],
  ['state AGs can enforce – Gerken 12', null, [], { note: 'CP solvency card tag' }],
  ['NB is the politics DA', 'da-politics', [], { note: 'names the DA as the net benefit' }],
  ['their 2AC read no deficit to adv 2', null, [], { note: 'hard neg: "deficit"' }],
]);

sheet('Courts CP', 'neg', [
  ['SCOTUS legitimacy high – Gallup', null],
  ['CP solves adv 1 - ruling binds lower courts', null, [], { note: 'CP-specific solvency claim' }],
  ['perm links to politics', null, [], { note: 'neg answer to perm; not stock' }],
]);

sheet('Condo', 'aff', [
  ['they kicked the CP in the 2NR', null],
  ['3 conditional worlds in the 1NC', null, [], { note: 'violation fact' }],
  ['2NC read new CP', null],
]);

sheet('Cap K', 'aff', [
  ['K doesnt access our heg impact', null],
  ['the alt is "reject the aff"', null, [], { note: 'quoting their alt' }],
  ['their link is to the 1AC rhetoric', null],
  ['Wall Street donations to the plan sponsors', null],
]);

sheet('Cap K', 'neg', [
  ['alt: reject the aff in favor of class struggle', 'k-cap', [], { note: 'generic K thesis/alt names the K; specific link stories stay null' }],
  ['impact: cap causes extinction via warming – Foster', 'k-cap'],
  ['link: aff saves the market from crisis', null],
]);

sheet('Security K', 'neg', [
  ['link: aff calls Iran irrational', null],
  ['impact: endless war on terror', null],
  ['alt: reject threat construction', 'k-security'],
]);

sheet('T - Subsets', 'neg', [
  ['interp: aff must reduce restrictions on all products', null, [], { note: 'interp text, specific' }],
  ['violation: aff only does semiconductors', null],
  ['their def is from a 1998 law review', null],
  ['voters', null],
]);

sheet('T - Subsets', 'aff', [
  ['our def is from the topic paper', null],
  ['the neg has 4 DAs that link', null, [], { note: 'specific ground claim; borderline' }],
]);

sheet('Framework', 'neg', [
  ['interp: aff must defend USFG action', null, [], { note: 'FW interp text' }],
  ['violation: no plan', null],
  ['their offense is about the community, not the topic', null],
]);

sheet('Framework', 'aff', [
  ['our aff is about the topic - immigration detention', null],
  ['the neg read FW in 3 rounds this year', null],
]);

sheet('Adv 1 - Econ', 'neg', [
  ['their solvency ev is about Germany', null],
  ['plan takes 5 yrs to build plants', null],
  ['no ev that investors respond', null],
  ['1AC Lee 21 is an op-ed', null],
  ['inflation is falling already – BLS', null, [], { note: 'factual squo claim; not general sq solves' }],
]);

sheet('Adv 1 - Econ', 'aff', [
  ['Lee 21 is a professor at MIT', null],
  ['they conceded the I/L', null],
  ['ext Zhang - small business lending up', null],
  ['impact: 10M jobs lost', null],
]);

sheet('Adv 2 - Warming', 'neg', [
  ['China is building 100 coal plants a year', null, [], { note: 'fact behind an alt cause, not the arg' }],
  ['their tipping point ev is outdated', null],
  ['IPCC says 2.7C by 2100', null],
]);

sheet('Adv 1 - Heg', 'neg', [
  ['US has 750 bases abroad', null],
  ['China spends $300B on defense', null],
  ['allies are hedging toward Beijing', null],
]);

sheet('AC', 'aff', [
  ['C2: strikes empower workers', null],
  ['definitions: "just" = morally right', null],
  ['the NC conceded the value', null],
]);

sheet('NC', 'neg', [
  ['the AC has no framework justifications', null],
  ['C1: strikes harm patients', null],
  ['weigh: NC impacts first because they are certain', null, [], { note: 'specific weighing, borderline' }],
]);

sheet('Pro Case', 'aff', [
  ['C1: tariffs hurt farmers', null],
  ['soybean exports down 70%', null],
  ['in summary they dropped our C2 turn', null],
  ['ext Johnson - 300k jobs', null],
]);

sheet('Con Case', 'neg', [
  ['C1: sanctions hurt civilians', null],
  ['their author is a think tank funded by Exxon', null],
  ['Iran economy shrank 6%', null],
  ['FF: go for the humanitarian turn', null],
]);

sheet(undefined, undefined, [
  ['1AC', null],
  ['2AC', null],
  ['1NC', null],
  ['block', null],
  ['OV', null],
  ['impact', null],
  ['link', null],
  ['uq', null],
  ['a2', null],
  ['ans', null],
  ['ext tag', null],
  ['same', null],
  ['^^', null],
  ['...', null],
  ['3 min', null],
  ['speaker pts 28.5', null],
  ['Jordan + Lee (Westwood)', null],
  ['round 4 - aff', null],
  ['tournament: Berkeley', null],
  ['coach says go for case', null],
  ['email chain: team@example.com', null],
  ['ask for doc', null],
  ['flash the 2AC', null],
  ['missed this', null],
  ['didnt flow', null],
  ['they spread too fast', null],
  ['card cut off', null],
  ['tag: "plan solves"', null, [], { note: 'quoting a tag' }],
  ['ev comparison - ours is newer', null],
  ['new in the 2NR', 'theory-new-2nr-args', [], { note: '2AR call-out: reject new 2NR args' }],
  ['answered by our 2AC 2', null],
  ['no response', null],
  ['they never answered this', null],
  ['make them explain the link', null],
  ['ask CX: why now?', null],
]);

// -------------------------------------------------------------- holdout

/** Deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

(function markHoldout(): void {
  const order = out.map((_, i) => i);
  const rand = mulberry32(20261208);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  order.forEach((idx, k) => {
    if (k % 3 === 2) out[idx]!.holdout = true;
  });
})();

export const ARG_EVAL_CASES: ArgEvalCase[] = out;
