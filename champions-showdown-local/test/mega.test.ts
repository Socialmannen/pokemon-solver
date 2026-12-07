import { expect, test } from 'bun:test';
import { enumerateChoices } from '../../champions-coach/src/choices';
import { PRNG } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/prng.js';
import catalog from '../catalogs/reg-md-doubles.json';
import { applyStep, publicLog, recommend, start, type Model, type ObservationCheckpoint, type Set } from '../coach';
import { continueFromObservation } from '../observed-turns';
import { preliminaryMoves } from '../preliminary';
import { damageHypotheses } from '../damage-hypotheses';
import { publicProtocol, readObservation, wireObservation } from '../extension/protocol.mjs';
import { fixturesModel, snapshot } from './fixtures';

const species = (name: string) => structuredClone(catalog.opponentSets.find(set => set.species === name)) as Set;
const syntheticModel = (): Model => {
  const own = [species('Froslass'), structuredClone(fixturesModel.own[2]!), ...fixturesModel.own.slice(0, 2), ...fixturesModel.own.slice(4)];
  own[1]!.moves[3] = 'Swords Dance';
  const opponent = [species('Staraptor'), ...fixturesModel.hypotheses[0]!.opponent.slice(1)];
  return { ...fixturesModel, own, hypotheses: [{ id: 'synthetic-mega', weight: 1, opponent }] };
};

test('reconstructs both confirmed Mega Evolutions through turn three using only observed history and own requests', () => {
  const model = syntheticModel();
  const seed = [1, 2, 3, 4] as const;
  const opening = () => {
    const state = start(model.own, model.hypotheses[0]!.opponent, model.side, [...seed]);
    applyStep(state, { p1: 'team 1234', p2: 'team 1234' });
    return state;
  };
  const truth = opening();
  truth.prng = new PRNG([317, 1419, 97, 4051]);
  applyStep(truth, { p1: 'move 4 mega, move 4', p2: 'move 1 2 mega, move 4' });
  expect(truth.turn).toBe(2);
  expect(truth.p2.active[0]!.species.name).toBe('Staraptor-Mega');
  expect(truth.p2.active[0]!.ability).toBe('contrary');
  expect(truth.p2.active[0]!.boosts.def).toBe(1);
  expect(truth.p2.active[0]!.boosts.spd).toBe(1);
  const events = publicProtocol(publicLog(truth));
  expect(events.filter(line => line.startsWith('|-mega|'))).toHaveLength(2);
  const resolved = continueFromObservation(opening(), events, performance.now() + 5_000);
  expect(resolved?.[0]?.p2.active[0]!.getTypes()).toEqual(truth.p2.active[0]!.getTypes());
  expect(resolved?.[0]?.p2.active[0]!.getAbility().id).toBe('contrary');
  const absent = events.filter(line => !line.startsWith('|-mega|p2a:'));
  const diagnostics = { prefix: 0, unsupported: 0, choices: 0, outcomes: 0, unknownEvent: undefined };
  expect(continueFromObservation(opening(), absent, performance.now() + 5_000, diagnostics)).toEqual([]);
  expect(diagnostics.unknownEvent).toEqual({ kind: 'detailschange', turn: 1 });

  const checkpoint: ObservationCheckpoint = {};
  const turn2 = snapshot(truth, model, 2);
  const retuned = damageHypotheses(model, readObservation(turn2.observation, turn2.expected));
  expect(retuned?.hypotheses.length).toBeGreaterThan(0);
  expect(retuned?.hypotheses.every(hypothesis => hypothesis.opponent[0]!.item === 'Staraptite')).toBe(true);
  const first = recommend(model, turn2.observation, turn2.expected, checkpoint);
  expect(first).toMatchObject({ status: 'complete', modelBasis: 'observed-continuation' });
  truth.prng = new PRNG([317, 1419, 97, 4051]);
  applyStep(truth, { p1: 'move 4, move 4', p2: 'move 4, move 4' });
  const turn3 = snapshot(truth, model, 3);
  expect(turn3.expected.turn).toBe(3);
  const continued = recommend(model, turn3.observation, turn3.expected, checkpoint);
  expect(continued).toMatchObject({ status: 'complete', modelBasis: 'observed-continuation', reusedObservation: true });
  expect(truth.p1.choose(continued.recommendation!.protocol!)).toBe(true);
}, 30_000);

test('an offered Mega is considered in both simulated and preliminary advice, and uses the current move target', () => {
  const model = syntheticModel();
  model.own[0] = { ...species('Staraptor'), ability: 'Intimidate' };
  model.own[1] = species('Froslass');
  // Use only explicitly targeted attacks so this fixture exercises a Mega
  // command with a target even if the simulator prefers Froslass.
  model.own[1]!.moves[0] = 'Ice Beam';
  // The Intimidate drop followed by an offensive Mega is useful against these synthetic leads.
  model.hypotheses[0]!.opponent[0] = structuredClone(fixturesModel.hypotheses[0]!.opponent[0]!);
  const play = (stones: boolean) => {
    if (!stones) for (const mon of model.own.slice(0, 2)) mon.item = '';
    const battle = start(model.own, model.hypotheses[0]!.opponent, model.side, [1, 2, 3, 4]);
    applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
    const { observation, expected } = snapshot(battle, model, 2);
    const input = wireObservation(observation, expected);
    const choices = enumerateChoices(battle, 'p1', true);
    expect(choices.some(choice => choice.protocol.includes(' mega'))).toBe(stones);
    expect(choices.every(choice => (choice.protocol.match(/ mega/g)?.length ?? 0) <= 1)).toBe(true);
    expect(input.own.request.active[0].canMegaEvo).toBe(stones ? true : undefined);
    expect(input.own.request.active[1].canMegaEvo).toBe(stones ? true : undefined);
    const simulated = recommend(model, observation, expected);
    expect(simulated.status).toBe('complete');
    expect(choices.some(choice => choice.protocol === simulated.recommendation?.protocol)).toBe(true);
    const preliminary = preliminaryMoves(model.own, readObservation(observation, expected), 'Fiktivt fallbackprov');
    expect(preliminary?.status).toBe('preliminary');
    expect(choices.some(choice => choice.protocol === preliminary?.recommendation.protocol)).toBe(true);
    for (const report of [simulated, preliminary]) {
      expect(report?.recommendation?.protocol?.includes(' mega')).toBe(stones);
      if (stones) expect(report?.recommendation?.protocol).toMatch(/move \d+ [12] mega/);
    }
  };
  play(true);
  play(false);
}, 30_000);

test('a fainted own Mega no longer blocks preliminary advice for its replacement', () => {
  const model = syntheticModel();
  const foe = model.hypotheses[0]!.opponent;
  const battle = start(model.own, foe, 'p1', [1, 2, 3, 4]);
  applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
  applyStep(battle, { p1: 'move 4 mega, move 4', p2: 'move 4, move 4' });
  battle.p1.active[0]!.hp = 1;
  applyStep(battle, { p1: 'move 3, move 4', p2: 'move 2 1, move 4' });
  expect(battle.p1.requestState).toBe('switch');
  applyStep(battle, { p1: 'switch 3, pass' });
  const { observation, expected } = snapshot(battle, model, 3);
  const input = readObservation(observation, expected);
  expect(input.request.side.pokemon.some(mon => mon.details.startsWith('Froslass-Mega') && mon.condition === '0 fnt')).toBe(true);
  const result = preliminaryMoves(model.own, input, 'Fiktiv rekonstruktionslucka');
  expect(result?.status).toBe('preliminary');
  expect(battle.p1.choose(result!.recommendation.protocol)).toBe(true);
  expect(battle.p1.isChoiceDone()).toBe(true);
  const wrongStat = structuredClone(input);
  wrongStat.request.side.pokemon.find(mon => mon.details.startsWith('Froslass-Mega')).stats.spe++;
  expect(preliminaryMoves(model.own, wrongStat, 'Fiktiv rekonstruktionslucka')).toBeNull();
}, 30_000);
