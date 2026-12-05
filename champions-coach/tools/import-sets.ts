import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw new Error('Usage: bun run import:sets -- <local JSON or HTTPS URL> <catalog.json>');
const data = source.startsWith('https://')
  ? await fetch(source).then(async response => {
    if (!response.ok) throw new Error('Set source returned HTTP ' + response.status);
    return Buffer.from(await response.arrayBuffer());
  })
  : await readFile(source);
const input = JSON.parse(data.toString('utf8'));
if (input.format !== '[Gen 9 Champions] VGC 2026 Reg M-D' ||
    typeof input.period !== 'string' || typeof input.name !== 'string' || !Array.isArray(input.records)) {
  throw new Error('Expected a dated Reg M-D source with name and records');
}
const complete = new Map<string, { set: Record<string, unknown>; count: number }>();
const partialProfiles = [];
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
for (const record of input.records) {
  const { count, species, moves, item, ability, nature, evs } = record;
  if (typeof species !== 'string' || !species || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('Every source record must have a species and positive integer count');
  }
  if (!evs || !Array.isArray(moves) || moves.length !== 4 || !moves.every(move => typeof move === 'string') ||
      typeof item !== 'string' || typeof ability !== 'string' || typeof nature !== 'string') {
    partialProfiles.push({ species, knownMoves: moves, knownItem: item, knownAbility: ability, nature, source, frequency: null, completeness: 'partial' });
    continue;
  }
  const spread = stats.map(stat => evs[stat] ?? 0);
  if (spread.some(value => !Number.isInteger(value) || value < 0 || value > 32) ||
      spread.reduce((sum, value) => sum + value, 0) > 66 || new Set(moves.map(normalize)).size !== 4) {
    throw new Error('Invalid Champions spread or repeated move for ' + species);
  }
  const key = JSON.stringify([normalize(species), moves.map(normalize).sort(), normalize(item), normalize(ability), normalize(nature), spread]);
  const existing = complete.get(key);
  if (existing) existing.count += count;
  else complete.set(key, {
    set: { id: createHash('sha256').update(key).digest('hex').slice(0, 16), species, moves, item, ability, nature, evs, completeness: 'complete' }, count,
  });
}
const speciesTotals = new Map<string, number>();
for (const { set, count } of complete.values()) {
  const id = normalize(String(set.species));
  speciesTotals.set(id, (speciesTotals.get(id) ?? 0) + count);
}
const totalBySpecies = new Map<string, { species: string; sourceCount: number }>();
for (const { species, count } of input.records) {
  const id = normalize(species);
  const existing = totalBySpecies.get(id);
  if (existing) existing.sourceCount += count;
  else totalBySpecies.set(id, { species, sourceCount: count });
}
const result = {
  format: input.format,
  dataSource: {
    name: input.name, period: input.period, source,
    retrievedAt: new Date().toISOString(),
    checksum: createHash('sha256').update(data).digest('hex'),
    observations: input.records.reduce((sum: number, record: { count: number }) => sum + record.count, 0),
    weightBasis: input.weightBasis === 'observed-joint-counts' ? input.weightBasis : 'model-assumption',
  },
  coverageBySpecies: [...totalBySpecies].map(([id, summary]) => ({
    ...summary, completeCount: speciesTotals.get(id) ?? 0,
    partialCount: summary.sourceCount - (speciesTotals.get(id) ?? 0),
  })),
  opponentSets: [...complete.values()].map(({ set, count }) => ({
    ...set, count, weight: count / speciesTotals.get(normalize(String(set.species)))!,
  })),
  partialProfiles,
};
await writeFile(destination, JSON.stringify(result, null, 2) + '\n');
console.log('Saved ' + result.opponentSets.length + ' complete sets and ' + partialProfiles.length + ' partial profiles.');

