import { enumerateChoices } from '../../champions-coach/src/choices';
import { evaluatePosition } from '../../champions-coach/src/evaluation';
import { rankCandidates } from '../../champions-coach/src/matrix';
import { searchOneTurn } from '../../champions-coach/src/simulator';
import { applyStep, formatid, start } from '../coach';
import { damageShortlist } from '../damage-shortlist';
import { fixturesModel } from './fixtures';

const sorted = (choices: ReturnType<typeof enumerateChoices>) => choices.sort((a, b) =>
  (a.policyPenalty ?? 0) - (b.policyPenalty ?? 0) || b.weight - a.weight || a.protocol.localeCompare(b.protocol));
const weights = new Map([['bulky', 2 / 3], ['faster', 1 / 3]]);
const seed = 116;

function scenarios(hp: [number, number], set: string) {
  const { hypotheses, own } = fixturesModel;
  const side = structuredClone(own);
  if (set === 'rain') side[0]!.moves[0] = 'Hydro Pump';
  if (set === 'physical') side[1]!.item = 'Choice Band';
  return [...weights].map(([id, weight], index) => {
    const opponent = structuredClone(hypotheses[index]!.opponent);
    if (set === 'vest') opponent[0]!.item = 'Assault Vest';
    const battle = start(side, opponent, 'p1', [12, 23, 34, 45]);
    applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
    // A common public HP reading, with potentially different actual HP between hypotheses.
    for (const [slot, value] of hp.entries()) {
      const target = battle.p2.active[slot]!;
      target.hp = Math.floor(target.maxhp * value / 100);
    }
    return { id, battle, weight };
  });
}

function compare(label: string, hp: [number, number], variant: string) {
  const states = scenarios(hp, variant);
  const battle = states[0]!.battle;
  const orders = states.map(state => new Set(enumerateChoices(state.battle, 'p1', true).map(choice => choice.protocol)));
  const legal = sorted(enumerateChoices(battle, 'p1', true)).filter(choice =>
    orders.every(order => order.has(choice.protocol)));
  const opponents = states.map(({ id, battle }) => ({ setId: id, battle: battle.toJSON(),
    opponentChoices: sorted(enumerateChoices(battle, 'p2', true, true)).slice(0, 6) }));
  const observedHp = { p1: [{ min: 100, max: 100 }, { min: 100, max: 100 }],
    p2: hp.map(value => ({ min: value - 1, max: value })) };
  const run = (choices: typeof legal, timeMs: number, samples: number, searchSeed: number) =>
    searchOneTurn({ player: 'p1', ownChoices: choices, scenarios: opponents, maxDepth: 1,
      timeMs, minSamples: 2, nodeBudget: choices.length * 12 * samples, seed: searchSeed,
      allowReserves: true, expectedFormat: formatid, observedHp }, weights, evaluatePosition);

  let start = performance.now();
  const baseline = legal.slice(0, 6);
  const standard = run(baseline, 8_000, 5, seed);
  const standardMs = performance.now() - start;
  start = performance.now();
  const selected = damageShortlist(legal, 6, 'p1', states, start + 120);
  const experiment = run(selected, 8_000 - (performance.now() - start), 5, seed);
  const experimentMs = performance.now() - start;
  const union = [...new Set([...baseline, ...selected])];
  // Independent RNG and more observations per branch on the same opponent shortlist.
  const reference = run(union, 30_000, 50, seed + 1);
  const best = (search: typeof reference) => rankCandidates(search.rows).robust[0]!;
  const oracle = rankCandidates(reference.rows).robust;
  const report = (search: typeof reference, ms: number) => {
    const action = best(search).protocol;
    return { action, ms: Math.round(ms), samples: search.samplesPerBranch, within8s: ms <= 8_000,
      referenceRegret: Number((oracle[0]!.value - oracle.find(row => row.protocol === action)!.value).toFixed(3)) };
  };
  return { label, promotions: selected.filter(choice => !baseline.includes(choice)).map(choice => choice.protocol),
    baseline: report(standard, standardMs), experiment: report(experiment, experimentMs),
    reference: { action: oracle[0]!.protocol, samples: reference.samplesPerBranch, ownPairs: union.length } };
}

for (const [label, hp, set] of [
  ['full HP', [100, 100], 'normal'],
  ['damaged in rain', [30, 55], 'rain'],
  ['Assault Vest', [42, 85], 'vest'],
  ['Choice Band', [68, 39], 'physical'],
] as const) {
  console.log(JSON.stringify(compare(label, [...hp], set)));
}
