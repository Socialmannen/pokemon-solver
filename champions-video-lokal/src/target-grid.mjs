export const targetGridWidth = 142;
export const targetGridHeight = 80;
const red = (r,g,b) => r-b>=10 && r-g>=26;
const blue = (r,g,b) => b-r>=28 && b-g>=27;
const highlight = (r,g,b) => r>=105 && g>=120 && r-b>=32 && g-b>=50;

const rails = [
  [.197,.237,.26,.46,red,.8], [.746,.773,.26,.46,red,.8],
  [.20,.237,.61,.79,blue,.83], [.747,.777,.61,.79,blue,.83],
  [.46,.75,.907,.943,blue,.83]
];
const tiles = [
  ["opponent_1",.284,.438,.29,.44], ["opponent_2",.537,.704,.29,.44],
  ["player_1",.284,.438,.60,.76], ["player_2",.537,.704,.60,.76]
];

function share(frame,left,right,top,bottom,test) {
  let hits = 0, seen = 0;
  for (let y = Math.ceil(top*targetGridHeight); y < bottom*targetGridHeight; y++) {
    for (let x = Math.ceil(left*targetGridWidth); x < right*targetGridWidth; x++) {
      const at = 3*(y*targetGridWidth+x);
      hits += Number(test(frame[at],frame[at+1],frame[at+2]));
      seen++;
    }
  }
  return hits/seen;
}

export function inspectTargetGrid(frame) {
  if (frame.length !== targetGridWidth*targetGridHeight*3 ||
      !rails.every(([left,right,top,bottom,test,min])=>share(frame,left,right,top,bottom,test)>=min)) return;
  const highlightedPositions = tiles.filter(([,left,right,top,bottom])=>share(frame,left,right,top,bottom,highlight)>=.36)
    .map(([position])=>position);
  if (highlightedPositions.length) return { panel:"target_grid",highlightedPositions };
}
