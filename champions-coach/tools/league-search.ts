import { PRNG, type Battle } from 'pokemon-showdown';
import { enumerateChoices, enumerateReplacements, otherSide, type Player } from '../src/choices';
import { rankCandidates } from '../src/matrix';
import { searchOneTurn, type Choice } from '../src/simulator';
import { predictValue, type valueEncoder, type ValueNet } from '../src/value-net';
import { battleSeed, scramble } from './paired-match';

export function searchLeagueDecision(battle: Battle, side: Player, ownChoices: Choice[], net: ValueNet,
  encode: ReturnType<typeof valueEncoder>, seed: number, replyOverride?: Choice[]) {
  const opponent = otherSide(side);
  const request = battle[opponent].requestState;
  const replies: Choice[] = replyOverride ?? (
    request === 'move' ? enumerateChoices(battle, opponent, true, true) :
    request === 'switch' ? enumerateReplacements(battle, opponent) :
    [{ id: 'Wait', protocol: '', weight: 1 }]
  );
  if (!ownChoices.length || !replies.length) return undefined;
  const weights = replies.map(reply => reply.weight * Math.exp(-(reply.policyPenalty ?? 0)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!(total > 0)) return undefined;
  // Sample the response distribution once and use it for every candidate, including switches and Protect.
  const rng = new PRNG(battleSeed(scramble(seed, 0, 0xe513c6e7)));
  const sampled = new Map<string, Choice>();
  const strata = Math.min(4, replies.length);
  if (replies.length <= strata) {
    replies.forEach((reply, index) => sampled.set(reply.protocol, { ...reply, weight: weights[index]! }));
  } else {
    for (let i = 0; i < strata; i++) {
      let n = (i + rng.random()) / strata * total;
      const index = weights.findIndex(weight => (n -= weight) < 0);
      const reply = replies[index < 0 ? replies.length - 1 : index]!;
      const count = sampled.get(reply.protocol)?.weight ?? 0;
      sampled.set(reply.protocol, { ...reply, weight: count + 1 });
    }
  }
  const result = searchOneTurn({
    player: side, ownChoices, allowReserves: true, scenarios: [
      { setId: 'open-teams', battle: battle.toJSON(), opponentChoices: [...sampled.values()] },
    ],
    seed, minSamples: 2, sampleLimit: 2, timeMs: 1_800, nodeBudget: ownChoices.length * sampled.size * 12,
  }, new Map([['open-teams', 1]]), (_, player, next) => ({
    total: 200 * predictValue(net, encode(next, player)) - 100,
  }));
  if (!result.rows.length) return undefined;
  const ranked = rankCandidates(result.rows.map(row => ({
    ...row, ownPair: row.ownProtocol, opponentReply: row.replyProtocol,
  }))).expected;
  return { protocol: ranked[0]?.protocol, ranked, samples: result.samplesPerBranch, replies: sampled.size,
    elapsedMs: result.elapsedMs };
}
