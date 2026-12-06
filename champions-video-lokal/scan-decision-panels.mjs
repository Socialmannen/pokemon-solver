import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createMoveMenuReader, decisionCrop } from "./src/move-menu-reader.mjs";
import { inspectTargetGrid, targetGridWidth, targetGridHeight } from "./src/target-grid.mjs";

const [decoder, video, output, matchId, startArg = "0", durationArg] = process.argv.slice(2);
const start = Number(startArg);
const duration = durationArg === undefined ? undefined : Number(durationArg);
if (!decoder || !video || !output || !matchId?.trim() || !Number.isFinite(start) || start < 0 ||
    (duration !== undefined && (!Number.isFinite(duration) || duration <= 0))) {
  throw new Error("node scan-decision-panels.mjs <ffmpeg.exe> <upprätad-video> <paneler.jsonl> <match-id> [startsekund] [längd]");
}
const folder = await mkdtemp(join(tmpdir(),"champions-menu-"));
const rate = 6;
const { x,y,width,height,zoom } = decisionCrop;
const crop = [width,height,x,y].join(":");
try {
  const cut = duration === undefined ? [] : ["-t",String(duration)];
  const decode = spawnSync(decoder,["-v","error","-xerror","-ss",String(start),"-i",resolve(video),...cut,
    "-vf","fps="+rate+":start_time=0:round=up,scale=852:480,crop="+crop+
      ",format=gbrp,extractplanes=r,scale="+width*zoom+":"+height*zoom+
      ":flags=lanczos,unsharp=5:5:1.6,lut=y='clip((val-100)*3,0,255)'",
    "-an","-threads","1","-compression_level","1",join(folder,"frame-%08d.png")],
  { stdio:["ignore","ignore","pipe"], windowsHide:true });
  if (decode.error || decode.status !== 0) throw decode.error ?? new Error(decode.stderr.toString("utf8"));
  const script = await readFile(new URL("./ocr-battle-log.ps1",import.meta.url),"utf8");
  const result = spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-EncodedCommand",
    Buffer.from(script,"utf16le").toString("base64")],{
    env:{ ...process.env, CHAMPIONS_OCR_FRAMES:folder, CHAMPIONS_OCR_WORD_BOXES:"1" },
    encoding:"utf8", windowsHide:true, maxBuffer:80*1024*1024
  });
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr);

  const grids = await readTargetGrids(decoder,video,start,cut,rate);
  const catalog = JSON.parse(await readFile(new URL("./src/ocr-catalog.json",import.meta.url),"utf8"));
  const inspect = createMoveMenuReader(catalog.moves);
  const recognized = result.stdout.trim().split(/\r?\n/u).map(line=>JSON.parse(line));
  const language = recognized.shift()?.language;
  if (!recognized.length || grids.length !== recognized.length) {
    throw new Error("OCR och bildrutorna gav olika antal prov.");
  }
  const source = {type:"file",label:basename(video)};
  const observedAt = new Date().toISOString();
  const region = "move_menu_panels";
  const rows = recognized.map((row,index)=>{
    if (row.frame !== "frame-"+String(index+1).padStart(8,"0") || !Array.isArray(row.words)) {
      throw new Error("OCR-rutorna saknas eller ligger i fel ordning.");
    }
    const reading = grids[index] ?? inspect(row.words);
    const isReadable = reading.panel !== "unknown";
    return {
      contractVersion:"champions-observation/1",kind:"screen_observation",id:randomUUID(),source,matchId,generation:0,
      observedAt,mediaTimeSeconds:start+index/rate,turn:{status:"unknown"},confidence:isReadable ? .65 : 0,
      coverage:{frame:"partial",regions:{[region]:isReadable?"observed":"unknown"}},
      observation:{region,status:isReadable?"observed":"unknown",stable:false,value:{ phase:"unknown",...reading }},
      provenance:{role:"input",fixture:false}
    };
  });
  await writeFile(output,rows.map(row=>JSON.stringify(row)+"\n").join(""),{flag:"wx"});
  console.log(JSON.stringify({language,frames:rows.length,first:rows[0].mediaTimeSeconds,last:rows.at(-1).mediaTimeSeconds,
    panels:Object.fromEntries(Object.entries(Object.groupBy(rows,row=>row.observation.value.panel)).map(([k,v])=>[k,v.length]))}));
} finally {
  await rm(folder,{recursive:true,force:true});
}

async function readTargetGrids(decoder, video, start, cut, rate) {
  const process = spawn(decoder,["-v","error","-xerror","-ss",String(start),"-i",resolve(video),...cut,
    "-vf","fps="+rate+":start_time=0:round=up,scale="+targetGridWidth+":"+targetGridHeight+":flags=area",
    "-an","-pix_fmt","rgb24","-f","rawvideo","pipe:1"],
  { windowsHide:true, stdio:["ignore","pipe","inherit"] });
  const closed = once(process,"close");
  closed.catch(()=>{});
  const frame = Buffer.alloc(targetGridWidth*targetGridHeight*3);
  const rows = [];
  let offset = 0;
  for await (const chunk of process.stdout) {
    for (let index = 0; index < chunk.length;) {
      const copied = chunk.copy(frame,offset,index);
      index += copied;
      offset += copied;
      if (offset === frame.length) {
        rows.push(inspectTargetGrid(frame));
        offset = 0;
      }
    }
  }
  const [code] = await closed;
  if (code || offset) throw new Error("Målrutornas avkodning slutfördes inte.");
  return rows;
}
