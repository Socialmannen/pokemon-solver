import { corroboratedSwitches } from "./reconcile-switches.mjs";
import { corroboratedShortMoves } from "./reconcile-short-moves.mjs";

const key = value => value.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase();
const eventKey = event => [event.name, event.action, event.move ?? event.item ?? event.ability ?? event.subjects?.join(" and ")].map(v => v ? key(v) : "").join(":");

function readMoveActor(line, move, names) {
  const match = /^(.*?)\s+used\s+(.+?)\s*[!.]*$/iu.exec(line.trim());
  if (!match || key(match[2]) !== key(move)) return;
  const words = key(match[1]).split(/\s+/u);
  for (let i = 0; i < words.length; i++) {
    const name = names.get(words.slice(i).join(" "));
    if (name) return { name, opposing: /^(?:the )?opposing /iu.test(match[1]) };
  }
}

function corroborateActor(row, tracks, names) {
  const time = row.mediaTimeSeconds;
  const witnessed = new Set();
  const supported = [];
  for (const track of tracks) {
    const evidence = [];
    const times = new Set();
    for (const sample of track.diagnostics) {
      if (sample.mediaTimeSeconds < time - .25 || sample.mediaTimeSeconds > time + .45 || times.has(sample.mediaTimeSeconds)) continue;
      const reads = sample.lines.map(line => readMoveActor(line, row.event.move, names)).filter(Boolean);
      const sampleNames = new Set(reads.map(read => read.name));
      for (const name of sampleNames) witnessed.add(name);
      if (sampleNames.size !== 1) continue;
      times.add(sample.mediaTimeSeconds);
      evidence.push({ ...reads[0], opposing: reads.every(read => read.opposing), time: sample.mediaTimeSeconds });
    }
    if (evidence.length >= 2) {
      supported.push(evidence.sort((a,b)=>a.time-b.time));
    }
  }
  if (witnessed.size !== 1 || !supported.length) return row;
  const earliest = supported.sort((a,b)=>a[1].time-b[1].time)[0];
  const confirmedSide = earliest.slice(0,2).every(read => read.opposing);
  return {
    ...row, mediaTimeSeconds: Math.max(time, earliest[1].time),
    event: { ...row.event, actor: earliest[0].name, side: confirmedSide ? "opponent" : row.event.side }
  };
}

export function reconcileBattleTracks(primary, supplemental, catalog, ...additional) {
  const names = new Map((Array.isArray(catalog) ? catalog : catalog.species).map(name => [key(name), name]));
  const tracks = [primary, supplemental, ...additional];
  const records = tracks.flatMap(track => track.observations);
  if (new Set(records.map(row => row.source?.type + ":" + row.source?.label)).size > 1 ||
      records.some(row => row.kind !== "match_event" || row.source?.type !== "file" || row.provenance?.role !== "input")) {
    throw new Error("The OCR tracks must contain automatic event observations from the same source.");
  }
  const legacyTracks = tracks.map(track => ({ ...track, diagnostics: track.diagnostics.filter(row => !row.chroma) }));
  const output = tracks.slice(1).reduce((rows, track) => mergeObservations(rows, track.observations), primary.observations);
  const reviewedAt = records.map(row => row.observedAt).sort().at(-1);
  const extraMoves = corroboratedShortMoves(tracks, output, catalog.moves);
  return [...output, ...corroboratedSwitches(legacyTracks, output), ...extraMoves].map(row => {
    if (!row.event.move || row.event.actor) return row;
    const corrected = corroborateActor(row, tracks, names);
    return corrected === row ? row : { ...corrected, observedAt: [row.observedAt, reviewedAt].sort().at(-1) };
  }).sort((a,b)=>a.mediaTimeSeconds-b.mediaTimeSeconds);
}

function mergeObservations(previous, observations) {
  const paired = new Set();
  const output = previous.map(row => {
    const match = observations
      .map((candidate, i) => ({ candidate, i, distance: Math.abs(row.mediaTimeSeconds - candidate.mediaTimeSeconds) }))
      .filter(({candidate,i,distance}) => !paired.has(i) && distance <= .5 &&
        eventKey(candidate.event) === eventKey(row.event) &&
        (!row.event.actor || !candidate.event.actor || key(row.event.actor) === key(candidate.event.actor)))
      .sort((a,b)=>a.distance-b.distance)[0];
    if (!match) return row;
    paired.add(match.i);
    if (Boolean(row.event.ocrCorrection) !== Boolean(match.candidate.event.ocrCorrection)) {
      return row.event.ocrCorrection ? match.candidate : row;
    }
    if (row.event.actor !== match.candidate.event.actor) return row.event.actor ? row : match.candidate;
    return row.mediaTimeSeconds <= match.candidate.mediaTimeSeconds ? row : match.candidate;
  });
  output.push(...observations.filter((_,i)=>!paired.has(i)));
  return output;
}
