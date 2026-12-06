import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectTargetGrid, targetGridWidth as width, targetGridHeight as height } from "../src/target-grid.mjs";
import { createMoveMenuReader, decisionCrop } from "../src/move-menu-reader.mjs";

test("recognizes a structured target grid and reports only visible highlights",()=>{
  const frame = Buffer.alloc(width*height*3);
  function paint(left,right,top,bottom,color) {
    for (let y=Math.floor(top*height);y<bottom*height;y++) {
      for (let x=Math.floor(left*width);x<right*width;x++) frame.set(color,3*(x+y*width));
    }
  }
  paint(.18,.79,.16,.51,[200,45,80]);
  paint(.18,.79,.52,.82,[25,30,220]);
  paint(.43,.78,.9,.95,[20,25,213]);
  paint(.54,.70,.27,.45,[190,225,79]);
  assert.deepEqual(inspectTargetGrid(frame),{panel:"target_grid",highlightedPositions:["opponent_2"]});
  paint(.18,.26,.56,.84,[10,10,10]);
  assert.equal(inspectTargetGrid(frame),undefined);
});

test("requires corroborating menu structure before citing readable move labels",()=>{
  const inspect = createMoveMenuReader(["Paper Cyclone","Ribbon Guard"]);
  const box = (text,x,y)=>({text,x:(x*852-decisionCrop.x)*decisionCrop.zoom-5,y:(y*480-decisionCrop.y)*decisionCrop.zoom-5,width:10,height:10});
  const first = [box("Paper",.79,.583),box("Cyclone",.84,.583)];
  const second = [box("Ribbon",.79,.695),box("Guard",.84,.695)];
  assert.equal(inspect([...first,...second]).panel,"unknown");
  const result=inspect([...first,...second,box("Info",.944,.48)]);
  assert.deepEqual(result,{panel:"move_list",visibleMoves:[{index:1,move:"Paper Cyclone"},{index:2,move:"Ribbon Guard"}]});
});
