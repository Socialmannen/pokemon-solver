// An italic digit has a different horizontal offset on each scan line.
export function glyphsAt(readPixel, x, y, width, height, threshold = 168) {
  const mask = Array.from({ length: height }, (_, row) =>
    Array.from({ length: width }, (_, col) => {
      const [r,g,b] = readPixel(x + col - Math.round(row * 0.30), y + row);
      return Math.min(r,g,b) >= threshold && Math.max(r,g,b) - Math.min(r,g,b) <= 68;
    }));
  const spans = [];
  let start = -1;
  for (let col = 0; col <= width; col++) {
    const active = col < width && mask.some(row => row[col]);
    if (active && start < 0) start = col;
    if (!active && start >= 0) {
      if (col - start >= 2) spans.push([start, col]);
      start = -1;
    }
  }
  return spans.flatMap(([left, right]) => {
    const visible = mask.map(row => row.slice(left, right));
    const top = visible.findIndex(row => row.some(Boolean));
    const bottom = visible.findLastIndex(row => row.some(Boolean));
    if (bottom - top + 1 < height * 0.55) return [];
    const bits = Array.from({ length: 10 }, (_, row) =>
      Array.from({ length: 7 }, (_, col) =>
        visible[top + Math.floor((row + 0.5) * (bottom - top + 1) / 10)]
          [Math.floor((col + 0.5) * (right - left) / 7)] ? "1" : "0").join("")).join("");
    return [{ left: x + left, width: right - left, bottom: y + bottom, bits }];
  });
}
