import { expect, test } from 'bun:test';
import { TeamValidator } from 'pokemon-showdown';
import { importSmogon } from '../tools/import-smogon-priors';

test('Smogon marginal weights are legal and conditional on visible form', () => {
  const ordinary = { usage: 0.02, Abilities: { blaze: 90, solarPower: 10 },
    Items: { charcoal: 50, leftovers: 25 }, Spreads: { 'Timid:0/0/2/32/0/32': 30 },
    Moves: { heatwave: 100, airslash: 90, protect: 80, tailwind: 70, dragonpulse: 10 } };
  const proxy = JSON.stringify({ info: { metagame: 'gen9championsvgc2026regmc', cutoff: 0, 'number of battles': 100 },
    data: { Charizard: ordinary, 'Charizard-Mega-Y': { ...ordinary, usage: 0.12, Teammates: { 'Raichu-Mega-X': 30, Raichu: 7 }, Abilities: { drought: 100 },
      Items: { charizarditey: 100 } } } });
  expect(() => importSmogon(proxy, '2026-11', false)).toThrow('Wrong source format');
  const catalog = importSmogon(proxy, '2026-11', true);
  expect(catalog.dataSource.weightBasis).toBe('smogon-marginal-estimate');
  expect(catalog.usage.Charizard).toBeCloseTo(14, 8);
  expect(catalog.teammates?.charizard?.raichu).toBe(37);
  expect(catalog.opponentSets.reduce((sum, set) => sum + set.weight, 0)).toBeCloseTo(1, 12);
  const mega = catalog.opponentSets.filter(set => set.item === 'charizarditey');
  expect(mega.reduce((sum, set) => sum + set.weight, 0)).toBeCloseTo(6 / 7, 12);
  const validator = new TeamValidator(catalog.dataSource.targetFormat);
  expect(catalog.opponentSets.every(set => set.species === 'Charizard' &&
    !validator.validateSet(structuredClone(set), {})?.length)).toBe(true);
});
