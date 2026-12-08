import { Dex, TeamValidator } from 'pokemon-showdown';
import { formatid, type Entry } from './training-pool';

type Options<T> = T | T[];
type SourceSet = { ability?: Options<string>; item: Options<string>; nature: Options<string>;
  evs: Options<NonNullable<Entry['evs']>>; moves: Options<string>[] };
const variants = <T>(value: Options<T>): T[] => Array.isArray(value) ? value : [value];
const dex = Dex.forFormat(formatid);
const validator = new TeamValidator(formatid);
const source = 'https://data.pkmn.cc/sets/championsvgc2026.json';
const [input, output] = Bun.argv.slice(2);
if (!input || !output || input === output) throw new Error('Provide input and output filenames');
const raw = await Bun.file(input).text();
const data = JSON.parse(raw) as Record<string, Record<string, SourceSet>>;
const opponentSets = [];
const reports = [];
for (const [species, sets] of Object.entries(data)) {
  for (const [label, set] of Object.entries(sets)) {
    const { evs, nature, ability, item, moves } = set;
    const legal = new Map<string, Entry & { profile: string; source: string; modeled: boolean }>();
    let rejected = 0;
    if (evs && nature && item !== undefined && moves?.length === 4) {
      const abilities = ability ? variants(ability) : [...new Set(Object.values(dex.species.get(species).abilities) as string[])];
      const attacks = moves.reduce<string[][]>((acc, slot) => acc.flatMap(before => variants(slot)
        .map(move => [...before, move]).filter(after => new Set(after).size === after.length)), [[]]);
      const spreads = variants(evs);
      const natures = variants(nature);
      // The unordered export does not assert a joint frequency for any combination.
      for (const [index, stats] of spreads.entries()) {
        const aligned = natures.length > 1 && natures.length === spreads.length ? [natures[index]!] : natures;
        for (const temper of aligned) for (const talent of abilities) for (const held of variants(item)) for (const four of attacks) {
          const entry = { id: '', species, ability: talent, item: held, nature: temper, moves: four as Entry['moves'],
            evs: stats, level: 50, usage: 1, setWeight: 1, profile: label, source,
            modeled: !ability || spreads.length * natures.length * abilities.length * variants(item).length * attacks.length > 1 };
          if (validator.validateSet(structuredClone(entry), {})?.length) { rejected++; continue; }
          const key = JSON.stringify([species, talent, held, temper, stats, [...four].sort()]);
          legal.set(key, entry);
        }
      }
    }
    reports.push({ species, label, accepted: legal.size, rejected, missing: !evs || !nature || item === undefined || moves?.length !== 4 });
    for (const entry of legal.values()) opponentSets.push({ ...entry, weight: 1 / legal.size });
  }
}
await Bun.write(output, JSON.stringify({ format: Dex.formats.get(formatid).name,
  dataSource: { source, sourceFormat: 'championsvgc2026', targetFormat: formatid, weightBasis: 'model-assumption',
    sha256: Bun.CryptoHasher.hash('sha256', raw, 'hex') }, opponentSets, reports }, null, 2));
console.log(JSON.stringify({ profiles: reports.length, represented: reports.filter(report => report.accepted > 0).length,
  sets: opponentSets.length, forms: new Set(opponentSets.map(set => set.species)).size }));
