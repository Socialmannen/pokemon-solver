import { enumerateChoices, enumerateReplacements } from '../champions-coach/src/choices';
import { decisionRng } from '../champions-coach/src/lottery';
import { previewOrders, previewProtocol } from '../champions-coach/src/preview';
import { battleSeed, scramble } from '../champions-coach/tools/paired-match';
import { applyStep, publicLog, sides, start, type Set, type Side } from './coach';
import { ownRequest, publicProtocol } from './extension/protocol.mjs';
import { fixturesModel } from './test/fixtures';

const candidate = { name: 'local-weighted-2.4', power: 2.4 };
const frozen = [{ name: 'local-exponent-1', power: 1 }, { name: 'local-exponent-4.8', power: 4.8 }];
type Policy = typeof candidate;
type Offer = { protocol: string; weight: number; penalty: number };
type View = { request: ReturnType<typeof ownRequest>; publicEvents: string[]; offers: Offer[] };

export function chooseLocal(view: View, policy: Policy, random: number) {
  if (!view.offers.length || !(random >= 0 && random < 1)) throw new Error('No local choice');
  const minPenalty = Math.min(...view.offers.map(offer => offer.penalty));
  const mass = view.offers.map(choice => choice.penalty === minPenalty ? choice.weight ** policy.power : 0);
  let roll = random * mass.reduce((sum, weight) => sum + weight, 0);
  for (const [index, weight] of mass.entries()) {
    roll -= weight;
    if (roll < 0) return view.offers[index]!.protocol;
  }
  throw new Error('No positive local choice');
}

function runMatch(teams: [Set[], Set[]], side: Side, rival: Policy, seed: number, maxTurns: number, timeMs: number) {
  const battle = start(teams[0], teams[1], 'p1', battleSeed(seed));
  const policy = { p1: side === 'p1' ? candidate : rival, p2: side === 'p2' ? candidate : rival };
  const random = { p1: decisionRng(scramble(seed, 0, 0x5517adc3)), p2: decisionRng(scramble(seed, 1, 0x5517adc3)) };
  const started = performance.now();
  const steps = [];
  while (!battle.ended && battle.turn <= maxTurns && steps.length < maxTurns * 8 && performance.now() - started < timeMs) {
    const commands: Partial<Record<Side, string>> = {};
    const turn = battle.turn;
    const request = battle.requestState;
    const from = battle.log.length;
    const visible = publicProtocol(publicLog(battle));
    for (const player of sides) {
      const own = battle[player];
      if (!own.requestState) continue;
      const playerRequest = ownRequest(own.activeRequest, player);
      const choices = playerRequest.mode === 'teampreview' ?
        previewOrders(playerRequest.side.pokemon.length).map(order => ({
          protocol: previewProtocol(order),
          weight: 1 + order.slice(0, 2).filter(index => playerRequest.side.pokemon[index]?.moves?.some((move: string) =>
            ['fakeout', 'tailwind', 'trickroom', 'followme', 'ragepowder'].includes(move))).length * 0.2,
        })) : playerRequest.mode === 'switch' ? enumerateReplacements(battle, player) : enumerateChoices(battle, player, true);
      const offers = choices.map(choice => ({ protocol: choice.protocol, weight: choice.weight,
        penalty: 'policyPenalty' in choice ? Number(choice.policyPenalty ?? 0) : 0 }));
      // The policy receives the requesting player's projection and protocol offers.
      commands[player] = chooseLocal({ request: playerRequest, publicEvents: visible, offers }, policy[player], random[player].random());
    }
    applyStep(battle, commands);
    steps.push({ turn, request, commands, events: publicProtocol(publicLog(battle)).slice(visible.length),
      simulatorLogAdvanced: battle.log.length > from });
  }
  const outcome = battle.ended ? battle.winner ? Number(battle.winner === side) : 0.5 : null;
  const timeout = battle.ended ? null : performance.now() - started >= timeMs ? 'wall-clock' : 'turn-or-step-cap';
  return { candidateSide: side, winner: battle.ended ? battle.winner || 'tie' : null, outcome, timeout, steps };
}

export function runLeague(options: { localAutoplay: boolean; pairs: number; seed: number; maxTurns: number; timeMs: number }) {
  if (!options.localAutoplay) throw new Error('Local autoplay is disabled. Pass --local-autoplay for isolated simulator tests.');
  const { pairs, seed, maxTurns, timeMs } = options;
  if (!Number.isSafeInteger(pairs) || pairs < 1 || pairs > 500 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isSafeInteger(maxTurns) || maxTurns < 1 || !Number.isFinite(timeMs) || timeMs <= 0) throw new Error('Invalid local league limits');
  const records = [];
  for (const [rivalIndex, rival] of frozen.entries()) for (let pair = 0; pair < pairs; pair++) {
    const matchSeed = scramble(seed, pair + rivalIndex * pairs, 0x6135fc83);
    const teams: [Set[], Set[]] = [fixturesModel.own, fixturesModel.hypotheses[pair % fixturesModel.hypotheses.length]!.opponent];
    const legs = sides.map(side => runMatch(teams, side, rival, matchSeed, maxTurns, timeMs));
    records.push({ rival: rival.name, pair, seed: matchSeed, legs });
  }
  const summary = frozen.map(rival => {
    const legs = records.filter(record => record.rival === rival.name);
    const completed = legs.filter(pair => pair.legs.every(leg => leg.outcome !== null));
    const games = completed.flatMap(pair => pair.legs);
    const wins = games.filter(game => game.outcome === 1).length;
    const draws = games.filter(game => game.outcome === 0.5).length;
    const score = games.length ? (wins + draws / 2) / games.length : null;
    const radius = Math.sqrt(Math.log(40) / (2 * completed.length));
    const difference = (p: number) => p > 0 && p < 1 ? 400 * Math.log10(p / (1 - p)) : null;
    const bounds = score === null ? null : [Math.max(0, score - radius), Math.min(1, score + radius)];
    return { rival: rival.name, pairs: completed.length, timeouts: legs.flatMap(pair => pair.legs).filter(leg => leg.timeout).length,
      wins, draws, losses: games.length - wins - draws, score, paired95Bound: bounds,
      relativeLocalRating: score === null ? null : difference(score), relativeLocalRatingBounds: bounds?.map(difference) ?? null };
  });
  return { candidate: candidate.name, options, summary, records };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const get = (flag: string, fallback: string) => args.includes(flag) ? args[args.indexOf(flag) + 1]! : fallback;
  const report = runLeague({ localAutoplay: args.includes('--local-autoplay'), pairs: Number(get('--pairs', '8')),
    seed: Number(get('--seed', '6625')), maxTurns: Number(get('--max-turns', '200')), timeMs: Number(get('--time-ms', '5000')) });
  const log = get('--log', './league-' + Date.now() + '.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(log, JSON.stringify(report) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ candidate: report.candidate, summary: report.summary, log }, null, 2));
  if (report.summary.some(row => row.timeouts)) process.exitCode = 1;
}
