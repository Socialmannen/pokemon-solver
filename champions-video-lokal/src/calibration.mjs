export function calibrationProblem(points) {
  if (points.length !== 4 || points.some(({x,y}) => !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1 || y > 1)) return "corners";
  const edges = points.map((a, i) => ({ x: points[(i+1)%4].x - a.x, y: points[(i+1)%4].y - a.y }));
  const lengths = edges.map(({x,y}) => Math.hypot(x,y));
  if (edges.some((a,i) => {
    const b = edges[(i+1)%4];
    return a.x*b.y - a.y*b.x < .007;
  })) return "corners";
  const area = Math.abs(points.reduce((sum, a, i) => {
    const b = points[(i+1)%4];
    return sum + a.x*b.y - a.y*b.x;
  },0)/2);
  if (area < .12) return "small";
  if (Math.min(...lengths) < .14 || Math.min(lengths[0], lengths[2])/Math.max(lengths[0], lengths[2]) < .28 ||
      Math.min(lengths[1], lengths[3])/Math.max(lengths[1], lengths[3]) < .28) return "angle";
  return null;
}

export function createImageQuality() {
  let pending = null, count = 0, visible = null;
  return {
    reset() { pending = null; visible = null; count = 0; },
    update(reason) {
      count = reason === pending ? count + 1 : 1;
      pending = reason;
      if (count >= 3) visible = pending;
      return { reason: visible, blocked: Boolean(reason || visible) };
    }
  };
}

function luminance(pixels, width, x, y) {
  const offset = (y * width + x) * 4;
  return (pixels[offset] * 2 + pixels[offset+1] * 5 + pixels[offset+2]) / 8;
}

// Find a persistent intensity transition around the physical screen border.
export function screenEdges(pixels, width, height, corners) {
  return corners.map((a, i) => {
    const b = corners[(i+1)%4];
    const ax = a.x*(width-1), ay = a.y*(height-1);
    const dx = (b.x-a.x)*(width-1), dy = (b.y-a.y)*(height-1);
    const length = Math.hypot(dx,dy);
    const nx = -dy/length, ny = dx/length;
    const offsets = [];
    let strength = 0;
    for (const t of [.18,.29,.4,.5,.6,.71,.82]) {
      const px = ax + dx*t, py = ay + dy*t;
      let best = 0, location = 0;
      for (let d=-9; d<=9; d++) {
        const x1 = Math.round(px+nx*(d-2)), y1 = Math.round(py+ny*(d-2));
        const x2 = Math.round(px+nx*(d+2)), y2 = Math.round(py+ny*(d+2));
        if ([x1,x2].some(x => x<0 || x>=width) || [y1,y2].some(y => y<0 || y>=height)) continue;
        const edge = Math.abs(luminance(pixels,width,x1,y1)-luminance(pixels,width,x2,y2));
        if (edge > best) { best = edge; location = d; }
      }
      if (best >= 26) { offsets.push(location); strength += best; }
    }
    const ordered = offsets.sort((x,y)=>x-y);
    return { matches: ordered.length, offset: ordered[Math.floor(ordered.length/2)] ?? 0, strength: strength / Math.max(1, ordered.length) };
  });
}
function solveLinear(matrix, values) {
  const size = values.length;
  const rows = matrix.map((row, i) => [...row, values[i]]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    if (Math.abs(rows[pivot][column]) < 1e-10) return null;
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const divisor = rows[column][column];
    for (let j = column; j <= size; j += 1) rows[column][j] /= divisor;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = rows[row][column];
      for (let j = column; j <= size; j += 1) rows[row][j] -= factor * rows[column][j];
    }
  }
  return rows.map((row) => row[size]);
}

export function buildWarp(points, width, height) {
  if (calibrationProblem(points)) return null;
  const targets = [[0, 0], [width, 0], [width, height], [0, height]];
  const matrix = [], values = [];
  points.forEach((point, index) => {
    const [u, v] = targets[index];
    matrix.push([u, v, 1, 0, 0, 0, -u * point.x, -v * point.x], [0, 0, 0, u, v, 1, -u * point.y, -v * point.y]);
    values.push(point.x, point.y);
  });
  return solveLinear(matrix, values);
}


export function displacedScreenEdges(edges, reference) {
  return edges.filter((edge, i) => edge.matches >= 5 &&
    Math.abs(edge.offset) >= 5 && Math.abs(edge.offset - reference[i].offset) >= 5).length;
}
