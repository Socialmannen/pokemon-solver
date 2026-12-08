import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PRNG } from 'pokemon-showdown';
import { extractChannelMessages } from 'pokemon-showdown/dist/sim/battle.js';
import { frozenPolicies } from './experiment-policy';
import { type LeaguePolicy } from './league-policy';
import { battleSeed, playPair, scramble, type Job } from './paired-match';
import type { Entry } from './training-pool';
import { testTeamPool } from './league-team-pool';
import { holdoutRoster, loadLeaguePriors } from './value-league';

// Keep the Bun extension server's modules out of the standalone CLI's type graph.
const fromCoach = (module: string) => require('../../champions-showdown-local/' + module);
const { recommend } = fromCoach('coach.ts');
const { trainingModel, trainingCatalog } = fromCoach('training-profile.ts');
const { version, format, officialCapture, readObservation } = fromCoach('extension/protocol.mjs');
const { preliminaryMoves } = fromCoach('preliminary.ts');
const [modelArg = '8', countArg = '2', timing = '--probe', sourceMode = '--complete-priors'] = Bun.argv.slice(2);
const generation = Number(modelArg);
const count = Number(countArg);
if (![generation, count].every(value => Number.isSafeInteger(value) && value > 0) || count > 16 ||
    !['--probe', '--full'].includes(timing) || !['--complete-priors', '--infer-missing'].includes(sourceMode)) {
  throw new Error('Provide a saved generation and 1–16 pairs for the production coverage probe');
}
const folder = 'runs/value-league';
const modelPath = join(folder, 'model-' + generation + '.json');
const challenger = await Bun.file(modelPath).json() as LeaguePolicy;
const { priors } = await loadLeaguePriors();
const { pool, id: teamPool, smogon } = await testTeamPool(priors);
const catalog = trainingCatalog(smogon ?? { format, opponentSets: priors.map(set =>
  ({ ...set, weight: Math.min(1, set.setWeight), completeness: 'complete' })) });
const reconstructionMs = timing === '--full' ? 5_000 : 350;
const searchMs = timing === '--full' ? 8_000 : 250;
const report = join(folder, 'production-reference-' + generation + (timing === '--full' ? '-full' : '') +
  (sourceMode === '--infer-missing' ? '-inferred' : '') + '-' + teamPool.slice(-16) + '.jsonl');
if (existsSync(report)) throw new Error('This frozen checkpoint already has a production reference probe');
const records = [];
for (let id = 0; id < count; id++) {
  const seed = scramble(38955, id, 0x4a8229e6);
  const rng = new PRNG(battleSeed(seed));
  const team = () => {
    for (;;) {
      const roster = pool.drawTeam(rng);
      if (holdoutRoster(roster)) return roster;
    }
  };
  const teams: Job['teams'] = [team(), team()];
  const job: Job = { id, stage: 'holdout', teams, seed, candidate: frozenPolicies[0]!, opponent: frozenPolicies[0]!,
    maxTurns: 120, valuePriors: priors,
    league: { candidate: challenger, collect: false } };
  const counters = { simulated: 0, preliminary: 0, unavailable: 0 };
  const causes: Record<string, number> = {};
  const inferred = new Map<string, ReturnType<typeof trainingCatalog>>();
  let score: number | null = null;
  let error: string | null = null;
  let requestId = 0;
  try {
    const played = playPair(job, (battle, side, options) => {
      const own = teams[side === 'p1' ? 0 : 1];
      const lines = extractChannelMessages(battle.log.join('\n'), [0])[0]!;
      const source = { room: 'battle-gen9championsvgc2026regmd-' + (1000 + id), tab: officialCapture, capture: officialCapture };
      const cutoff = { turn: battle.turn, through: lines.length, requestId: ++requestId };
      const observed = { version, source, cutoff, side, lines, own: { ...cutoff, source, side,
        request: structuredClone(battle[side].activeRequest) } };
      const expected = { ...source, ...cutoff, side };
      const state = readObservation(observed, expected);
      let advice;
      try {
        if (sourceMode === '--infer-missing' && !inferred.has(side)) {
          const other = side === 'p1' ? 'p2' : 'p1';
          const roster = state.events.flatMap((line: string) => {
            const [, event, player, details] = line.split('|');
            return event === 'poke' && player === other && details ? [details.split(',')[0]!] : [];
          });
          const variants = pool.inferRoster(roster, new PRNG(battleSeed(scramble(seed, requestId, 0x7fb26513))));
          const extra = trainingCatalog({ format, opponentSets: variants.map(set =>
            ({ ...set, weight: 1, completeness: 'complete' })) });
          const extended = new Map(catalog);
          for (const [species, sets] of extra) if (!extended.has(species)) extended.set(species, sets);
          inferred.set(side, extended);
        }
        advice = recommend(trainingModel(own, inferred.get(side) ?? catalog, state), observed, expected, undefined,
          { reconstructionMs: 350, searchMs: 250, allowPartialReconstruction: true });
      } catch (problem) {
        const key = problem instanceof Error && problem.constructor.name === 'MissingOpponentHypotheses' ?
          'catalog-coverage' : 'model-error';
        causes[key] = (causes[key] ?? 0) + 1;
      }
      if (advice?.status === 'complete' && options.some(option => option.protocol === advice.recommendation.protocol)) {
        counters.simulated++;
        return advice.recommendation.protocol;
      }
      const fallback = preliminaryMoves(own, state, advice?.reason ?? 'No compatible hypothesis');
      if (advice?.status && advice.status !== 'complete') causes[advice.status] = (causes[advice.status] ?? 0) + 1;
      if (fallback && options.some(option => option.protocol === fallback.recommendation.protocol)) {
        counters.preliminary++;
        return fallback.recommendation.protocol;
      }
      counters.unavailable++;
      throw new Error('Standard coach abstained at ' + side + ' turn ' + battle.turn);
    });
    if (played.games.every(game => game.score !== null)) score = played.games.reduce((sum, game) => sum + game.score!, 0) / 2;
  } catch (cause) {
    error = String(cause);
  }
  const record = { generation, id, seed, score, ...counters, causes, error, reconstructionMs, searchMs };
  appendFileSync(report, JSON.stringify(record) + '\n');
  records.push(record);
}
console.log(JSON.stringify({ records, note: 'Coverage probe only; not a promotion test' }));
