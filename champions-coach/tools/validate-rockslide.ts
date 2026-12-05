import { Battle, PRNG } from 'pokemon-showdown';

const samples = Number(process.argv[2] ?? 10000);
if (!Number.isInteger(samples) || samples < 1000) throw new Error('Use at least 1000 samples');
const p1 = [
  { species: 'Tyranitar', ability: 'Sand Stream', item: 'Leftovers', moves: ['Rock Slide', 'Protect', 'Tackle', 'Crunch'], nature: 'Jolly', evs: { spe: 32 }, ivs: { atk: 0 }, level: 50 },
  { species: 'Pikachu', ability: 'Static', item: 'Light Ball', moves: ['Protect', 'Tackle', 'Quick Attack', 'Thunder Wave'], nature: 'Timid', level: 50 },
];
const p2 = [
  { species: 'Blissey', ability: 'Natural Cure', item: 'Leftovers', moves: ['Tackle', 'Protect', 'Soft-Boiled', 'Thunder Wave'], nature: 'Bold', evs: { hp: 32, def: 32 }, level: 50 },
  { species: 'Snorlax', ability: 'Thick Fat', item: 'Leftovers', moves: ['Tackle', 'Protect', 'Rest', 'Body Slam'], nature: 'Impish', evs: { hp: 32, def: 32 }, level: 50 },
];
const initial = new Battle({ formatid: 'gen9championsvgc2026regmd', seed: [1, 2, 3, 4], p1: { name: 'p1', team: p1 }, p2: { name: 'p2', team: p2 } });
if (!initial.choose('p1', 'team 12') || !initial.choose('p2', 'team 12')) throw new Error('Could not set up test battle');
const snapshot = initial.toJSON();
function seedFor(index: number): [number, number, number, number] {
  let value = (0x4d2 + Math.imul(index + 1, 0x9e3779b9)) >>> 0;
  const seed: number[] = [];
  for (let word = 0; word < 4; word++) {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    seed.push(value >>> 0);
  }
  return seed as [number, number, number, number];
}
let targetAttempts = 0;
let hits = 0;
let flinches = 0;
for (let sample = 0; sample < samples; sample++) {
  const battle = Battle.fromJSON(structuredClone(snapshot) as any) as any;
  battle.prng = new PRNG(seedFor(sample));
  if (!battle.choose('p1', 'move 1, move 1')) throw new Error('Rock Slide/Tackle choice rejected');
  if (!battle.choose('p2', 'move 1 1, move 1 1')) throw new Error('Tackle choice rejected');
  const start = battle.log.findIndex((line: string) => line.includes('|move|p1a: Tyranitar|Rock Slide|'));
  if (start < 0) throw new Error(`Rock Slide absent from battle log at sample ${sample}`);
  const nextMove = battle.log.findIndex((line: string, index: number) => index > start && line.startsWith('|move|'));
  const moveLog = battle.log.slice(start, nextMove < 0 ? undefined : nextMove);
  for (const [side, species] of [['p2a', 'Blissey'], ['p2b', 'Snorlax']]) {
    const target = `${side}: ${species}`;
    const missed = moveLog.some((line: string) => line.startsWith(`|-miss|p1a: Tyranitar|${target}`));
    const hit = moveLog.some((line: string) => line.startsWith(`|-damage|${target}|`));
    if (!missed && !hit) throw new Error(`No hit/miss record for ${target} at sample ${sample}`);
    targetAttempts++;
    if (hit && !missed) {
      hits++;
      if (battle.log.some((line: string) => line === `|cant|${target}|flinch`)) flinches++;
    }
  }
}
const accuracy = hits / targetAttempts;
const flinchRate = flinches / hits;
const report = { samples, targetAttempts, hits, accuracy, flinches, flinchRate, target: { accuracy: 0.95, flinchOnHit: 0.20 }, tolerance: 0.02 };
console.log(JSON.stringify(report, null, 2));
if (Math.abs(accuracy - 0.95) > 0.02 || Math.abs(flinchRate - 0.2) > 0.02) process.exitCode = 1;

