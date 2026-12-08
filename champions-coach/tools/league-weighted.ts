import { PRNG, type Battle } from 'pokemon-showdown';
import { enumerateChoices, enumerateReplacements, otherSide, type Player } from '../src/choices';
import { playWithOdds, type Draw } from '../src/showdown-odds';
import { predictValue, type valueEncoder, type ValueNet } from '../src/value-net';

export const weightedPlay = {
  variant: 'open-team-weighted-v1',
  openingTurns: 2,
  ownChoices: 3,
  opponentReplies: 2,
  exactChanceSplits: 2,
  damageStrata: 2,
} as const;

export function weightedTurnValue(
  snapshot: string, pair: Record<Player, string>, seed: [number, number, number, number],
  score: (battle: Battle) => number, maxSplits: number = weightedPlay.exactChanceSplits,
) {
  function visit(splits: Draw[]): number | undefined {
    const result = playWithOdds(snapshot, pair, [], undefined, { seed, splits, maxSplits, stratifyDamage: true });
    if (result.kind === 'leaf') return score(result.battle);
    if (result.kind === 'unresolved') return undefined;
    let value = 0;
    for (const outcome of result.outcomes) {
      const child = visit([...splits, { key: result.key, value: outcome.value }]);
      if (child === undefined) return undefined;
      value += outcome.probability * child;
    }
    return value;
  }
  return visit([]);
}

/** League games in this mode disclose full teams to the simulated agents.
 * The evaluator still receives the same own-side and public features as the coach.
 * The simulated continuation uses an independent seed, never the match RNG. */
export function weightedLeagueDecision(battle: Battle, side: Player, protocols: readonly string[], net: ValueNet,
  encode: ReturnType<typeof valueEncoder>, searchRng: PRNG) {
  const opponent = otherSide(side);
  const phase = battle[opponent].requestState;
  const replies: string[] = [...new Set(phase === 'move' ?
    enumerateChoices(battle, opponent, true, true).map(choice => choice.protocol) : phase === 'switch' ?
      enumerateReplacements(battle, opponent).map(choice => choice.protocol) : [''])].sort();
  if (protocols.length < 2 || !replies.length) return undefined;
  const samples = [];
  while (samples.length < weightedPlay.opponentReplies && replies.length) {
    samples.push({
      reply: replies.splice(searchRng.random(replies.length), 1)[0]!,
      seed: Array.from({ length: 4 }, () => searchRng.random(65536)) as [number, number, number, number],
    });
  }
  const snapshot = JSON.stringify(battle.toJSON());
  const score = (next: Battle) => next.ended ?
    (!next.winner ? 0 : next.winner === next[side].name ? 100 : -100) :
    200 * predictValue(net, encode(next, side)) - 100;
  let best: { protocol: string; value: number } | undefined;
  for (const protocol of protocols) {
    let value = 0;
    for (const { reply, seed } of samples) {
      const pair = side === 'p1' ? { p1: protocol, p2: reply } : { p1: reply, p2: protocol };
      const estimate = weightedTurnValue(snapshot, pair, seed, score);
      if (estimate === undefined) return undefined;
      value += estimate / samples.length;
    }
    if (!best || value > best.value) best = { protocol, value };
  }
  return best;
}
