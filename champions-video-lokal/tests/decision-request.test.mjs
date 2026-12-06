import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecisionRequestExporter } from "../src/decision-request.mjs";
import { replayForDecision } from "../src/replay-adapter.mjs";
import { example, makeFrame, first, second, teamPanels, panel, list, option } from "../examples/invented-move-panels.mjs";

function exporter() {
  let index = 0;
  return createDecisionRequestExporter(()=> "export-"+ ++index);
}
const regions = result => result.rows.map(row=>row.observation.region);

test("emits source-bound current HP, a doubles request, fresh phase and explicit menu closure",()=>{
  const updates = example();
  const reader = exporter();
  const [a,b,c,open,fresh,close] = updates.map(row=>reader.update(row));
  assert.deepEqual([a,b,c].map(regions),[[],[],[]]);
  assert.deepEqual(regions(open),["hp_player_1","hp_player_2","hp_opponent_1","hp_opponent_2","move_request"]);
  const anchor = open.rows.at(-1);
  const payload = anchor.observation.value;
  assert.equal(payload.contractVersion,"champions-move-decision/1");
  assert.equal(payload.phase,"move");
  assert.equal(payload.player,"p2");
  assert.equal(payload.active.p2[0].species,"Fable Finch");
  assert.deepEqual(payload.ownChoices.slot1,[{move:"Paper Cyclone",targetLoc:1},{move:"Paper Cyclone",targetLoc:2}]);
  assert.deepEqual(payload.ownChoices.slot2,[{move:"Ribbon Guard",targetLoc:0}]);
  assert.equal(anchor.turn.value,3);
  assert.equal(anchor.generation,1);
  assert.equal(open.context.decisionRecordId,anchor.id);
  assert.equal(open.context.matchId,anchor.matchId);
  assert.deepEqual(open.context.source,anchor.source);
  assert.equal(open.rows[0].observation.value.panelMediaTimeSeconds,3.25);
  assert.equal(open.rows[0].observation.value.moveRequestId,anchor.id);
  assert.equal(payload.active.p2[0].hpRecordId,open.rows[0].id);
  assert.deepEqual(replayForDecision(open.rows,updates[2].observedAt,{mediaTimeSeconds:3.5,sourceLabel:anchor.source.label}),[]);
  assert.deepEqual(regions(fresh),["decision_phase"]);
  assert.deepEqual(regions(close),["move_request_closed"]);
  assert.equal(close.rows[0].observation.value.moveRequestId,anchor.id);
  assert.equal(close.rows[0].observation.value.phase,"resolution");
});

test("abstains on unverified target, unknown turn, low confidence and wrong phase",()=>{
  for (const invalidate of [
    frame=>frame.turn={status:"unknown"},
    frame=>frame.observation.value.phase="forced_switch",
    frame=>frame.observation.value.panels.slot2=panel(list({...option("Ribbon Guard",0),targetVerified:false})),
    frame=>frame.observation.value.panels.slot2=panel(list(option("Ribbon Guard",3))),
    frame=>frame.observation.value.panels.slot2={...second.slot2,confidence:.4},
    frame=>frame.provenance.role="test_oracle"
  ]) {
    const reader = exporter();
    const frames = example();
    for (const frame of frames.slice(2,4)) invalidate(frame);
    assert.equal(frames.flatMap(row=>reader.update(row).rows).length,0);
  }
});

test("source and generation changes, missed callbacks and stale panels invalidate old requests",()=>{
  for (const change of [
    frame=>frame.generation++,
    frame=>frame.source.label="different-take.webm",
    frame=>frame.coverage={frame:"missed",missedCallbacks:1,regions:{}},
    frame=>frame.turn.value++,
    frame=>frame.mediaTimeSeconds+=2,
    frame=>frame.observation.value.panels.player_1={status:"unknown"}
  ]) {
    const reader = exporter();
    const frames = example();
    frames.slice(0,4).forEach(row=>reader.update(row));
    change(frames[4]);
    const result=reader.update(frames[4]);
    assert.deepEqual(regions(result),["decision_phase"]);
    assert.equal(result.rows[0].observation.status,"unknown");
    assert.equal(reader.update(frames[5]).context,undefined);
  }
  const reader = exporter();
  example().slice(0,4).forEach(row=>reader.update(row));
  let expired;
  for(let index=4;index<=16;index++) {
    const result=reader.update(makeFrame(index,second));
    if(result.reason==="panel-changed-or-expired") expired=result;
  }
  assert.equal(expired.rows[0].observation.status,"unknown");
});

test("a duplicated frame cannot corroborate panel values or backdate request invalidation",()=>{
  const reader = exporter();
  reader.update(makeFrame(0,{...teamPanels,...first}));
  reader.update(makeFrame(0,{...teamPanels,...first}));
  assert.equal(reader.update(makeFrame(1,{...teamPanels,...first,...second})).context,undefined);
  assert.equal(reader.update(makeFrame(2,second)).context,undefined);
  const fresh = exporter();
  const opened = example().slice(0,4).map(row=>fresh.update(row)).at(-1);
  const late = fresh.update(makeFrame(2));
  assert.equal(late.rows[0].observation.status,"unknown");
  assert.ok(Date.parse(late.rows[0].observedAt)>Date.parse(opened.context.decisionAt));
});
