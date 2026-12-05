export const denseBattleRate = 24;
export const textProbeWidth = 336;
export const textProbeHeight = 37;
const frameBytes = textProbeWidth * textProbeHeight;

function hasTextEdges(pixels, offset) {
  const counts = new Uint8Array(textProbeHeight);
  for (let y = 1; y < textProbeHeight - 1; y++) {
    const row = offset + y * textProbeWidth;
    for (let x = 4; x < 247; x++) {
      const at = row + x;
      const value = pixels[at];
      if (value < 108 || value - pixels[at - 2] < 21 || value - pixels[at + 2] < 21 ||
          Math.max(pixels[at - textProbeWidth], pixels[at + textProbeWidth]) < value - 32) continue;
      counts[y]++;
    }
  }
  for (let y = 1; y < counts.length - 2; y++) {
    if (counts[y] >= 7 && counts[y + 1] >= 5 && counts[y + 2] >= 3) return true;
  }
  return false;
}

export function selectBattleSamples(pixels) {
  if (!pixels.length || pixels.length % frameBytes) throw new RangeError("Incomplete text probe frames.");
  const frames = pixels.length / frameBytes;
  const selected = [];
  let denseThrough = -1;
  for (let frame = 0; frame < frames; frame++) {
    if (hasTextEdges(pixels, frame * frameBytes)) denseThrough = frame + 5;
    if (frame % 4 === 0 || frame <= denseThrough) selected.push(frame);
  }
  return selected;
}

export function sampleSelectExpression(indices) {
  const ranges = [];
  for (const index of indices) {
    const previous = ranges.at(-1);
    if (previous && index === previous[1] + 1) previous[1] = index;
    else ranges.push([index, index]);
  }
  return ranges.map(([first, last]) => first === last ? "eq(n," + first + ")" :
    "between(n," + first + "," + last + ")").join("+");
}
