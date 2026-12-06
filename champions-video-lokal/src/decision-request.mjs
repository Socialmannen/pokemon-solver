const version = "champions-observation/1";
const region = "move_menu_panels";
const slots = ["player_1", "player_2", "opponent_1", "opponent_2"];
const stats = ["atk", "def", "spa", "spd", "spe", "accuracy", "evasion"];
const durations = ["trickRoomTurns", "tailwindTurnsP1", "tailwindTurnsP2"];
const side = value => ["p1", "p2"].includes(value);
const gameId = text => text.toLowerCase().replace(/[^a-z0-9]/gu,"");
const string = value => typeof value === "string" && value.trim().length > 0;
const integer = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
const phases = ["move", "closed", "resolution", "forced_switch", "preview"];
const minConfidence = .85;
const zonedTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;
const maxFrameGap = .75;
const maxPanelAge = 3.5;

function choices(value) {
  if (value?.complete !== true || !Array.isArray(value.options) || !value.options.length) return;
  const result = [];
  for (const option of value.options) {
    if (!string(option?.move) || !gameId(option.move) ||
        ![-2,-1,0,1,2].includes(option.targetLoc) || option.targetVerified !== true) return;
    result.push({ move: option.move.trim(), targetLoc: option.targetLoc });
  }
  result.sort((a,b) => a.move.localeCompare(b.move) || a.targetLoc-b.targetLoc);
  if (new Set(result.map(x => JSON.stringify([gameId(x.move),x.targetLoc]))).size === result.length) return result;
}

function active(value) {
  if (!string(value?.species) || !gameId(value.species) ||
      !["","brn","frz","par","psn","slp","tox"].includes(value.status) ||
      !stats.every(key => Number.isInteger(value.boosts?.[key]) && Math.abs(value.boosts[key]) <= 6)) return;
  const { min, max } = value.hpPercent ?? {};
  if (!integer(min,0) || !integer(max,1) || min > max || max > 100) return;
  return {
    species: value.species.trim(), status: value.status,
    boosts: Object.fromEntries(stats.map(key => [key,value.boosts[key]])), hpPercent: { min,max }
  };
}

function field(value) {
  if (typeof value?.weather !== "string" || typeof value.terrain !== "string" ||
      !durations.every(key => integer(value[key],0))) return;
  return { weather:value.weather, terrain:value.terrain, ...Object.fromEntries(durations.map(key => [key,value[key]])) };
}

const readers = { player: value => side(value) ? value : undefined, field,
  slot1: choices, slot2: choices, ...Object.fromEntries(slots.map(slot => [slot,active])) };

function validSource(row) {
  return row.contractVersion === version && row.kind === "screen_observation" &&
    ["file","camera","display"].includes(row.source?.type) && string(row.source.label) &&
    string(row.matchId) && integer(row.generation,0) &&
    typeof row.observedAt === "string" && zonedTime.test(row.observedAt) && Number.isFinite(Date.parse(row.observedAt)) && Number.isFinite(row.mediaTimeSeconds) && row.mediaTimeSeconds >= 0;
}

export function createDecisionRequestExporter(makeId = () => globalThis.crypto.randomUUID()) {
  let previous, fingerprint, request;
  const panels = new Map();

  function emit(row, name, value, options = {}) {
    const { hp, known = true, confidence = row.confidence } = options;
    const output = {
      contractVersion: version, kind:"screen_observation", id:makeId(), source:{ type:row.source.type,label:row.source.label },
      matchId:row.matchId, generation:row.generation, observedAt:row.observedAt,
      mediaTimeSeconds:row.mediaTimeSeconds, turn:row.turn?.status === "known" && integer(row.turn.value,1)
        ? { status:"known", value:row.turn.value } : { status:"unknown" },
      confidence: known ? confidence : 0,
      coverage:{ frame:known ? "clear" : "partial", regions:{ [name]:known ? "observed" : "unknown" } },
      observation:{ region:name, status:known ? "observed" : "unknown", stable:known,
        ...(value ? { value } : {}), ...(hp ? { hpPercent:hp } : {}) },
      provenance:{ role:"input", fixture:row.provenance.fixture === true }
    };
    if (integer(row.presentedFrames,0)) output.presentedFrames = row.presentedFrames;
    return output;
  }

  function invalidate(row, reason, verifiedPhase) {
    const hadRequest = request;
    request = undefined;
    panels.clear();
    if (!hadRequest) {
      return { rows:[], reason };
    }
    return {
      rows: [emit(row, verifiedPhase ? "move_request_closed" : "decision_phase",
        { phase:verifiedPhase ?? "unknown", moveRequestId:hadRequest, reason }, { known:Boolean(verifiedPhase) })], reason
    };
  }

  return {
    update(row) {
      if (row?.provenance?.role !== "input" || !validSource(row)) return { rows:[], reason:"unbound-observation" };
      const observation = row.observation;
      const isPanel = observation?.region === region;
      const gapReported = row.coverage?.frame === "missed" || Boolean(row.coverage?.missedCallbacks);
      if (!isPanel && !gapReported) return { rows:[], reason:"not-a-panel-frame" };
      const take = JSON.stringify([row.source.type,row.source.label,row.matchId,row.generation,row.provenance.fixture === true]);
      const time = Date.parse(row.observedAt), media = row.mediaTimeSeconds;
      if (previous && fingerprint === take && (time < previous.time || media <= previous.media ||
          (integer(row.presentedFrames,0) && integer(previous.frame,0) && row.presentedFrames <= previous.frame))) {
        // Never backdate a revocation. The last accepted frame is the earliest safe boundary.
        const invalidatedAt = new Date(Math.max(time,previous.time+1)).toISOString();
        return invalidate({ ...previous.row, observedAt:invalidatedAt },"non-monotonic-frame");
      }
      const changedTake = fingerprint !== take;
      const gap = !changedTake && previous &&
        (media - previous.media > maxFrameGap || time - previous.time > maxFrameGap * 1000);
      const changedTurn = !changedTake && previous && row.turn?.value !== previous.row.turn?.value;
      fingerprint = take;
      previous = { time, media, frame:row.presentedFrames, row };
      const invalid = (changedTake || gap || changedTurn)
        ? invalidate(row,changedTake ? "new-take" : gap ? "frame-gap" : "turn-changed").rows : [];
      const phase = observation?.value?.phase;
      if (gapReported || !isPanel || row.coverage?.frame !== "clear" ||
          row.coverage.regions?.[region] !== "observed" ||
          !(row.confidence >= minConfidence && row.confidence <= 1) ||
          observation.status !== "observed" || observation.stable !== true ||
          row.turn?.status !== "known" || !integer(row.turn.value,1) || !phases.includes(phase)) {
        const result = invalidate(row,"unverified-frame");
        return { ...result, rows:[...invalid,...result.rows] };
      }
      if (phase !== "move") {
        const result = invalidate(row,"menu-closed",phase);
        return { ...result, rows:[...invalid,...result.rows] };
      }

      const values = observation.value.panels ?? {};
      let revoked = false;
      for (const [name,read] of Object.entries(readers)) {
        const old = panels.get(name);
        if (old && (media-old.media > maxPanelAge || time-old.time > maxPanelAge*1000)) {
          panels.delete(name);
          revoked = true;
        }
        if (!Object.hasOwn(values,name)) continue;
        const current = values[name];
        const value = current?.status === "observed" && current.confidence >= minConfidence &&
          current.confidence <= 1 ? read(current.value) : undefined;
        if (!value) {
          panels.delete(name);
          revoked = true;
          continue;
        }
        const signature = JSON.stringify(value);
        const latest = panels.get(name);
        const same = latest?.signature === signature;
        const count = same ? 2 : 1;
        if (latest && latest.signature !== signature) revoked = true;
        const latestConfidence = Math.min(row.confidence,current.confidence);
        const confidence = Math.min(latestConfidence,same ? latest.latestConfidence : 1);
        panels.set(name,{ signature,value,count,media,time,latestConfidence,confidence });
      }
      if (revoked && request) {
        const result = invalidate(row,"panel-changed-or-expired");
        return { ...result, rows:[...invalid,...result.rows] };
      }
      const required = Object.keys(readers);
      if (!required.every(name => panels.get(name)?.count >= 2)) {
        return { rows:invalid, reason:"incomplete-panels" };
      }
      const get = name => panels.get(name).value;
      const confidence = Math.min(row.confidence,...required.map(name=>panels.get(name).confidence));
      if (request) {
        return { rows:[...invalid,emit(row,"decision_phase",{ phase:"move",moveRequestId:request },{ confidence })] };
      }

      // The request binding is only available after every panel has been confirmed.
      const hpRows = slots.map(slot => {
        const panel = panels.get(slot);
        return emit(row,"hp_"+slot,{ panelMediaTimeSeconds:panel.media, panelObservedAt:new Date(panel.time).toISOString() },
          { hp:get(slot).hpPercent,confidence:panel.confidence });
      });
      const own = get("player");
      const opponent = own === "p1" ? "p2" : "p1";
      const participants = slots.map((slot,index) => {
        const { species,status,boosts } = get(slot);
        return { species,status,boosts,hpRecordId:hpRows[index].id };
      });
      const anchor = emit(row,"move_request",{
        contractVersion:"champions-move-decision/1",phase:"move",player:own,
        ownChoices:{slot1:get("slot1"),slot2:get("slot2")},
        active:{ [own]:participants.slice(0,2), [opponent]:participants.slice(2) },field:get("field")
      },{ confidence });
      request = anchor.id;
      for (const hp of hpRows) hp.observation.value.moveRequestId = request;
      return {
        rows:[...invalid,...hpRows,anchor],
        context:{contractVersion:version,decisionRecordId:request,matchId:row.matchId,generation:row.generation,
          source:row.source,turn:row.turn.value,decisionAt:row.observedAt,decisionMediaTimeSeconds:media}
      };
    }
  };
}
