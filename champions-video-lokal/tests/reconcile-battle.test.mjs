import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileBattleTracks } from "../src/reconcile-battle.mjs";
import { replayForDecision } from "../src/replay-adapter.mjs";

const observedAt = "2026-12-05T16:00:00.000Z";
const event = (id, time, move, source = "phone.mp4") => ({
  contractVersion:"champions-observation/1",kind:"match_event",id,observedAt,mediaTimeSeconds:time,
  source:{type:"file",label:source},event:{name:"move_observed",move,detail:"used "+move},
  provenance:{role:"input",fixture:true}
});
const sample = (time, ...lines) => ({ mediaTimeSeconds:time, lines });

test("combines alternative scans and dates actor evidence to its actual confirmation frame", () => {
  const a = { observations:[event("a",8,"Iron Head")],diagnostics:[
    sample(8.1,"Tbo opposing Corviknight used Iron Head!"),
    sample(8.2,"The opposing Corviknight used Iron Head!")
  ] };
  const b = { observations:[event("b",8.05,"Iron Head"),event("c",9,"Protect")],diagnostics:[] };
  const result = reconcileBattleTracks(a,b,["Corviknight"]);
  assert.equal(result.length,2);
  assert.equal(result[0].event.actor,"Corviknight");
  assert.equal(result[0].event.side,undefined);
  assert.equal(result[0].mediaTimeSeconds,8.2);
  assert.equal(replayForDecision(result,observedAt,{mediaTimeSeconds:8.15,sourceLabel:"phone.mp4"}).length,0);
  assert.equal(replayForDecision(result,observedAt,{mediaTimeSeconds:8.2,sourceLabel:"phone.mp4"}).length,1);
});

test("leaves the actor unknown when two exact names conflict and rejects another video", () => {
  const a = { observations:[event("a",8,"Protect")],diagnostics:[
    sample(8,"Corviknight used Protect!"),
    sample(8.1,"Corviknight used Protect!"),
    sample(8.2,"Pelipper used Protect!")
  ] };
  const b = {observations:[],diagnostics:[]};
  assert.equal(reconcileBattleTracks(a,b,["Corviknight","Pelipper"])[0].event.actor,undefined);
  b.observations.push(event("b",8,"Protect","other.mp4"));
  assert.throws(()=>reconcileBattleTracks(a,b,["Corviknight","Pelipper"]),/same source/);
});
