import type { Battle } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { evaluatePosition } from '../champions-coach/src/evaluation';
import { decisionLottery } from '../champions-coach/src/lottery';
import { rankCandidates, type Outcome } from '../champions-coach/src/matrix';
import { searchOneTurn, type Choice, type SnapshotScenario } from '../champions-coach/src/simulator';
import type { Side } from './coach';

export function moveCoverage(battle: Battle, side: Side, choices: Choice[], limit: number) {
  const slots = battle[side].active.map(mon => !mon || mon.fainted ? [] : mon.getMoveRequestData().moves);
  const types = choices.map(choice => choice.protocol.split(', ').map((action, slot) => {
    if (action.startsWith('switch ')) return 'switch';
    const [, move] = /^move (\d+)/.exec(action) ?? [];
    const requested = slots[slot]?.[Number(move) - 1];
    if (!requested) return null;
    const data = battle.dex.moves.get(requested.id);
    if (data.category !== 'Status') return 'attack';
    return data.stallingMove ? 'protect' : 'support';
  }));

  const representatives = ['attack', 'protect', 'support', 'switch'].flatMap(kind => {
    const matching = types.findIndex(pair => kind === 'attack' ? pair.every(type => type === 'attack' || !type) &&
      pair.includes('attack') : pair.includes(kind));
    const index = matching >= 0 ? matching : types.findIndex(pair => pair.includes(kind));
    return index < 0 ? [] : [choices[index]!];
  });
  const ordinary = choices.find(choice => !choice.protocol.includes(' mega'));
  const megas = [0, 1].map(slot => choices.find(choice => choice.protocol.split(', ')[slot]?.endsWith(' mega')));
  const required = [...new Set([ordinary, ...representatives, ...megas].filter(choice => choice !== undefined))];
  return [...new Set([...required, ...choices])].slice(0, Math.max(limit, required.length));
}

export function probeMoveAlternatives(side: Side, scenario: SnapshotScenario, legal: Choice[],
  baseline: Choice[], extra: number, timeMs: number) {
  const anchor = baseline.find(choice => !choice.protocol.includes(' mega'));
  const reply = scenario.opponentChoices?.[0];
  if (!anchor || !reply || !extra) return baseline;
  const actions = anchor.protocol.split(', ');
  // Compare changes to a single slot with the same partner and reply. Keep the
  // baseline coverage, including legal Mega pairs and defensive moves.
  const alternatives = legal.filter(choice => {
    const pair = choice.protocol.split(', ');
    return pair.filter((action, slot) => action === actions[slot]).length === 1;
  });
  if (!alternatives.length) return baseline;
  const candidates = [anchor, ...alternatives];
  const probe = searchOneTurn({ player: side, ownChoices: candidates,
    scenarios: [{ ...scenario, opponentChoices: [reply] }], allowReserves: true,
    timeMs, nodeBudget: candidates.length * 3, minSamples: 1, seed: 853 },
  new Map([[scenario.setId, 1]]), evaluatePosition);
  if (!probe.minimumSamplesComplete) return baseline;

  const scores = new Map(probe.rows.map(row => [row.ownProtocol, row.score]));
  const existing = new Set(baseline.map(choice => choice.protocol));
  const ranked = alternatives.filter(choice => !existing.has(choice.protocol))
    .sort((a, b) => scores.get(b.protocol)! - scores.get(a.protocol)!);
  const perSlot = actions.map((action, slot) => ranked.find(choice => choice.protocol.split(', ')[slot] !== action));
  const competitive = ranked.filter(choice => scores.get(choice.protocol)! >= scores.get(anchor.protocol)!);
  const additions = [...new Set([...perSlot, ...competitive].filter(choice => choice !== undefined))];
  return [...baseline, ...additions.slice(0, extra)];
}

export function chooseExpectedMove(rows: Outcome[], seed: number) {
  // Protocols identify actions even when display labels collide.
  const expected = rankCandidates(rows.flatMap(row => row.ownProtocol && row.replyProtocol ?
    [{ ...row, ownPair: row.ownProtocol, opponentReply: row.replyProtocol }] : [])).expected;
  const labels = new Map(rows.map(row => [row.ownProtocol, row.ownPair]));
  expected.sort((a, b) => b.value - a.value || a.protocol!.localeCompare(b.protocol!));
  const best = expected[0];
  if (!best) return null;

  // Scores run from -100 to +100. The one-point floor keeps the tolerance
  // well-defined around zero. Cap the pool so many weaker moves cannot crowd out the best.
  const tolerance = 0.03 * Math.max(1, Math.abs(best.value));
  const lottery = decisionLottery(expected.slice(0, 4).map(choice => ({ choice, value: choice.value, legal: true })),
    { seed, pointTolerance: tolerance, temperature: tolerance / 4 });
  const selected = lottery.selected!.choice;
  return { protocol: selected.protocol!, label: labels.get(selected.protocol)!, heuristic: selected.value,
    lottery: { best: best.value, tolerance, options: lottery.weights.filter(row => row.weight > 0)
      .map(row => ({ protocol: row.choice.protocol!, value: row.value, weight: row.weight })) } };
}

export function moveDecisionSeed(room: string, side: Side, turn: number, requestId: number | null) {
  let seed = 2166136261;
  for (const char of JSON.stringify([room, side, turn, requestId])) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return seed >>> 0;
}
