import { createNameMatcher } from "./ocr-name-match.mjs";

const rowCenters = [.583,.695,.808,.923];
export const decisionCrop = { x:592, y:160, width:254, height:316, zoom:5 };
const normal = word => ({
  text:word.text,
  x:(decisionCrop.x+(word.x+word.width/2)/decisionCrop.zoom)/852,
  y:(decisionCrop.y+(word.y+word.height/2)/decisionCrop.zoom)/480
});

export function createMoveMenuReader(moves) {
  const match = createNameMatcher(moves,true);
  return raw => {
    const words = raw.map(normal);
    const text = (left, top, right, bottom) => words
      .filter(word=>word.x>=left && word.x<=right && word.y>=top && word.y<=bottom)
      .sort((a,b)=>a.x-b.x).map(word=>word.text).join(" ");
    const fight = words.some(word=>/^fight$/iu.test(word.text) && word.x>=.84 && word.y>=.59 && word.y<=.81);
    const pokemon = words.some(word=>/^pok[eé]mon?$/iu.test(word.text) && word.x>=.8 && word.y>=.81);
    if (fight && pokemon) return { panel:"fight_button" };

    const info = words.some(word=>/^info$/iu.test(word.text) && word.x>=.91 && word.y>=.38 && word.y<=.52);
    const geometries = [0,-.035].map(offset=>{
      const rows = rowCenters.flatMap((center,index) => {
        const y = center+offset;
        const label = text(.768,y-.025,.906,y+.024);
        const name = match(label);
        return name && (name.correction?.edits ?? 0)<=1
          ? [{ index:index+1,move:name.name,...(name.correction ? { ocrCorrection:name.correction } : {}) }]
          : [];
      });
      const pp = rowCenters.filter(center=>words.some(word=>word.x>=.92 && word.x<=.97 &&
        Math.abs(word.y-(center+offset-.024))<=.023 && /^\d{1,2}$/u.test(word.text))).length;
      return {rows,pp};
    });
    const {rows,pp} = geometries.sort((a,b)=>b.rows.length-a.rows.length||b.pp-a.pp)[0];
    if ((rows.length>=2 && (info || pp>=2)) || (info && rows.length===1 && pp>=1 && !rows[0].ocrCorrection)) {
      return { panel:"move_list", visibleMoves:rows };
    }
    return { panel:"unknown" };
  };
}
