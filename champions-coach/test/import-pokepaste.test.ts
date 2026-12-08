import { expect, test } from 'bun:test';
import { Dex, PRNG, Teams } from 'pokemon-showdown';
import preview from '../examples/preview.json';
import { buildObservedCatalog, pasteUrls } from '../tools/import-pokepaste';
import { preferObserved } from '../src/observed-sets';
import { formatid, makeTrainingPool } from '../tools/training-pool';

test('canonical paste IDs are deduplicated and foreign URLs are rejected', () => {
  const url = 'https://pokepast.es/1234567890abcdef';
  expect(pasteUrls(url + '\n' + url + '/')).toEqual([url]);
  expect(() => pasteUrls('https://pokepast.es.evil.test/1234567890abcdef')).toThrow();
});

test('counts joint sets, canonicalizes move order, and rejects incomplete or illegal rosters', () => {
  const roster = preview.own.slice(0, 6);
  const reordered = roster.slice().reverse().map(set => ({ ...set, name: 'Alias', moves: set.moves.slice().reverse() }));
  const withOtherSpread = roster.map((set, i) => i ? set : { ...set, evs: { hp: 31, spa: 32, spe: 3 } });
  const invalid = roster.map((set, i) => i === 5 ? { ...roster[0]! } : set);
  const sources = [
    { url: 'a', text: Teams.export(roster) }, { url: 'b', text: Teams.export(reordered) },
    { url: 'c', text: Teams.export(withOtherSpread) }, { url: 'd', text: Teams.export(invalid) },
    { url: 'e', text: Teams.export(roster).replace(/^EVs:.*\r?\n/m, '') },
  ];
  const result = buildObservedCatalog([...sources, sources[0]!]);
  expect(result.coverage).toEqual({ sourceTeams: 5, acceptedTeams: 3, distinctTeams: 2,
    setOccurrences: 18, distinctSets: 7, distinctForms: 6 });
  const variants = result.opponentSets.filter(set => set.species === roster[0]!.species);
  expect(variants.map(set => set.occurrences)).toEqual([2, 1]);
  expect(variants.map(set => set.weight)).toEqual([2 / 3, 1 / 3]);
  expect([...variants[0]!.moves]).toEqual(roster[0]!.moves.slice().sort());
  expect(result.rejectedTeams.map(row => row.source)).toEqual(['d', 'e']);
  expect(buildObservedCatalog(sources.slice().reverse())).toMatchObject({
    coverage: result.coverage, opponentSets: result.opponentSets, dataSource: result.dataSource,
  });
  const fallback = [{ species: roster[0]!.species, weight: 99 }, { species: 'Unseen', weight: 1 }];
  expect(preferObserved(fallback, variants).map(row => row.weight)).toEqual([1, 2 / 3, 1 / 3]);

  const empirical = result.opponentSets.map(set => ({ ...set, usage: 1, setWeight: set.weight }));
  const pool = makeTrainingPool([], empirical);
  const dex = Dex.forFormat(formatid);
  const rosterSpecies = new Set(roster.map(set => dex.toID(dex.species.get(set.species).baseSpecies)));
  const rng = new PRNG([18, 83, 930, 20]);
  const draws = Array.from({ length: 60 }, () => pool.drawTeam(rng, species => rosterSpecies.has(species)));
  const selected = draws.flatMap(team => team.filter(set => set.species === roster[0]!.species));
  expect(selected).toHaveLength(60);
  expect(selected.every(set => variants.some(variant => variant.id === set.id))).toBe(true);
  const frequent = selected.filter(set => set.id === variants[0]!.id).length;
  expect(frequent).toBeGreaterThan(30);
  expect(frequent).toBeLessThan(51);
});
