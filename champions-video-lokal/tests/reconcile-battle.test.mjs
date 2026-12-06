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


test("uses a third OCR pass without duplicating matching sightings", () => {
  const a = {observations:[event("a",8,"Protect")],diagnostics:[]};
  const b = {observations:[event("b",8.1,"Protect")],diagnostics:[]};
  const c = {observations:[event("c",8.2,"Protect"),event("d",9,"Iron Head")],diagnostics:[]};
  const rows = reconcileBattleTracks(a,b,[],c);
  assert.deepEqual(rows.map(row=>row.id),["a","d"]);
});
test("recovers a short move with independent evidence from the same clip", () => {
  const a = {observations:[event("a",8,"Protect")],diagnostics:[sample(5.1,"used Hetping Hand!")]};
  const b = {observations:[],diagnostics:[]};
  const evidence = {observations:[],diagnostics:[
    {...sample(5, "jsed Helping Hand!"), shortMoveEvidence:true, shortSourceLabel:"phone.mp4"}
  ]};
  const catalog = {species:[],moves:["Helping Hand","Protect"]};
  const found = reconcileBattleTracks(a,b,catalog,evidence);
  assert.deepEqual(found.map(row => [row.mediaTimeSeconds,row.event.move]), [[5.1,"Helping Hand"],[8,"Protect"]]);
  evidence.diagnostics[0].shortSourceLabel = "different.mp4";
  assert.deepEqual(reconcileBattleTracks(a,b,catalog,evidence).map(row=>row.id),["a"]);
  evidence.diagnostics[0].shortSourceLabel = "phone.mp4";
  evidence.diagnostics[0].lines = ["jsed Hetping Hand!"];
  assert.deepEqual(reconcileBattleTracks(a,b,catalog,evidence).map(row=>row.id),["a"]);
});

test("sends out a nickname only with independent reads of a switch cue", () => {
  const a = {observations:[event("a",8,"Protect")],diagnostics:[sample(5.1,"Go! Livewire!")]};
  const b = {observations:[],diagnostics:[sample(5.2,"Gol Livewire!")]};
  const evidence = {observations:[],diagnostics:[
    {...sample(5, "Go! Livewire!"), switchEvidence:true, switchSourceLabel:"phone.mp4"}
  ]};
  const found = reconcileBattleTracks(a,b,[],evidence);
  assert.deepEqual(found[0].event.subjects, ["Livewire"]);
  assert.equal(found[0].mediaTimeSeconds, 5.2);
  evidence.diagnostics[0].mediaTimeSeconds = 5.1;
  assert.deepEqual(reconcileBattleTracks(a,b,[],evidence).map(row=>row.id),["a"]);
});

test("withdrawal correction cannot learn the nickname from future frames", () => {
  const a = {observations:[event("a",3,"Protect")],diagnostics:[
    sample(3,"Valcon used Protect!"),sample(4,"Valcon lost some HP!"),sample(6,"ralcon, come back!")
  ]};
  const b = {observations:[],diagnostics:[
    sample(3.1,"Valcon used Protect!"),sample(4.1,"Valcon lost some HP!"),sample(6.1,"tacon, come back!")
  ]};
  const evidence = {observations:[],diagnostics:[
    {...sample(6.2,"Valcon. cone back!"),switchEvidence:true,switchSourceLabel:"phone.mp4"}
  ]};
  const result = reconcileBattleTracks(a,b,[],evidence);
  assert.deepEqual(result.map(row=>[row.mediaTimeSeconds,row.event.action]),[[3,undefined],[6.2,"withdraw"]]);
  b.diagnostics[1].mediaTimeSeconds = 6.5;
  assert.deepEqual(reconcileBattleTracks(a,b,[],evidence).map(row=>row.id),["a"]);
});

test("short move evidence does not duplicate a longer on-screen message", () => {
  const a = {observations:[event("a",5,"Kowtow Cleave")],diagnostics:[sample(5.68,"used Kowtow Cteave!")]};
  const b = {observations:[],diagnostics:[]};
  const evidence = {observations:[],diagnostics:[
    {...sample(5.64, "used Kowtow Cleave!"), shortMoveEvidence:true, shortSourceLabel:"phone.mp4"}
  ]};
  const result = reconcileBattleTracks(a,b,{species:[],moves:["Kowtow Cleave"]},evidence);
  assert.deepEqual(result.map(row=>row.id),["a"]);
});

test("chroma verifies a move only with a verb and repeated exact text", () => {
  const a = {observations:[event("a",8,"Protect")],diagnostics:[]};
  const b = {observations:[],diagnostics:[]};
  const loose = {observations:[],diagnostics:[
    {...sample(5.2,"d Earth Power!"),chroma:"loose",chromaSourceLabel:"phone.mp4"},
    {...sample(5.25,"d Earth Power!"),chroma:"loose",chromaSourceLabel:"phone.mp4"}
  ]};
  const strict = {observations:[],diagnostics:[
    {...sample(5.05,"used Orth Power!"),chroma:"strict",chromaSourceLabel:"phone.mp4"}
  ]};
  const catalog = {species:[],moves:["Protect","Earth Power","Stored Power"]};
  assert.deepEqual(reconcileBattleTracks(a,b,catalog,loose,strict).map(r=>[r.mediaTimeSeconds,r.event.move]),[[5.25,"Earth Power"],[8,"Protect"]]);
  strict.diagnostics[0].lines = ["used Power!"];
  assert.deepEqual(reconcileBattleTracks(a,b,catalog,loose,strict).map(r=>r.id),["a"]);
  strict.diagnostics[0].lines = ["used Orth Power!"];
  loose.diagnostics[1].mediaTimeSeconds = 5.2;
  assert.deepEqual(reconcileBattleTracks(a,b,catalog,loose,strict).map(r=>r.id),["a"]);
});
