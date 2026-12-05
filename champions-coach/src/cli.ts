import { readFile } from 'node:fs/promises';
import { evaluatePosition, rankCandidates, scenarioSensitivity } from './evaluation';
import { mixedMaximin } from './matrix';
import { updateSetWeights } from './inference';
import { searchOneTurn } from './simulator';
import type { InputFile } from './types';

const EXPECTED_REVISION = '7aa073fb2e466ad984fa24619312f87e42543a46';

function assertInput(value: unknown): asserts value is InputFile {
  if (!value || typeof value !== 'object') throw new Error('Input must be a JSON object');
  const data = value as Partial<InputFile>;
  if (data.schemaVersion !== 1 || data.format !== '[Gen 9 Champions] VGC 2026 Reg M-D') throw new Error('Unsupported input schema or format');
  if (data.simulatorRevision !== EXPECTED_REVISION) throw new Error('Input snapshot uses a different Showdown revision');
  if (data.player !== 'p1' && data.player !== 'p2') throw new Error('Invalid player');
  if (!Array.isArray(data.opponentSets) || !Array.isArray(data.evidence)) throw new Error('opponentSets and evidence are required');
  if (data.opponentSets.some(set => set.completeness === 'partial' || !set.evs || !set.nature || !set.ability || typeof set.item !== 'string')) {
    throw new Error('Complete set hypotheses require a spread, nature, ability and item. Put partial data in partialProfiles.');
  }
  if (new Set(data.opponentSets.map(set => set.id)).size !== data.opponentSets.length ||
      data.opponentSets.some(set => !Number.isFinite(set.weight) || set.weight < 0)) throw new Error('Invalid or duplicate set weights');
  if (!data.position || !Array.isArray(data.position.p1) || !Array.isArray(data.position.p2)) throw new Error('position.p1 and position.p2 are required');
}

const args = process.argv.slice(2);
const getFlag = (name: string, fallback: string) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1] ?? '';
};
const inputPath = getFlag('--input', '');

if (args[0] !== 'analyze' || !inputPath) {
  console.error('Usage: bun run analyze -- --input <analysis.json> [--time-ms 5000] [--node-budget 100000] [--max-depth 3] [--seed 42] [--json]');
  process.exitCode = 2;
} else {
  try {
    const input: unknown = JSON.parse(await readFile(inputPath, 'utf8'));
    assertInput(input);
    const total = input.opponentSets.reduce((sum, set) => sum + set.weight, 0);
    if (!total) throw new Error('At least one opponent set must have positive prior weight');
    const posterior = updateSetWeights(input.opponentSets.map(set => ({ ...set, weight: set.weight / total })), input.evidence);
    if (!posterior.some(set => set.weight > 0)) throw new Error('Observed evidence excludes every supplied complete set hypothesis.');
    const setWeights = new Map(posterior.map(set => [set.id, set.weight]));
    const config = input.search;
    const search = config && searchOneTurn({
      player: input.player,
      expectedFormat: 'gen9championsvgc2026regmd',
      hypotheses: posterior,
      ownChoices: config.ownChoices,
      scenarios: config.scenarios,
      timeMs: Number(getFlag('--time-ms', String(config.timeMs ?? 5000))),
      nodeBudget: Number(getFlag('--node-budget', String(config.nodeBudget ?? 100000))),
      maxDepth: Number(getFlag('--max-depth', String(config.maxDepth ?? 3))),
      minSamples: config.samplesPerRound ?? 4,
      seed: Number(getFlag('--seed', String(config.seed ?? 42))),
      tactical: !args.includes('--hp-only'),
    }, setWeights, args.includes('--hp-only')
      ? (position, player) => {
        const hp = (side: typeof position.p1) => side.reduce((sum, pokemon) => sum + pokemon.hp / pokemon.maxHp, 0) / 2;
        return { total: 99 * (hp(position[player]) - hp(position[player === 'p1' ? 'p2' : 'p1'])) };
      }
      : evaluatePosition);
    const rows = search ? (search.minimumSamplesComplete ? search.rows : []) :
      (input.candidateValues ?? []).map(row => ({ ...row, setWeight: setWeights.get(row.setId) ?? 0 }));
    const ranking = rankCandidates(rows);
    const stateScore = evaluatePosition(input.position, input.player);
    const { rows: _searchRows, ...coverage } = search ?? { rows: [] };
    const report = {
      status: search ? (search.minimumSamplesComplete ? 'complete' : 'incomplete') : 'imported-one-ply-outcomes',
      format: input.format,
      simulatorRevision: EXPECTED_REVISION,
      scoreType: 'heuristic advantage score',
      positionValue: stateScore,
      partialProfiles: input.partialProfiles ?? [],
      dataSource: input.dataSource,
      posteriorSets: posterior.map(({ weight, ...set }) => ({ ...set, probability: weight })),
      search: search ? coverage : null,
      scope: config?.ownChoices || config?.scenarios.some(scenario => scenario.opponentChoices) ? 'supplied choice lists' : 'enumerated moves and targets',
      continuation: search ? 'sampled legal move pairs from each side’s own request' : null,
      expectedChoice: ranking.expected[0] ?? null,
      robustChoice: search ? ranking.robust[0] ?? null : null,
      expectedRanking: ranking.expected,
      robustRanking: search ? ranking.robust : [],
      uniformReplyChoice: rankCandidates(rows.map(row => ({ ...row, opponentReplyWeight: 1 }))).expected[0] ?? null,
      strongestReplyForExpected: ranking.expected[0]?.worstReply ?? null,
      strongestReplyForRobust: search ? ranking.robust[0]?.worstReply ?? null : null,
      sensitivity: scenarioSensitivity(rows),
      mixedMaximin: search ? mixedMaximin(rows) : null,
    };
    console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : [
      'Fördelspoäng för sparat läge ' + stateScore.total.toFixed(1),
      search ? 'Sökdjup ' + search.depth + ', djupaste gren ' + search.deepest + ', ' + search.simulatedTurns + ' simulerade turer på ' + search.elapsedMs + ' ms, ' + search.samplesPerBranch + ' kompletta prov per kombination, ' + search.totalBranches + ' kombinationer (' + report.scope + ')' : 'Importerade poäng',
      ...([['Förväntat val', report.expectedChoice], ['Robust val', report.robustChoice]] as const).map(([label, choice]) =>
        choice ? label + '  ' + choice.ownPair + ' (' + choice.value.toFixed(2) + '). Straffande svar  ' + choice.worstReply.opponentReply :
          label + ' saknas'),
      ...(report.mixedMaximin ? ['Blandat val  ' + report.mixedMaximin.strategy.map(choice => choice.ownPair + ' ' + (choice.probability * 100).toFixed(2) + ' %').join(', ') + '. Optimeringsgap ' + report.mixedMaximin.gap.toFixed(3)] : []),
      ...report.sensitivity.flatMap(scenario => scenario.changes.map(change =>
        'Vid vikt ' + (change.weight * 100).toFixed(1) + ' % för ' + scenario.setId + ' ändras valet från ' + change.from + ' till ' + change.to)),
    ].join('\n'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}





