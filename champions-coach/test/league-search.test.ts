import { expect, test } from 'bun:test';
import { Battle, PRNG } from 'pokemon-showdown';
import { enumerateChoices } from '../src/choices';
import { valueEncoder, valueSchema, type ValueNet } from '../src/value-net';
import { searchLeagueDecision } from '../tools/league-search';

test('Showdown outcomes reach the value network before the local opponent selects a target', () => {
  const battle = new Battle({ formatid: 'gen9championsvgc2026regmd', seed: [81, 32, 14, 75],
    p1: { name: 'p1', team: [{ species: 'Sneasler', ability: 'Unburden', moves: ['Close Combat'] },
      { species: 'Pelipper', ability: 'Drizzle', moves: ['Protect'] }, { species: 'Kingambit', moves: ['Protect'] },
      { species: 'Rillaboom', moves: ['Protect'] }] },
    p2: { name: 'p2', team: [{ species: 'Basculegion', ability: 'Adaptability', moves: ['Splash'] },
      { species: 'Kingambit', ability: 'Defiant', moves: ['Swords Dance'] }, { species: 'Pelipper', moves: ['Protect'] },
      { species: 'Rillaboom', moves: ['Protect'] }] } });
  expect(battle.choose('p1', 'team 1234')).toBe(true);
  expect(battle.choose('p2', 'team 1234')).toBe(true);
  const immune = 'move 1 1, move 1';
  const knockout = 'move 1 2, move 1';
  const own = enumerateChoices(battle, 'p1', true, true).filter(choice => [immune, knockout].includes(choice.protocol));
  const replies = enumerateChoices(battle, 'p2', true, true).filter(choice => choice.protocol === 'move 1, move 1');
  const encode = valueEncoder([]);
  const row = Array(encode(battle, 'p1').length + 1).fill(0);
  row[15] = 4; // Public fainted-opponent feature, after the bias term.
  const net: ValueNet = { schema: valueSchema, hidden: [row], output: [0, 2] };
  const snapshot = JSON.stringify(battle.toJSON());
  const run = (network: ValueNet) => searchLeagueDecision(battle, 'p1', own, network, encode, 72, replies);
  expect(run(net)?.protocol).toBe(knockout);
  expect(JSON.stringify(battle.toJSON())).toBe(snapshot);
  battle.prng = new PRNG([91, 23, 12, 31]);
  expect(run(net)?.protocol).toBe(knockout);
  expect(run({ ...net, output: [0, -2] })?.protocol).toBe(immune);
});
