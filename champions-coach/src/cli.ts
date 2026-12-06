import { readFile } from 'node:fs/promises';
import { evaluatePosition, rankCandidates, scenarioSensitivity } from './evaluation';
import { hiddenSetPolicyValue, mixedMaximin } from './matrix';
import { calibratedWin, decisionLottery, type LotteryOptions } from './lottery';
import { rankPreview, type PreviewInput } from './preview';
import { updateSetWeights } from './inference';
import { searchOneTurn } from './simulator';
import { prepareReplay } from './replay';
import { prepareVideoDecision, verifyVideoPublication } from './video-decision';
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
const replayPath = getFlag('--replay', '');
const replayContextPath = getFlag('--replay-context', '');
const videoMode = args.includes('--video-decision');
const publicationPath = getFlag('--video-publication-context', '');
const optionalNumber = (name: string) => args.includes(name) ? Number(getFlag(name, 'NaN').trim() || 'NaN') : undefined;
const policySeed = optionalNumber('--policy-seed');
async function readLotteryOptions(): Promise<LotteryOptions | undefined> {
  const flags = ['--temperature', '--point-tolerance', '--relative-limit', '--win-floor', '--calibration'];
  if (policySeed === undefined) {
    if (flags.some(flag => args.includes(flag))) throw new Error('Lottery options require --policy-seed');
    return undefined;
  }
  let calibration;
  if (args.includes('--calibration')) {
    calibration = JSON.parse((await readFile(getFlag('--calibration', ''), 'utf8')).trim());
    if (calibration?.schemaVersion !== 1 || typeof calibration.source !== 'string' || !calibration.source.trim() ||
        typeof calibration.probabilities !== 'object' || !calibration.probabilities || Array.isArray(calibration.probabilities)) {
      throw new Error('Expected calibration schemaVersion 1, source and calibrated probabilities by exact protocol');
    }
  } else if (args.includes('--win-floor')) {
    throw new Error('--win-floor requires --calibration. Use --point-tolerance for heuristic scores.');
  }
  return { seed: policySeed, temperature: optionalNumber('--temperature'), pointTolerance: optionalNumber('--point-tolerance'),
    relativeLimit: optionalNumber('--relative-limit'), winFloor: optionalNumber('--win-floor'), calibration };
}

if (args[0] === 'preview' && inputPath) {
  try {
    const input = JSON.parse((await readFile(inputPath, 'utf8')).trim()) as PreviewInput;
    console.log(JSON.stringify(rankPreview(input, await readLotteryOptions()), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (args[0] !== 'analyze' || !inputPath) {
  console.error('Usage: bun run src/cli.ts <analyze|preview> --input <file.json> [--replay observations.jsonl --replay-context context.json [--video-decision]] [--policy-seed 96] [--allow-reserves] [--json]');
  process.exitCode = 2;
} else {
  await analyze();
}

async function analyze() {
  try {
    const lotteryOptions = await readLotteryOptions();
    const base: unknown = JSON.parse(await readFile(inputPath, 'utf8').then(text => text.trim()));
    assertInput(base);
    if ((videoMode || args.includes('--replay') || args.includes('--replay-context')) && (!replayPath || !replayContextPath)) {
      throw new Error('Replay requires both --replay and --replay-context');
    }
    const observations = replayPath ? await readFile(replayPath, 'utf8') : undefined;
    const replayContext: unknown = replayPath ? JSON.parse((await readFile(replayContextPath, 'utf8')).trim()) : undefined;
    const video = videoMode ? prepareVideoDecision(base, observations!, replayContext) : undefined;
    const replay = !videoMode && observations !== undefined ? prepareReplay(base, observations, replayContext) : undefined;
    if (video?.status === 'abstained') {
      console.log(args.includes('--json') ? JSON.stringify(video, null, 2) : 'Avstår från dragråd: ' + video.reason);
      process.exitCode = 1;
      return;
    }
    const input: InputFile = video?.input ?? replay?.input ?? base;
    const total = input.opponentSets.reduce((sum, set) => sum + set.weight, 0);
    if (!total) throw new Error('At least one opponent set must have positive prior weight');
    const posterior = updateSetWeights(input.opponentSets.map(set => ({ ...set, weight: set.weight / total })), input.evidence);
    if (!posterior.some(set => set.weight > 0)) throw new Error('Observed evidence excludes every supplied complete set hypothesis.');
    const setWeights = new Map(posterior.map(set => [set.id, set.weight]));
    const config = input.search;
    const allowReserves = videoMode || args.includes('--allow-reserves');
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
      allowReserves,
      observedHp: video?.observedHp,
    }, setWeights, args.includes('--hp-only')
      ? (position, player) => {
        const hp = (side: 'p1' | 'p2') => {
          const team = [...position[side], ...(position.reserves?.[side] ?? [])];
          return team.reduce((sum, pokemon) => sum + pokemon.hp / pokemon.maxHp, 0) / team.length;
        };
        return { total: 99 * (hp(player) - hp(player === 'p1' ? 'p2' : 'p1')) };
      }
      : evaluatePosition);
    const rows = search ? (search.minimumSamplesComplete ? search.rows : []) :
      (input.candidateValues ?? []).map(row => ({ ...row, setWeight: setWeights.get(row.setId) ?? 0 }));
    if (video && !search?.minimumSamplesComplete) {
      const abstention = { status: 'abstained', code: 'search-budget', reason: 'Sökbudgeten räckte inte för en komplett jämförelse.',
        videoDecision: video.report, searchMs: search?.elapsedMs };
      console.log(args.includes('--json') ? JSON.stringify(abstention, null, 2) : 'Avstår från dragråd: ' + abstention.reason);
      process.exitCode = 1;
      return;
    }
    const ranking = rankCandidates(rows);
    const mixed = search ? mixedMaximin(rows) : null;
    const lottery = lotteryOptions ? decisionLottery(ranking.robust.map(choice => ({
      choice: { ownPair: choice.ownPair, protocol: choice.protocol }, value: choice.value,
      legal: Boolean(search && choice.protocol),
      calibratedWin: search && choice.protocol ? calibratedWin(lotteryOptions, choice.protocol) : undefined,
    })), lotteryOptions) : null;
    const lotteryMixedValue = mixed && lottery?.selected ? hiddenSetPolicyValue(rows,
      new Map(lottery.weights.map(row => [row.choice.ownPair, row.weight]))) : null;
    const drawnValue = mixed && lottery?.selected ? hiddenSetPolicyValue(rows,
      new Map([[lottery.selected.choice.ownPair, 1]])) : null;
    const stateScore = evaluatePosition(input.position, input.player);
    const { rows: _searchRows, ...coverage } = search ?? { rows: [] };
    const publication = video && publicationPath ? verifyVideoPublication(video.report, await readFile(replayPath, 'utf8'),
      JSON.parse((await readFile(publicationPath, 'utf8')).trim())) : undefined;
    if (publication?.status === 'abstained') {
      console.log(args.includes('--json') ? JSON.stringify({ ...publication, searchMs: search?.elapsedMs }, null, 2) :
        'Avstår från dragråd: ' + publication.reason);
      process.exitCode = 1;
      return;
    }
    const report = {
      status: search ? (search.minimumSamplesComplete ? 'complete' : 'incomplete') : 'imported-one-ply-outcomes',
      format: input.format,
      simulatorRevision: EXPECTED_REVISION,
      scoreType: 'heuristic advantage score',
      positionValue: videoMode ? undefined : stateScore,
      partialProfiles: input.partialProfiles ?? [],
      dataSource: input.dataSource,
      replay: replay?.report,
      videoDecision: video?.report,
      publication,
      posteriorSets: posterior.map(({ weight, ...set }) => ({ ...set, probability: weight })),
      search: search ? coverage : null,
      scope: config?.ownChoices || config?.scenarios.some(scenario => scenario.opponentChoices) ? 'supplied choice lists' :
        allowReserves ? 'enumerated legal moves, switches, replacements and Mega Evolution' : 'enumerated moves and targets',
      continuation: search ? 'sampled legal move pairs from each side’s own request' : null,
      expectedChoice: ranking.expected[0] ?? null,
      robustChoice: search ? ranking.robust[0] ?? null : null,
      expectedRanking: ranking.expected,
      robustRanking: search ? ranking.robust : [],
      uniformReplyChoice: rankCandidates(rows.map(row => ({ ...row, opponentReplyWeight: 1 }))).expected[0] ?? null,
      strongestReplyForExpected: ranking.expected[0]?.worstReply ?? null,
      strongestReplyForRobust: search ? ranking.robust[0]?.worstReply ?? null : null,
      sensitivity: scenarioSensitivity(rows),
      mixedMaximin: mixed,
      lottery: lottery ? { ...lottery, mixedPolicyValue: lotteryMixedValue, drawnValue,
        drawnLossVsMixedMaximin: mixed && drawnValue !== null ? mixed.value - drawnValue : null,
        lossVsMixedMaximin: mixed && lotteryMixedValue !== null ? mixed.value - lotteryMixedValue : null } : null,
    };
    console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : [
      ...(replay ? ['Replay ' + replay.report.turn + ' / ' + replay.report.decisionAt + ' / ' + replay.report.source.label + ' / ' + replay.report.applied.length + ' confirmed'] : []),
      ...(video ? ['Videoobservationer verifierade för tur ' + video.report.turn + ' på ' + video.report.adapterMs.toFixed(1) + ' ms'] :
        ['Fördelspoäng för sparat läge ' + stateScore.total.toFixed(1)]),
      search ? 'Sökdjup ' + search.depth + ', djupaste gren ' + search.deepest + ', ' + search.simulatedTurns + ' simulerade turer på ' + search.elapsedMs + ' ms, ' + search.samplesPerBranch + ' kompletta prov per kombination, ' + search.totalBranches + ' kombinationer (' + report.scope + ')' : 'Importerade poäng',
      ...([['Förväntat val', report.expectedChoice], ['Robust val', report.robustChoice]] as const).map(([label, choice]) =>
        choice ? label + '  ' + choice.ownPair + ' (' + choice.value.toFixed(2) + '). Straffande svar  ' + choice.worstReply.opponentReply :
          label + ' saknas'),
      ...(report.mixedMaximin ? ['Blandat val  ' + report.mixedMaximin.strategy.map(choice => choice.ownPair + ' ' + (choice.probability * 100).toFixed(2) + ' %').join(', ') + '. Optimeringsgap ' + report.mixedMaximin.gap.toFixed(3)] : []),
      ...(report.lottery ? [report.lottery.selected ? 'Lottat val  ' + report.lottery.selected.choice.ownPair +
        ' (' + (report.lottery.selected.weight * 100).toFixed(2) + ' %). Skillnad mot rent robust val ' +
        report.lottery.lossVsPureMaximin!.toFixed(2) : 'Lottning: ' + report.lottery.warning] : []),
      ...report.sensitivity.flatMap(scenario => scenario.changes.map(change =>
        'Vid vikt ' + (change.weight * 100).toFixed(1) + ' % för ' + scenario.setId + ' ändras valet från ' + change.from + ' till ' + change.to)),
    ].join('\n'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
