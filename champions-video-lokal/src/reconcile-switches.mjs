import { randomUUID } from "node:crypto";
import { createNameMatcher } from "./ocr-name-match.mjs";

const key = name => name.normalize("NFC").toLowerCase();
const nickname = /^[\p{L}\p{N}][\p{L}\p{N} '-]{3,23}$/u;

function readSendOut(line) {
  const match = /^(Go!|GO\.:|G[0CJd]!|Got|Gol|G!)\s+(.+?)[!.]?$/iu.exec(line.trim());
  if (!match || !nickname.test(match[2]) || /\band\b/iu.test(match[2])) return;
  return { name: match[2], clear: /^Go!$/iu.test(match[1]), raw: line.trim() };
}

function labelOnly(line) {
  const name = line.trim().replace(/[!.]$/u, "");
  return nickname.test(name) ? key(name) : undefined;
}

function independentTimes(sightings) {
  const times = [];
  for (const { time } of [...sightings].sort((a,b)=>a.time-b.time)) {
    if (!times.length || time - times.at(-1) >= 1 / 30 - 1e-6) times.push(time);
  }
  return times;
}

export function corroboratedSwitches(tracks, output) {
  if (tracks.length < 3 || !output.length) return [];
  const source = output[0].source;
  const candidates = new Map();
  const labels = new Map();
  for (const [view, track] of tracks.entries()) {
    for (const row of track.diagnostics) {
      if (row.switchEvidence && row.switchSourceLabel !== source.label) continue;
      for (const line of row.lines) {
        const parsed=readSendOut(line);
        if (parsed) {
          const id=key(parsed.name);
          const rows=candidates.get(id) ?? [];
          rows.push({ ...parsed, time:row.mediaTimeSeconds, view, switchEvidence:row.switchEvidence });
          candidates.set(id,rows);
        } else if (row.switchEvidence) {
          const id=labelOnly(line);
          if (!id) continue;
          const rows=labels.get(id) ?? [];
          rows.push({time:row.mediaTimeSeconds});
          labels.set(id,rows);
        }
      }
    }
  }

  const coverage = { frame:"partial",regions:{ battle_log:"observed" } };
  const existing = output.filter(row=>row.event.name==="switch_observed");
  const results = [];
  for (const [id, sightings] of candidates) {
    for (const anchor of sightings.filter(row=>row.clear && (row.view < 2 || row.switchEvidence))) {
      if ([...existing,...results].some(row=>Math.abs(row.mediaTimeSeconds-anchor.time)<.75)) continue;
      const window = t=>Math.abs(t-anchor.time)<=.42;
      const base = sightings.filter(row=>row.view < 2 && window(row.time));
      const other = sightings.filter(row=>row.view >= 2 && window(row.time));
      if (!base.length || !other.length) continue;
      // General passes can establish a nickname. A specialist crop can only
      // corroborate it, unless that crop is explicitly meant for switch cues.
      if (!anchor.switchEvidence && independentTimes(base).length < 2) continue;
      const knownLabels = anchor.switchEvidence ? (labels.get(id) ?? []).filter(row=>window(row.time)) : [];
      const times = independentTimes([...base,...other,...knownLabels]);
      if (times.length<3) continue;
      results.push({
        contractVersion:"champions-observation/1", kind:"match_event", id:randomUUID(),
        observedAt:new Date().toISOString(), source,
        mediaTimeSeconds:Math.max(anchor.time,times[2], Math.min(...base.map(row=>row.time)), Math.min(...other.map(row=>row.time))),
        turn:{status:"unknown"}, confidence:.65, coverage,
        event:{ name:"switch_observed", action:"send_out", subjects:[anchor.name], side:"player", detail:anchor.raw, ocrContext:"fragmented" },
        provenance:{role:"input",fixture:false}
      });
    }
  }
  return [...results,...corroborateWithdrawals(tracks, output, existing, results)];
}


function learnNicknames(tracks, output) {
  const moves = output.filter(row=>row.event.move);
  const matchMove = createNameMatcher([...new Set(moves.map(row=>row.event.move))],true);
  const sightings = new Map();
  for (const [view,track] of tracks.entries()) {
    for (const row of track.diagnostics) {
      if (row.switchEvidence && row.switchSourceLabel !== output[0].source.label) continue;
      for (const line of row.lines) {
        const used = /^(.+?)\s+(used|jsed|wed)\s+(.+?)[!.]*$/iu.exec(line.trim());
        const lost = /^(.+?)\s+(lost|iost)\s+.{1,24}\bHP[!.]?$/iu.exec(line.trim());
        const name = (used ?? lost)?.[1];
        if (!name || !nickname.test(name) || /^(?:the |opposing )/iu.test(name)) continue;
        let availableAt = row.mediaTimeSeconds;
        if (used) {
          const move = matchMove(used[3])?.name;
          const nearby=moves.filter(event=>Math.abs(event.mediaTimeSeconds-row.mediaTimeSeconds)<.48);
          let witnessed=nearby.find(event=>event.event.move===move);
          // The exact action verb and matching starts of both words may
          // corroborate the name when the endings of the move are smeared.
          if (!witnessed && nearby.length===1 && /^used$/iu.test(used[2])) {
            const printed=key(used[3]).split(/\s+/u);
            const expected=key(nearby[0].event.move).split(/\s+/u);
            if (expected.length===2 && printed.length===2 &&
                expected.every((word,i)=>word.length>=5 && printed[i].startsWith(word.slice(0,4)))) {
              witnessed=nearby[0];
            }
          }
          if (!witnessed) continue;
          availableAt=Math.max(availableAt,witnessed.mediaTimeSeconds);
        }
        const id=key(name);
        const evidence=sightings.get(id) ?? [];
        evidence.push({name,time:row.mediaTimeSeconds,availableAt,move:Boolean(used),view});
        sightings.set(id,evidence);
      }
    }
  }

  const learned = [];
  for (const rows of sightings.values()) {
    const times=independentTimes(rows);
    const actionTime=Math.min(...rows.filter(row=>row.move).map(row=>row.availableAt));
    const healthTime=Math.min(...rows.filter(row=>!row.move).map(row=>row.availableAt));
    const byView=Object.values(Object.groupBy(rows,row=>row.view));
    const corroboratedViews=byView.filter(view=>view.some(row=>row.move) && view.some(row=>!row.move));
    if (times.length>=3 && corroboratedViews.length>=2 && corroboratedViews.some(view=>view[0].view<2)) {
      learned.push({name:rows[0].name, time:Math.max(actionTime,healthTime,times[2], ...corroboratedViews.slice(0,2).map(view=>Math.max(
        Math.min(...view.filter(row=>row.move).map(row=>row.availableAt)),
        Math.min(...view.filter(row=>!row.move).map(row=>row.availableAt))
      )))});
    }
  }
  return learned;
}

function corroborateWithdrawals(tracks, output, existing, sends) {
  const learned=learnNicknames(tracks,output);
  const sightings=[];
  for (const track of tracks) {
    for (const row of track.diagnostics) {
      if (row.switchEvidence && row.switchSourceLabel !== output[0].source.label) continue;
      for (const line of row.lines) {
        const part = /^(.{3,24}?)[,.;]?\s+(come|cone)\s+back[!.il]*$/iu.exec(line.trim());
        if (!part) continue;
        const read = part[1].replace(/[^\p{L}\p{N}\s'’-]/gu,"").trim();
        if (!nickname.test(read)) continue;
        const match = createNameMatcher(learned.filter(alias=>alias.time<row.mediaTimeSeconds).map(alias=>alias.name), true, { minimumLength: 5, shortNameEdits: 2 })(read);
        if (match && (/^come$/iu.test(part[2]) || !match.correction)) {
          sightings.push({time:row.mediaTimeSeconds,match,line});
        }
      }
    }
  }
  const results=[];
  for (const anchor of sightings.filter(row=>(row.match.correction?.edits ?? 0)<=1)) {
    if ([...existing,...sends,...results].some(row=>Math.abs(row.mediaTimeSeconds-anchor.time)<.75)) continue;
    const support=sightings.filter(row=>Math.abs(row.time-anchor.time)<=.42);
    if (new Set(support.map(row=>key(row.match.name))).size!==1) continue;
    const times=independentTimes(support);
    if (times.length<3) continue;
    results.push({
      contractVersion:"champions-observation/1", kind:"match_event", id:randomUUID(),
      observedAt:new Date().toISOString(), source:output[0].source,
      mediaTimeSeconds:Math.max(anchor.time,times[2]), turn:{status:"unknown"}, confidence:.65,
      coverage:{frame:"partial",regions:{battle_log:"observed"}},
      event:{ name:"switch_observed", action:"withdraw", subjects:[anchor.match.name], side:"player",
        detail:anchor.line, ocrCorrection:anchor.match.correction, ocrContext:"fragmented" },
      provenance:{role:"input",fixture:false}
    });
  }
  return results;
}
