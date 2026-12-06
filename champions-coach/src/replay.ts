import { Battle } from 'pokemon-showdown';
import { otherSide, type Player } from './choices';
import type { Evidence, InputFile } from './types';

const contractVersion = 'champions-observation/1';
type Source = { type: 'file' | 'camera' | 'display' | 'manual'; label: string };
type Bounds = { min: number; max: number };
type JsonObject = Record<string, unknown>;
type Identity = { side: Player; slot: 1 | 2; species: string };
type Confirmation = Identity & { recordId: string; confirmedTurn?: number } & (
  | { kind: 'ability-activated'; ability: string }
  | { kind: 'ability-did-not-activate'; ability: 'Drizzle'; context: 'weather-was-clear'; suppressed: false }
  | { kind: 'move-revealed'; move: string }
  | { kind: 'hp-at-decision' }
  | { kind: 'speed-order'; comparedTo: Identity; context: 'unmodified-speed'; relation: 'before' | 'after' }
);
export type ReplayRecord = {
  contractVersion: typeof contractVersion;
  kind: 'screen_observation' | 'match_event';
  id: string;
  source: Source;
  generation: number | null;
  observedAt: string;
  time: number;
  confidence: number;
  mediaTimeSeconds?: number | null;
  matchId?: string;
  turn?: number;
  coverage: { frame: string; regions: Record<string, string>; missedCallbacks?: number };
  observation?: { region: string; status: string; hpPercent?: Bounds; stable?: boolean; value?: unknown };
  fixtureVariant?: string;
  fixtureScenario?: string;
  oracle: boolean;
};

function object(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a replay object');
  return value as JsonObject;
}
function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a non-empty replay string');
  return value;
}
function integer(value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('Invalid replay integer');
  return value;
}
function timestamp(value: unknown): number {
  const format = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  const text = string(value);
  const time = Date.parse(text);
  if (!format.test(text) || !Number.isFinite(time)) throw new Error('Replay time requires an ISO timestamp with timezone');
  return time;
}
function source(value: unknown): Source {
  const { type, label } = object(value);
  if (type !== 'file' && type !== 'camera' && type !== 'display' && type !== 'manual') throw new Error('Invalid replay source type');
  return { type, label: string(label) };
}
const sameSource = (a: Source, b: Source) => a.type === b.type && a.label === b.label;
const id = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

function parseRecord(value: unknown): ReplayRecord {
  const row = object(value);
  if (row.contractVersion !== contractVersion) throw new Error('Unsupported observation contract: ' + String(row.contractVersion));
  if (row.kind !== 'screen_observation' && row.kind !== 'match_event') throw new Error('Invalid replay row kind');
  const coverage = object(row.coverage);
  if (coverage.frame !== 'clear' && coverage.frame !== 'partial' && coverage.frame !== 'missed') throw new Error('Invalid replay frame coverage');
  const regions = Object.fromEntries(Object.entries(object(coverage.regions)).map(([key, value]) => {
    if (value !== 'observed' && value !== 'unknown' && value !== 'not_in_frame') throw new Error('Invalid replay region coverage');
    return [key, value];
  }));
  const provenance = row.provenance === undefined ? undefined : object(row.provenance);
  if (provenance && provenance.role !== 'input' && provenance.role !== 'test_oracle') throw new Error('Invalid replay provenance');
  const turn = object(row.turn);
  if (turn.status !== 'known' && turn.status !== 'unknown') throw new Error('Invalid replay turn status');
  if (typeof row.confidence !== 'number' || !(row.confidence >= 0 && row.confidence <= 1)) throw new Error('Invalid replay confidence');
  if (row.mediaTimeSeconds !== undefined && row.mediaTimeSeconds !== null &&
      (typeof row.mediaTimeSeconds !== 'number' || !Number.isFinite(row.mediaTimeSeconds) || row.mediaTimeSeconds < 0)) {
    throw new Error('Invalid media timestamp');
  }
  let observation: ReplayRecord['observation'];
  if (row.kind === 'screen_observation') {
    const data = object(row.observation);
    if (data.status !== 'observed' && data.status !== 'unknown') throw new Error('Invalid replay observation status');
    let hpPercent: Bounds | undefined;
    if (data.hpPercent !== undefined) {
      const bounds = object(data.hpPercent);
      const min = integer(bounds.min, 0);
      const max = integer(bounds.max, min);
      if (max > 100) throw new Error('HP interval must stay between 0 and 100');
      hpPercent = { min, max };
    }
    observation = { region: string(data.region), status: data.status, hpPercent, stable: data.stable === true, value: data.value };
  } else {
    const event = object(row.event);
    string(event.name);
    if (typeof event.detail !== 'string') throw new Error('Expected event detail text');
  }
  return {
    contractVersion, kind: row.kind, id: string(row.id), source: source(row.source),
    generation: row.generation === undefined ? null : integer(row.generation, 0),
    observedAt: string(row.observedAt), time: timestamp(row.observedAt), turn: turn.status === 'known' ? integer(turn.value, 1) : undefined,
    confidence: row.confidence,
    mediaTimeSeconds: row.mediaTimeSeconds as ReplayRecord['mediaTimeSeconds'],
    matchId: row.matchId === undefined ? undefined : string(row.matchId),
    coverage: { frame: coverage.frame, regions,
      missedCallbacks: coverage.missedCallbacks === undefined ? undefined : integer(coverage.missedCallbacks, 1) },
    observation, oracle: provenance?.role === 'test_oracle',
    fixtureScenario: provenance?.fixture === true && typeof provenance.scenarioId === 'string' ? provenance.scenarioId : undefined,
    fixtureVariant: provenance?.fixture === true && typeof provenance.variant === 'string' ? provenance.variant : undefined,
  };
}

function identity(row: JsonObject): Identity {
  if ((row.side !== 'p1' && row.side !== 'p2') || (row.slot !== 1 && row.slot !== 2)) {
    throw new Error('A confirmed identity requires a side and active slot (1 or 2)');
  }
  return { side: row.side, slot: row.slot, species: string(row.species) };
}

function parseConfirmation(value: unknown): Confirmation {
  const row = object(value);
  const subject = { recordId: string(row.recordId), ...identity(row),
    ...(row.confirmedTurn === undefined ? {} : { confirmedTurn: integer(row.confirmedTurn, 1) }) };
  if (row.kind === 'speed-order' && row.context === 'unmodified-speed' && (row.relation === 'before' || row.relation === 'after')) {
    return { ...subject, kind: row.kind, context: row.context, relation: row.relation, comparedTo: identity(object(row.comparedTo)) };
  }
  if (row.kind === 'ability-activated') return { ...subject, kind: row.kind, ability: string(row.ability) };
  if (row.kind === 'move-revealed') return { ...subject, kind: row.kind, move: string(row.move) };
  if (row.kind === 'hp-at-decision') return { ...subject, kind: row.kind };
  if (row.kind === 'ability-did-not-activate' && row.ability === 'Drizzle' &&
      row.context === 'weather-was-clear' && row.suppressed === false) {
    return { ...subject, kind: row.kind, ability: row.ability, context: row.context, suppressed: false };
  }
  throw new Error('Invalid typed replay confirmation');
}

export function clearObservation(row: ReplayRecord, region: string): boolean {
  return row.coverage.frame === 'clear' && row.coverage.regions[region] === 'observed' &&
    (row.kind === 'match_event' || (row.observation?.region === region && row.observation.status === 'observed'));
}

export function readReplayWindow(jsonl: string, value: unknown) {
  const context = object(value);
  if (context.contractVersion !== contractVersion) throw new Error('Unsupported replay context version');
  const decisionAt = string(context.decisionAt);
  const cutoff = timestamp(decisionAt);
  const matchId = context.matchId === undefined ? undefined : string(context.matchId);
  const mediaLimit = context.decisionMediaTimeSeconds;
  if (mediaLimit !== undefined && (typeof mediaLimit !== 'number' || !Number.isFinite(mediaLimit) || mediaLimit < 0)) {
    throw new Error('Invalid decision media timestamp');
  }
  const selectedSource = source(context.source);
  const generation = context.generation === null ? null : integer(context.generation, 0);
  const fixture = context.fixture === undefined ? undefined : object(context.fixture);
  const scenarioKey = fixture && string(fixture.scenarioId);
  const variant = fixture && string(fixture.variant);
  const rows = jsonl.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [parseRecord(JSON.parse(line.trim()))]; }
    catch (error) { throw new Error('Replay line ' + (index + 1) + ': ' + (error as Error).message); }
  });
  const inTime = (row: ReplayRecord) => row.time <= cutoff &&
    (mediaLimit === undefined || (typeof row.mediaTimeSeconds === 'number' && row.mediaTimeSeconds <= mediaLimit));
  const eligible = rows.filter(row => !row.oracle && inTime(row) &&
    (!fixture || (row.fixtureScenario === scenarioKey && row.fixtureVariant === variant)));
  // A file is an append-only export. The suffix after the last source or generation
  // boundary belongs to the current take, even when a previous take reused its label.
  const sameTake = (row: ReplayRecord) => sameSource(row.source, selectedSource) && row.generation === generation &&
    (matchId === undefined || matchId === row.matchId);
  const current = eligible.at(-1);
  if (!current || !sameTake(current)) {
    throw new Error('No current replay source/generation matches the declared decision context');
  }
  const highestGeneration = eligible.reduce((highest, row) => Math.max(highest, row.generation ?? -1), -1);
  if (generation !== null && generation < highestGeneration) throw new Error('Replay decision context refers to a superseded generation');
  let first = eligible.length - 1;
  while (first > 0 && sameTake(eligible[first - 1]!)) first--;
  const activeRows = eligible.slice(first);
  const byId = new Map(activeRows.map(row => [row.id, row]));
  if (byId.size !== activeRows.length) throw new Error('Duplicate replay record ID in the current take');
  return { activeRows, byId, decisionAt, mediaLimit, matchId, source: selectedSource, generation,
    fixture: fixture ? { scenarioId: scenarioKey, variant } : undefined,
    filtered: { future: rows.filter(row => !row.oracle && !inTime(row)).length, oracle: rows.filter(row => row.oracle).length,
      sourceOrGeneration: eligible.length - activeRows.length } };
}

export function prepareReplay(input: InputFile, jsonl: string, value: unknown) {
  const context = object(value);
  const turn = integer(context.turn, 1);
  if (!Array.isArray(context.confirmations)) throw new Error('Replay context requires confirmations (an array)');
  const confirmations = context.confirmations.map(parseConfirmation);
  const requireEvidence = context.requireEvidence === true;
  if (requireEvidence && source(context.source).type === 'file' && context.decisionMediaTimeSeconds === undefined) {
    throw new Error('A strict file decision requires decisionMediaTimeSeconds');
  }
  if (!input.search?.scenarios?.length || !input.opponentSets.some(set => set.weight > 0)) {
    throw new Error('Replay requires a saved Showdown decision state with explicit set scenarios');
  }
  const baseSearch = input.search;
  const activeSetIds = new Set(input.opponentSets.filter(set => set.weight > 0).map(set => set.id));
  const activeScenarios = baseSearch.scenarios.filter(scenario => activeSetIds.has(scenario.setId));
  if (activeScenarios.length !== activeSetIds.size || new Set(activeScenarios.map(scenario => scenario.setId)).size !== activeSetIds.size) {
    throw new Error('Replay requires exactly one saved snapshot per set with positive prior weight');
  }
  const battles = activeScenarios.map(scenario => {
    const battle = Battle.fromJSON(structuredClone(scenario.battle));
    if (battle.format.id !== 'gen9championsvgc2026regmd' || battle.ended || battle.turn !== turn || battle.requestState !== 'move') {
      throw new Error('Saved scenario ' + scenario.setId + ' is not at the declared open decision turn ' + turn);
    }
    return { scenario, battle };
  });
  const window = readReplayWindow(jsonl, value);
  const { activeRows, byId, mediaLimit } = window;
  if (activeRows.some(row => row.turn !== undefined && row.turn > turn)) {
    throw new Error('Replay cutoff includes a later match turn than the saved decision');
  }

  const evidence: Evidence[] = [];
  const applied: Confirmation[] = [];
  const ignored: Array<{ recordId: string; reason: string }> = [];
  const scenarioLikelihoods = new Map(activeScenarios.map(scenario => [scenario.setId, 1]));
  const usedSpeedRecords = new Set<string>();
  const speedEvidence: Array<{ recordId: string; setId: string; opponentSpeed: number; ownSpeed: number; likelihood: number }> = [];
  for (const confirmation of confirmations) {
    const row = byId.get(confirmation.recordId);
    const anchoredTurn = row?.turn ?? (mediaLimit !== undefined ? confirmation.confirmedTurn : undefined);
    if (!row || anchoredTurn !== turn || (confirmation.confirmedTurn !== undefined && confirmation.confirmedTurn !== turn)) {
      ignored.push({ recordId: confirmation.recordId, reason: 'outside-current-decision-observations' });
      continue;
    }
    const hp = confirmation.kind === 'hp-at-decision';
    const speed = confirmation.kind === 'speed-order';
    const region = speed ? (row.kind === 'match_event' ? 'event' : undefined) :
      hp ? row.observation?.region : row.kind === 'match_event' ? 'event' :
      confirmation.kind === 'move-revealed' ? 'move' : 'ability_activation';
    if (hp && region !== 'hp_' + (confirmation.side === input.player ? 'player_' : 'opponent_') + confirmation.slot) {
      ignored.push({ recordId: row.id, reason: 'hp-region-does-not-match-confirmed-slot' });
      continue;
    }
    if (!region || !clearObservation(row, region) || (speed && row.coverage.missedCallbacks !== undefined) ||
        (hp && (!row.observation?.hpPercent || !row.observation.stable))) {
      ignored.push({ recordId: row.id, reason: 'insufficient-observation-coverage' });
      continue;
    }
    const inSlot = (battle: Battle, subject: Identity) => battle[subject.side].active[subject.slot - 1];
    const samePokemon = (battle: Battle, subject: Identity) => inSlot(battle, subject)?.species?.id === id(subject.species);
    const matches = battles.every(({ battle }) => samePokemon(battle, confirmation) &&
      (!speed || samePokemon(battle, confirmation.comparedTo)));
    if (!matches) throw new Error('Confirmed identity disagrees with saved decision state for ' + row.id);
    const species = battles[0]!.battle[confirmation.side].active[confirmation.slot - 1].species.name as string;
    if (!hp && activeScenarios.some(scenario => {
      const set = input.opponentSets.find(set => set.id === scenario.setId)!;
      return id(set.species) !== id(species) && (!set.partner || id(set.partner.species) !== id(species));
    })) throw new Error('Saved set scenarios do not model the confirmed opponent for ' + row.id);
    if (hp) {
      const bounds = row.observation!.hpPercent!;
      for (const { scenario, battle } of battles) {
        const pokemon = inSlot(battle, confirmation);
        if (!(pokemon.maxhp > 0) || pokemon.hp * 100 < bounds.min * pokemon.maxhp || pokemon.hp * 100 > bounds.max * pokemon.maxhp) {
          scenarioLikelihoods.set(scenario.setId, 0);
        }
      }
      if (![...scenarioLikelihoods.values()].some(weight => weight > 0)) throw new Error('No saved scenario agrees with the confirmed HP interval and other observations');
    } else if (confirmation.side !== otherSide(input.player)) {
      throw new Error('Set evidence requires a confirmed opponent identity');
    } else if (speed) {
      if (confirmation.comparedTo.side !== input.player) throw new Error('Speed evidence requires a confirmed Pokémon on our side as reference');
      if (usedSpeedRecords.has(row.id)) throw new Error('A replay record can contribute only one Speed comparison: ' + row.id);
      usedSpeedRecords.add(row.id);
      for (const { scenario, battle } of battles) {
        // The confirmation attests to the ordering conditions at the observed event.
        // Use the spread and nature, independent of temporary effects at decision time.
        const opponentSpeed = inSlot(battle, confirmation).getStat('spe', true, true) as number;
        const ownSpeed = inSlot(battle, confirmation.comparedTo).getStat('spe', true, true) as number;
        const likelihood = opponentSpeed === ownSpeed ? 0.5 :
          Number((opponentSpeed > ownSpeed) === (confirmation.relation === 'before'));
        speedEvidence.push({ recordId: row.id, setId: scenario.setId, opponentSpeed, ownSpeed, likelihood });
        scenarioLikelihoods.set(scenario.setId, scenarioLikelihoods.get(scenario.setId)! * likelihood);
      }
      if (![...scenarioLikelihoods.values()].some(weight => weight > 0)) throw new Error('No saved scenario agrees with the confirmed Speed order and other observations');
    } else if (confirmation.kind === 'ability-activated') {
      evidence.push({ kind: confirmation.kind, species, ability: confirmation.ability });
    } else if (confirmation.kind === 'ability-did-not-activate') {
      evidence.push({ kind: confirmation.kind, species, ability: confirmation.ability, coverage: 'complete',
        context: confirmation.context, suppressed: confirmation.suppressed });
    } else if (confirmation.kind === 'move-revealed') {
      evidence.push({ kind: confirmation.kind, species, move: confirmation.move, method: 'own' });
    }
    applied.push(confirmation);
  }
  if (requireEvidence && (!applied.length || ignored.length)) {
    throw new Error('Required replay evidence could not be verified at this decision point');
  }

  return {
    input: { ...input, evidence: [...input.evidence, ...evidence], opponentSets: input.opponentSets.map(set =>
      ({ ...set, weight: set.weight * (scenarioLikelihoods.get(set.id) ?? 0) })) },
    report: { contractVersion, decisionAt: window.decisionAt, decisionMediaTimeSeconds: mediaLimit, matchId: window.matchId,
      turn, source: window.source, generation: window.generation, fixture: window.fixture,
      replayRows: activeRows.map(row => ({ id: row.id, observedAt: row.observedAt, mediaTimeSeconds: row.mediaTimeSeconds,
        turn: row.turn, kind: row.kind, confidence: row.confidence, coverage: row.coverage,
        observation: row.observation && { region: row.observation.region, status: row.observation.status,
          hpPercent: row.observation.hpPercent, stable: row.observation.stable } })),
      applied, ignored, speedEvidence, excludedScenarios: activeScenarios.map(row => row.setId).filter(id => !scenarioLikelihoods.get(id)),
      filtered: window.filtered,
    },
  };
}
