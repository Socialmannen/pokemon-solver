const region = "move_menu_panels";
const boosts = { atk:0,def:0,spa:0,spd:0,spe:0,accuracy:0,evasion:0 };
const field = { weather:"",terrain:"",trickRoomTurns:0,tailwindTurnsP1:0,tailwindTurnsP2:0 };
export const panel = value => ({ status:"observed",confidence:.98,value });
export const option = (move,targetLoc) => ({move,targetLoc,targetVerified:true});
export const list = (...options) => ({complete:true,options});
const actor = (species,min,max) => ({species,status:"",boosts,hpPercent:{min,max}});
export const teamPanels = {
  player:panel("p2"),field:panel(field),
  player_1:panel(actor("Fable Finch",93,95)),player_2:panel(actor("Pebble Kite",68,71)),
  opponent_1:panel(actor("Mint Moth",88,93)),opponent_2:panel(actor("Cinder Mole",86,90))
};
export const first = { slot1:panel(list(option("Paper Cyclone",1),option("Paper Cyclone",2))) };
export const second = { slot2:panel(list(option("Ribbon Guard",0))) };
export function makeFrame(index,panels = {},phase = "move") {
  return structuredClone({
    contractVersion:"champions-observation/1",kind:"screen_observation",id:"invented-frame-"+index,
    source:{type:"file",label:"invented-panels.webm"},matchId:"fabricated-match",generation:1,
    mediaTimeSeconds:3+index/4,observedAt:new Date(Date.UTC(2026,0,1,12,0,index/4,(index%4)*250)).toISOString(),
    presentedFrames:index,turn:{status:"known",value:3},confidence:.98,
    coverage:{frame:"clear",regions:{[region]:"observed"}},
    observation:{region,status:"observed",stable:true,value:{phase,panels}},
    provenance:{role:"input",fixture:true}
  });
}
export const example = () => [
  makeFrame(0,{...teamPanels,...first}),makeFrame(1,{...teamPanels,...first}),
  makeFrame(2,second),makeFrame(3,second),makeFrame(4),makeFrame(5,{},"resolution")
];
