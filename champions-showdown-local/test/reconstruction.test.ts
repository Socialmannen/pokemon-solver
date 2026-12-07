import { expect, test } from 'bun:test';
import { Battle } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { PRNG } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/prng.js';
import catalog from '../catalogs/reg-md-doubles.json';
import { applyStep, modelBattle, recommend, start, type Scenario, type Set } from '../coach';
import { readObservation } from '../extension/protocol.mjs';
import { wastesFakeOutOnGhost } from '../move-targets';
import { continueFromObservation } from '../observed-turns';
import { preliminaryMoves } from '../preliminary';
import { fixturesModel, snapshot, threeFixtures } from './fixtures';

test('Rillaboom Fake Out checks both Basculegion formes by slot, and Scrappy bypasses Ghost immunity', () => {
  const rillaboom = catalog.opponentSets.find(set => set.species === 'Rillaboom') as Set;
  const own = [rillaboom, ...fixturesModel.own.slice(0, 5)];
  for (const species of ['Basculegion', 'Basculegion-F']) {
    const ghost = { ...catalog.opponentSets.find(set => set.species === species), name: 'Reserv' } as Set;
    const normal = { ...fixturesModel.hypotheses[0]!.opponent[1]!, name: 'Paus' };
    const opponent = [normal, ghost, ...fixturesModel.hypotheses[0]!.opponent.slice(2, 6)];
    const model = { ...fixturesModel, own, hypotheses: [{ id: species, opponent, weight: 1 }] };
    const battle = start(own, opponent, model.side, [1, 2, 3, 4]);
    applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
    expect(wastesFakeOutOnGhost(battle, 'p1', 'move 1 2, move 2')).toBe(true);
    expect(wastesFakeOutOnGhost(battle, 'p1', 'move 1 1, move 2')).toBe(false);
    const immune = Battle.fromJSON(structuredClone(battle.toJSON()));
    applyStep(immune, { p1: 'move 1 2, move 2', p2: 'move 4, move 1 1' });
    expect(immune.log.some(line => line.startsWith('|-immune|p2b: Reserv'))).toBe(true);
    const scrappy = [{ ...rillaboom, species: 'Kangaskhan', ability: 'Scrappy',
      moves: ['Fake Out', 'Double-Edge', 'Protect', 'Sucker Punch'] } as Set, ...own.slice(1)];
    const scrappyBattle = start(scrappy, opponent, model.side, [1, 2, 3, 4]);
    applyStep(scrappyBattle, { p1: 'team 1234', p2: 'team 1234' });
    expect(wastesFakeOutOnGhost(scrappyBattle, 'p1', 'move 1 2, move 2')).toBe(false);
    applyStep(scrappyBattle, { p1: 'move 1 2, move 2', p2: 'move 4, move 1 1' });
    expect(scrappyBattle.log.some(line => line.startsWith('|-damage|p2b: Reserv|'))).toBe(true);

    const { observation, expected } = snapshot(battle, model, 1);
    const simulated = recommend(model, observation, expected);
    expect(simulated.status).toBe('complete');
    expect(simulated.recommendation?.protocol).not.toStartWith('move 1 2,');
    const preliminary = preliminaryMoves(own, readObservation(observation, expected), 'Test');
    expect(preliminary?.recommendation.protocol).not.toStartWith('move 1 ');
    expect(preliminary?.recommendation.label).toMatch(/motståndarplats [12]/);
    battle.p2.active[1]!.setType('Water');
    expect(wastesFakeOutOnGhost(battle, 'p1', 'move 1 2, move 2')).toBe(false);
  }
}, 30_000);

test('a possible single-hit damage roll survives a sampling gap without overlooking exact own HP or log evidence', () => {
  const model = structuredClone(fixturesModel);
  model.own[1]!.moves[3] = 'Swords Dance';
  model.hypotheses[0]!.opponent[0]!.moves[0] = 'Power Gem';
  const initial = start(model.own, model.hypotheses[0]!.opponent, model.side, [1, 2, 3, 4]);
  applyStep(initial, { p1: 'team 1234', p2: 'team 1234' });
  const step = { p1: 'move 2, move 4', p2: 'move 1 2, move 4' };
  const play = (seed: ConstructorParameters<typeof PRNG>[0]) => {
    const battle = Battle.fromJSON(structuredClone(initial.toJSON()));
    battle.prng = new PRNG(seed);
    applyStep(battle, step);
    const frame = snapshot(battle, model, 2);
    return readObservation(frame.observation, frame.expected);
  };
  const hp = (state: ReturnType<typeof readObservation>) => state.request.side.pokemon[1].condition;
  const previous = Array.from({ length: 16 }, (_, n) =>
    play([317 + n * 2191, 1419 + n * 131, 97 + n * 2731, 4051 + n * 1013]));
  const gap = Array.from({ length: 96 }, (_, n) => play([1, 42, 64, n * 4051 % 65536]))
    .find(state => !state.events.some(line => line.startsWith('|-crit|')) &&
      !previous.some(sample => hp(sample) === hp(state)));
  expect(gap).toBeDefined();
  const [remaining, maximum] = hp(gap!).split('/').map(Number);
  const percent = Math.floor(100 * remaining / maximum);
  expect(gap!.events.some(line => line.startsWith('|-damage|p1b: ') && line.includes('|' + percent + '/100'))).toBe(true);
  const resolve = (events: string[]) => continueFromObservation(initial, events, performance.now() + 5_000);
  const states = resolve(gap!.events);
  expect(states?.some(battle => battle.p1.activeRequest.side.pokemon[1].condition === hp(gap!))).toBe(true);
  const changedHealth = gap!.events.map(line => line.startsWith('|-damage|p1b: ') ? line.replace(/\|\d+\/100[^|]*$/, '|1/100') : line);
  const changedTarget = gap!.events.map(line => line.startsWith('|-damage|p1b: ') ? line.replace('|p1b:', '|p1a:') : line);
  const inventedCritical = gap!.events.flatMap(line => line.startsWith('|-damage|p1b: ')
    ? ['|-crit|' + line.split('|')[2], line] : [line]);
  expect(resolve(changedHealth)).toEqual([]);
  expect(resolve(changedTarget)).toEqual([]);
  expect(resolve(inventedCritical)).toEqual([]);
}, 30_000);

test('fallback selects a legal forced switch even without a reconstructed opponent state', () => {
  const { models, frames } = threeFixtures();
  const model = models[2]!;
  const frame = frames[2]!;
  const state = readObservation(frame.observation, frame.expected);
  const battle = modelBattle(model, model.hypotheses[0] as Scenario);
  const result = preliminaryMoves(model.own, state, 'Okänt motståndarset');
  expect(result).toMatchObject({ status: 'preliminary', phase: 'switch' });
  expect(battle.p1.choose(result!.recommendation.protocol)).toBe(true);
});
