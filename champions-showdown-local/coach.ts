import { Battle, extractChannelMessages } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { evaluatePosition } from '../champions-coach/src/evaluation';
import { rankCandidates } from '../champions-coach/src/matrix';
import { rankPreview, type PreviewInput } from '../champions-coach/src/preview';
import { searchOneTurn } from '../champions-coach/src/simulator';
import { enumerateChoices, enumerateReplacements } from '../champions-coach/src/choices';
import { TeamValidator } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/team-validator.js';
import { format, ownRequest, publicProtocol, readObservation, version } from './extension/protocol.mjs';

export const formatid = 'gen9championsvgc2026regmd';
export const revision = '7aa073fb2e466ad984fa24619312f87e42543a46';
export type Side = 'p1' | 'p2';
export type Set = PreviewInput['own'][number] & { gender?: 'M' | 'F' | 'N' };
export type Source = { room: string; tab: string; capture: string };
type Step = Partial<Record<Side, string>>;
export type Scenario = {
  id: string; weight: number; opponent: Set[];
  seed: [number, number, number, number];
  history: Step[];
};
export type Model = {
  version: typeof version; revision: string; provenance: 'model-hypotheses'; source: Source;
  side: Side; own: Set[]; hypotheses: Scenario[];
};
export const sides = ['p1', 'p2'] as const;
export const other = (side: Side): Side => side === 'p1' ? 'p2' : 'p1';

export function start(own: Set[], opponent: Set[], side: Side, seed: Scenario['seed']) {
  const options = { formatid, seed: [...seed] as Scenario['seed'],
    p1: { name: 'p1', team: structuredClone(side === 'p1' ? own : opponent) },
    p2: { name: 'p2', team: structuredClone(side === 'p2' ? own : opponent) } };
  // Teams are complete user-provided model hypotheses, never taken from an oracle battle.
  return new Battle(options as ConstructorParameters<typeof Battle>[0]);
}

export function publicLog(battle: Battle) {
  return extractChannelMessages(battle.log.join('\n'), [0])[0];
}

export function applyStep(battle: Battle, step: Step) {
  const actionSides = sides.filter(side => battle[side].requestState);
  if (!actionSides.length || Object.keys(step).length !== actionSides.length ||
      actionSides.some(side => typeof step[side] !== 'string')) throw new Error('Val saknas för en lokal request');
  for (const side of actionSides) {
    if (!battle.choose(side, step[side]!)) throw new Error('Showdown avvisade ett modellerat val för ' + side);
  }
}

export function modelBattle(model: Model, hypothesis: Scenario) {
  if (!Array.isArray(hypothesis.history) || hypothesis.history.length > 500 ||
      !Array.isArray(hypothesis.seed) || hypothesis.seed.length !== 4 ||
      !hypothesis.seed.every(value => Number.isInteger(value) && value >= 0 && value <= 65535)) {
    throw new Error('Ogiltig historik eller simuleringsseed');
  }
  const battle = start(model.own, hypothesis.opponent, model.side, hypothesis.seed);
  for (const step of hypothesis.history) applyStep(battle, step);
  return battle;
}

function observedGenders(team: Set[], side: Side, log: string[]) {
  const preview = log.flatMap(line => {
    const [, event, player, details] = line.split('|');
    return event === 'poke' && player === side && details ? [details.split(', ')] : [];
  });
  if (preview.length !== team.length) return team;
  const normalized = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return team.map((set, index) => {
    const [species, ...details] = preview[index]!;
    const gender = details.find((value): value is 'M' | 'F' => value === 'M' || value === 'F');
    return !set.gender && gender && species && normalized(set.species) === normalized(species)
      ? { ...set, gender } : set;
  });
}

function equal(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function recommend(model: Model, raw: unknown, context: Parameters<typeof readObservation>[1]) {
  if (model.version !== version || model.revision !== revision || model.provenance !== 'model-hypotheses' ||
      sides.every(side => model.side !== side) || !Array.isArray(model.own) || model.own.length !== 6 ||
      !Array.isArray(model.hypotheses) || !model.hypotheses.length || model.hypotheses.length > 12 ||
      new Set(model.hypotheses.map(hypothesis => hypothesis.id)).size !== model.hypotheses.length ||
      model.hypotheses.some(hypothesis => !hypothesis.id || !Number.isFinite(hypothesis.weight) || hypothesis.weight <= 0 ||
        !Array.isArray(hypothesis.opponent) || hypothesis.opponent.length !== 6)) throw new Error('Ogiltig lokal hypotesmodell');
  if (!context || context.room !== model.source.room || context.capture !== model.source.capture ||
      context.tab !== model.source.tab || context.side !== model.side) throw new Error('Fel modellkälla eller spelarsida');
  const observation = readObservation(raw, context);
  const { request, cutoff } = observation;
  const publicPreview = cutoff.turn === 0 && !observation.events.includes('|start') &&
    observation.events.some(line => /^\|teampreview(?:\||$)/.test(line));
  const phase = request?.mode ?? (publicPreview ? 'teampreview' : null);
  if (!phase) return { status: 'observation-only', reason: 'En egen request behövs för att verifiera drag och byten', cutoff };
  const validator = new TeamValidator(formatid);
  for (const team of [model.own, ...model.hypotheses.map(row => row.opponent)]) {
    if (team.some(set => !set.evs || !set.ability || !set.nature || typeof set.item !== 'string' || set.moves.length !== 4)) {
      throw new Error('Lokala hypoteser behöver kompletta set');
    }
    const errors = validator.validateTeam(structuredClone(team) as Parameters<typeof validator.validateTeam>[0]);
    if (errors?.length) throw new Error('Ogiltigt hypoteslag: ' + errors.join('; '));
  }
  const visible = observation.events.flatMap(line => {
    const [, event, side, details] = line.split('|');
    return event === 'poke' && side === other(model.side) ? [details.split(',')[0]] : [];
  });
  const hasReplay = (hypothesis: Scenario) => Array.isArray(hypothesis.seed) && Array.isArray(hypothesis.history);
  if (phase !== 'teampreview' && !model.hypotheses.some(hasReplay)) {
    return { status: 'model-required', reason: 'Drag och byten kräver simuleringsseed och valhistorik i en kompatibel hypotes', cutoff };
  }
  const observedOwn = observedGenders(model.own, model.side, observation.events);
  const compatible = model.hypotheses.flatMap(hypothesis => {
    if (phase !== 'teampreview' && !hasReplay(hypothesis)) return [];
    const observedHypothesis = { ...hypothesis, opponent: observedGenders(hypothesis.opponent, other(model.side), observation.events) };
    const recreate = (own: Set[], scenario: Scenario) => phase === 'teampreview'
      ? start(own, scenario.opponent, model.side, [1, 2, 3, 4])
      : modelBattle({ ...model, own }, scenario);
    const matches = (battle: Battle) => !battle.ended && battle.turn === cutoff.turn && battle[model.side].requestState === phase &&
      equal(publicProtocol(publicLog(battle)), observation.events) &&
      (!request || equal(ownRequest(battle[model.side].activeRequest, model.side), request));
    // Keep the original RNG draws in saved demonstrations when they already
    // match. For a real first request, the preview exposes assigned genders.
    const original = phase !== 'teampreview' ? recreate(model.own, hypothesis) : undefined;
    const battle = original && matches(original) ? original : recreate(observedOwn, observedHypothesis);
    return matches(battle) ? [{ hypothesis: observedHypothesis, battle }] : [];
  });
  if (!compatible.length) return { status: 'unmatched', reason: 'Ingen lokal hypotes matchar den offentliga loggen och din request', cutoff };
  if (phase === 'teampreview') {
    const ranking = rankPreview({ schemaVersion: 1, own: model.own, visible,
      hypotheses: compatible.map(({ hypothesis }) => ({ id: hypothesis.id, weight: hypothesis.weight, team: hypothesis.opponent })) });
    return { status: 'complete', format, phase, cutoff, compatible: compatible.length, recommendation: ranking.best };
  }
  const shortlist = (battle: Battle, side: Side) => enumerateChoices(battle, side, true, true)
    .sort((a, b) => (a.policyPenalty ?? 0) - (b.policyPenalty ?? 0) || b.weight - a.weight || a.protocol.localeCompare(b.protocol))
    .slice(0, 12);
  const scenarios = compatible.map(({ hypothesis, battle }) => ({ setId: hypothesis.id, battle: battle.toJSON(),
    opponentChoices: phase === 'move' ? shortlist(battle, other(model.side)) : undefined }));
  const ownChoices = phase === 'move' ? shortlist(compatible[0]!.battle, model.side) : undefined;
  const total = compatible.reduce((sum, { hypothesis }) => sum + hypothesis.weight, 0);
  const weights = new Map(compatible.map(({ hypothesis }) => [hypothesis.id, hypothesis.weight / total]));
  const branchCount = ownChoices ? ownChoices.length * scenarios.reduce((sum, scenario) =>
    sum + (scenario.opponentChoices?.length ?? 0), 0) : compatible.reduce((sum, { battle }) => {
    const foe = other(model.side);
    const replies = battle[foe].requestState ? enumerateReplacements(battle, foe).length : 1;
    return sum + enumerateReplacements(battle, model.side).length * replies;
  }, 0);
  const search = searchOneTurn({ player: model.side, scenarios, ownChoices, expectedFormat: formatid, allowReserves: true,
    maxDepth: 1, minSamples: 2, nodeBudget: Math.max(24, branchCount * 5), timeMs: 8_000, seed: 116 }, weights, evaluatePosition);
  const best = search.minimumSamplesComplete ? rankCandidates(search.rows).robust[0] : null;
  if (!best?.protocol) return { status: 'incomplete', reason: 'Sökbudgeten räckte inte till alla lagliga svar', cutoff };
  return { status: 'complete', format, phase, cutoff, compatible: compatible.length,
    recommendation: { protocol: best.protocol, label: best.ownPair, heuristic: best.value },
    coverage: { scope: ownChoices ? 'shortlisted-move-pairs' : 'enumerated-forced-replacements',
      maxPairsPerSide: ownChoices ? 12 : null, samplesPerBranch: search.samplesPerBranch, totalBranches: search.totalBranches } };
}
