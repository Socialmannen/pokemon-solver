import test from "node:test";
import assert from "node:assert/strict";
import { buildWarp, calibrationProblem, createImageQuality, screenEdges } from "../src/calibration.mjs";
import { inspectChampionsHp, parsePrintedHp, createHpConfirmation } from "../src/champions-hp.mjs";

test("giltiga siffror ger ett punktintervall eller ett utåt avrundat intervall", () => {
  for (const [text, player, interval] of [["41%",false,[41,41]],["36/180",true,[20,20]],["0%",false,[0,0]],["79/149",true,[53,54]]]) {
    const result = parsePrintedHp(text, player);
    assert.deepEqual([result.min, result.max], interval);
  }
  for (const text of ["50/0","81/80","101%","-1%","1O%","149/"]) assert.equal(parsePrintedHp(text, text.includes("/")),null);
});

test("HUD måste ha både över- och underkant", () => {
  for (const color of [[0,0,0],[180,10,140],[255,255,255]]) {
    for(let i=0;i<4;i++) assert.equal(inspectChampionsHp(() => color,i).status,"unknown");
  }
});

test("stabilitet kräver olika bildtider och försvinner vid lucka och spolning", () => {
  const tracker = createHpConfirmation();
  const result = { status:"observed", ...parsePrintedHp("41%", false) };
  assert.equal(tracker.update(result, 10).stable, false);
  assert.equal(tracker.update(result, 10).stable, false);
  assert.equal(tracker.update(result, 11).stable, false);
  assert.equal(tracker.update(result, 12).stable, true);
  assert.equal(tracker.update({status:"unknown"},13).stable, false);
  assert.equal(tracker.update(result,14).stable, false);
  tracker.update(result,15);
  assert.equal(tracker.update(result,16).stable, true);
  assert.equal(tracker.update(result,3).stable, false);
});

test("kvalitetsstatus visas efter tre rutor och återhämtar sig utan blink", () => {
  const quality = createImageQuality();
  assert.deepEqual(quality.update("moved"),{reason:null,blocked:true});
  assert.deepEqual(quality.update(null),{reason:null,blocked:false});
  quality.update("blur"); quality.update("blur");
  assert.deepEqual(quality.update("blur"),{reason:"blur",blocked:true});
  quality.update(null); quality.update(null);
  assert.deepEqual(quality.update(null),{reason:null,blocked:false});
  quality.update("glare"); quality.update("glare"); quality.update("glare");
  quality.reset();
  assert.deepEqual(quality.update(null),{reason:null,blocked:false});
});

function project([a,b,c,d,e,f,g,h], x, y) {
  const scale = g*x+h*y+1;
  return {x:(a*x+b*y+c)/scale,y:(d*x+e*y+f)/scale};
}
test("kraftig horisontell och vertikal perspektivförvrängning rätas upp", () => {
  const points = [[0,0],[1,0],[1,1],[0,1]];
  for (const forward of [[1.14,.02,.1,.20,.64,.14,.53,.04],[.70,.20,.13,.01,1.1,.10,.03,.50]]) {
    const corners = points.map(([x,y])=>project(forward,x,y));
    assert.equal(calibrationProblem(corners),null);
    const inverseSample = buildWarp(corners, 851, 479);
    for(const [x,y] of [...points,[.18,.79],[.5,.5],[.85,.13]]) {
      const expected = project(forward,x,y);
      const actual = project(inverseSample,x*851,y*479);
      assert.ok(Math.hypot(expected.x-actual.x,expected.y-actual.y)<1e-8);
    }
  }
  const crossed = [{x:0,y:0},{x:1,y:1},{x:1,y:0},{x:0,y:1}];
  assert.equal(buildWarp(crossed,851,479),null);
  assert.equal(buildWarp(crossed.slice(0,3),851,479),null);
  const tiny = points.map(([x,y]) => ({x:.4+x*.15,y:.4+y*.15}));
  assert.equal(calibrationProblem(tiny),"small");
  const severe = [{x:.1,y:.14},{x:.87,y:.48},{x:.89,y:.59},{x:.1,y:.94}];
  assert.equal(calibrationProblem(severe),"angle");
});

test("fysisk kant kan gå från synlig till försvunnen", () => {
  const width=100, height=100, pixels=Buffer.alloc(width*height*4);
  const corners=[{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.8},{x:.2,y:.8}];
  for(let y=20;y<80;y++) for(let x=20;x<80;x++) pixels.fill(220,(y*width+x)*4,(y*width+x)*4+3);
  assert.ok(screenEdges(pixels,width,height,corners).every(edge=>edge.matches>=5));
  pixels.fill(0);
  assert.ok(screenEdges(pixels,width,height,corners).every(edge=>edge.matches===0));
});
