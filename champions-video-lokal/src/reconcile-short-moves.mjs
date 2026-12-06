import { randomUUID } from "node:crypto";
import { createNameMatcher, textKey } from "./ocr-name-match.mjs";

function readMove(raw, match) {
  const clean = raw.trim().replace(/[!.]\s*$/u,"");
  const parts=/^(?:.*?\s+)?(used|jsed|tsed|csed)\s+([\p{L}][\p{L}' -]+)$/iu.exec(clean);
  if (!parts) return;
  const name=match(parts[2]);
  return name && (name.correction?.edits ?? 0)<=1
    ? {...name, fullVerb:/^used$/iu.test(parts[1]), raw:raw.trim()}
    : undefined;
}

export function corroboratedShortMoves(tracks, output, moves) {
  if (!moves?.length || !output.length) return [];
  const source=output[0].source;
  const match=createNameMatcher(moves,true);
  const primary=tracks.slice(0,2).flatMap(track=>track.diagnostics.flatMap(({mediaTimeSeconds,lines})=>
    lines.map(line=>readMove(line,match)).filter(Boolean).map(row=>({...row,mediaTimeSeconds}))));
  const found=[];
  for(const track of tracks) for(const row of track.diagnostics) {
    if (!row.shortMoveEvidence || row.shortSourceLabel!==source.label) continue;
    for(const line of row.lines) {
      const reading=readMove(line,match);
      if (!reading) continue;
      const t=row.mediaTimeSeconds;
      const paired=primary.find(candidate=>{
        const gap=Math.abs(candidate.mediaTimeSeconds-t);
        return gap>=1/30-1e-6 && gap<=.22 && candidate.name===reading.name &&
          (!candidate.correction||!reading.correction) && (candidate.fullVerb||reading.fullVerb);
      });
      if (!paired || [...output,...found].some(x => {
        if (!x.event.move) return false;
        const gap = Math.abs(x.mediaTimeSeconds - t);
        return gap <= .6 || (x.event.move === reading.name && gap <= .9);
      })) continue;
      if (primary.some(candidate=>candidate.name!==reading.name && !candidate.correction &&
        candidate.fullVerb && Math.abs(candidate.mediaTimeSeconds-t)<=.17)) continue;
      const exact=reading.correction ? paired : reading;
      const corrected=reading.correction ?? paired.correction;
      found.push({
        contractVersion:"champions-observation/1",kind:"match_event",id:randomUUID(),
        observedAt:new Date().toISOString(),source,mediaTimeSeconds:Math.max(t,paired.mediaTimeSeconds),
        turn:{status:"unknown"},confidence:.65,coverage:{frame:"partial",regions:{battle_log:"observed"}},
        event:{name:"move_observed",move:exact.name,detail:exact.raw+"\n"+(exact===reading?paired.raw:reading.raw),
          ocrContext:"fragmented",ocrCorrection:corrected},provenance:{role:"input",fixture:false}
      });
    }
  }
  return [...found, ...corroborateChromaMoves(tracks, [...output, ...found], match, source)];
}


function corroborateChromaMoves(tracks, output, match, source) {
  const exact = [];
  const actions = [];
  for (const track of tracks) {
    for (const { chroma, chromaSourceLabel, mediaTimeSeconds: time, lines } of track.diagnostics) {
      if (!chroma || chromaSourceLabel !== source.label) continue;
      for (const raw of lines) {
        const clean = raw.trim().replace(/^["'“”]+|[!.]+$/gu, "");
        const parsed = chroma === "loose" ? /^(?:d|ed|sed)\s+(.+)$/iu.exec(clean)
          : chroma === "strict" ? /^used\s+(.+)$/iu.exec(clean) : null;
        if (!parsed) continue;
        const name = match(parsed[1]);
        if (!name || !name.name.includes(" ")) continue;
        if (chroma === "loose" && !name.correction) exact.push({ ...name, time, raw });
        if (chroma === "strict" && textKey(parsed[1]).split(/\s+/u).at(-1) === textKey(name.name).split(" ").at(-1)) {
          actions.push({ ...name, time, raw });
        }
      }
    }
  }

  const recovered = [];
  for (const reading of exact) {
    const repeat = exact.find(other => other.name === reading.name && other.time - reading.time >= 1/30-1e-6 &&
      other.time - reading.time <= .18);
    if (!repeat) continue;
    const nearby = actions.filter(action => reading.time - action.time >= -.12 && reading.time - action.time <= .32);
    if (new Set(nearby.map(action => action.name)).size !== 1) continue;
    const action = nearby.find(candidate => candidate.name === reading.name &&
      Math.abs(candidate.time - reading.time) >= 1/30-1e-6 && Math.abs(candidate.time - repeat.time) >= 1/30-1e-6);
    if (!action) continue;
    const time = Math.max(repeat.time, action.time);
    if ([...output, ...recovered].some(row => row.event.move && (
      Math.abs(row.mediaTimeSeconds - time) <= .45 ||
      (row.event.move === reading.name && Math.abs(row.mediaTimeSeconds - time) <= .9)
    ))) continue;
    recovered.push({
      contractVersion:"champions-observation/1", kind:"match_event", id:randomUUID(),
      observedAt:new Date().toISOString(), source, mediaTimeSeconds:time,
      turn:{status:"unknown"}, confidence:.65, coverage:{frame:"partial",regions:{battle_log:"observed"}},
      event:{name:"move_observed", move:reading.name, detail:[action.raw, reading.raw, repeat.raw].join("\n"),
        ocrCorrection:action.correction, ocrContext:"fragmented"},
      provenance:{role:"input",fixture:false}
    });
  }
  return recovered;
}
