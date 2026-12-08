import { join } from 'node:path';
import { PRNG, type Battle } from '../champions-coach/node_modules/pokemon-showdown';
import { enumerateChoices, enumerateReplacements, otherSide, type Player } from '../champions-coach/src/choices';
import { rankCandidates } from '../champions-coach/src/matrix';
import { previewOrders, previewProtocol } from '../champions-coach/src/preview';
import { searchOneTurn, type Choice } from '../champions-coach/src/simulator';
import { predictValue, valueEncoder, valueSchema, type Prior, type ValueNet } from '../champions-coach/src/value-net';
import { actorWidth } from '../champions-coach/tools/league-policy';
import { loadLeaguePriors } from '../champions-coach/tools/value-league';

export type NeuralAdvice = { generation: number; value: ValueNet; priors: Prior[] };

export async function loadNeuralAdvice(root = join(import.meta.dir, '../champions-coach')): Promise<NeuralAdvice> {
  const { model, signature, format, generation } = await Bun.file(join(root, 'runs/value-league/checkpoint.json')).json();
  const { priors } = await loadLeaguePriors(root);
  const initial = await Bun.file(join(root, 'runs/value-67381/checkpoint.json')).json() as ValueNet;
  const expected = Bun.CryptoHasher.hash('sha256', JSON.stringify([priors, { value: initial, actor: Array(actorWidth).fill(0) }]), 'hex');
  const net: ValueNet | undefined = model?.value;
  if (format !== 'gen9championsvgc2026regmd' || !Number.isSafeInteger(generation) || generation < 1 ||
      signature !== expected || net?.schema !== valueSchema || net.hidden?.length !== initial.hidden.length ||
      !net.hidden.every(row => row.length === initial.hidden[0]!.length && row.every(Number.isFinite)) ||
      net.output?.length !== net.hidden.length + 1 || !net.output.every(Number.isFinite)) {
    throw new Error('Värdenätet matchar inte formatet eller träningsunderlaget.');
  }
  return { generation, value: net, priors };
}

export type Candidate = { battle: Battle; hypothesis: { id: string; weight: number } };

export function neutralChoices(battle: Battle, side: Player): Choice[] {
  const phase = battle[side].requestState;
  if (phase === 'teampreview') {
    return previewOrders(battle[side].pokemon.length).map(order => {
      const protocol = previewProtocol(order);
      return { id: protocol, protocol, weight: 1 };
    });
  }
  const choices = phase === 'move' ? enumerateChoices(battle, side, true, true) :
    phase === 'switch' ? enumerateReplacements(battle, side) : [{ id: 'Wait', protocol: '', weight: 1 }];
  return choices.filter(choice => !choice.protocol.includes('default'))
    .map(({ id, protocol }) => ({ id, protocol, weight: 1 }));
}

export function neuralDecision(candidates: Candidate[], side: Player, model: NeuralAdvice, seed: number, timeMs: number,
  onProgress?: Parameters<typeof searchOneTurn>[0]['onProgress']) {
  const first = candidates[0]!.battle;
  const preview = first[side].requestState === 'teampreview';
  const replyLimit = preview ? 2 : 4;
  const scenarioLimit = preview ? 4 : 8;
  const choices = candidates.map(({ battle }) => new Map(neutralChoices(battle, side).map(choice => [choice.protocol, choice])));
  const own = [...choices[0]!.values()].filter(choice => choices.every(menu => menu.has(choice.protocol)));
  if (!own.length) return null;

  const rng = new PRNG([seed >>> 16, seed & 0xffff, 37, 199]);
  const weights = new Map<string, number>();
  if (candidates.length <= scenarioLimit) {
    for (const { hypothesis } of candidates) weights.set(hypothesis.id, hypothesis.weight);
  } else {
    const total = candidates.reduce((sum, { hypothesis }) => sum + hypothesis.weight, 0);
    for (let i = 0; i < scenarioLimit; i++) {
      let draw = (i + rng.random()) / scenarioLimit * total;
      const { id } = (candidates.find(({ hypothesis }) => (draw -= hypothesis.weight) < 0) ?? candidates.at(-1)!).hypothesis;
      weights.set(id, (weights.get(id) ?? 0) + 1);
    }
  }

  const scenarios = candidates.filter(({ hypothesis }) => weights.has(hypothesis.id)).map(({ battle, hypothesis }) => {
    const replies = neutralChoices(battle, otherSide(side));
    rng.shuffle(replies);
    return { setId: hypothesis.id, battle: battle.toJSON(), opponentChoices: replies.slice(0, replyLimit) };
  });
  const replyCounts = scenarios.map(scenario => scenario.opponentChoices.length);
  if (replyCounts.includes(0)) return null;
  const encode = valueEncoder(model.priors);
  const branches = own.length * replyCounts.reduce((sum, count) => sum + count, 0);
  const search = searchOneTurn({ player: side, ownChoices: own, scenarios, seed, timeMs,
    nodeBudget: branches * 2, minSamples: 2, sampleLimit: 2, allowReserves: true,
    allowTeamPreview: preview, evaluateAtReplacement: true, onProgress }, weights,
  (_position, player, battle) => ({ total: 200 * predictValue(model.value, encode(battle, player)) - 100 }));
  if (!search.minimumSamplesComplete) return { incomplete: true as const };
  const top = rankCandidates(search.rows.map(row => ({ ...row, ownPair: row.ownProtocol,
    opponentReply: row.replyProtocol }))).expected.sort((a, b) => b.value - a.value || a.protocol!.localeCompare(b.protocol!))[0];
  if (!top?.protocol) return null;
  const protocol = top.protocol;
  const pokemon = preview ? [...protocol.slice(5)].map(slot => first[side].pokemon[Number(slot) - 1]!.species.name) : [];
  return { incomplete: false as const, recommendation: { protocol, value: top.value,
    label: preview ? 'Välj ' + pokemon.join(', ') : choices[0]!.get(protocol)!.id,
    ...(preview ? { leads: pokemon.slice(0, 2), reserves: pokemon.slice(2) } : {}) },
    coverage: { ownPairs: own.length, replyPairsPerScenario: [Math.min(...replyCounts), Math.max(...replyCounts)],
      samplesPerBranch: search.samplesPerBranch, scenarios: scenarios.length } };
}
