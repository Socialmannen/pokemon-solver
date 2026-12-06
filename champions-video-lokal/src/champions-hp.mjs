import glyphBank from "./hp-glyph-bank.mjs";
import { glyphsAt } from "./hp-glyphs.mjs";

export const hpSlots = ["hp_player_1", "hp_player_2", "hp_opponent_1", "hp_opponent_2"];
// Sample coordinates are relative to the rectified 852 x 480 reference plane.
const layouts = [
  { header: [56, 170, 409, 438], bar: [79, 181, 444], number: [108,450,44,13], suffix: [148,455,36,9], maxWidth: 3 },
  { header: [236, 350, 409, 438], bar: [254, 357, 444], number: [283,450,44,13], suffix: [323,455,35,9], maxWidth: 3 },
  { header: [528, 640, 17, 47], bar: [542, 649, 55], number: [589,59,39,13], suffix: [627,63,13,9], maxWidth: 3 },
  { header: [708, 816, 17, 47], bar: [716, 823, 55], number: [764,59,39,13], suffix: [802,63,15,9], maxWidth: 3 }
];

function light([r, g, b]) {
  return Math.min(r, g, b) > 133 && Math.max(r, g, b) - Math.min(r, g, b) < 112;
}

function panel(read, [left, right, top, bottom], player, tinted = false) {
  const edge = (y) => {
    let count = 0;
    for (let x = left; x < right; x += 2) {
      const color = read(x, y);
      const [r, g, b] = color;
      const selection = tinted && r > 115 && g > 145 && g > r * .98 && b < g * .85;
      count += Number(light(color) || selection);
    }
    return count * 2 / (right - left);
  };
  if (Math.max(edge(top - 1), edge(top), edge(top + 1), edge(top + 2)) < .61 ||
      Math.max(edge(bottom - 3), edge(bottom - 2), edge(bottom - 1), edge(bottom)) < .48) return null;
  let colored = 0, grey = 0, count = 0;
  for (let y = top + 8; y <= bottom - 6; y += 3) {
    for (let x = left; x < right; x += 5) {
      const [r, g, b] = read(x, y);
      colored += Number(player ? b > 96 && b > r * 1.12 && b > g * 1.2 : r > 100 && r > g * 1.25 && r > b * 1.03);
      grey += Number(Math.max(r, g, b) < 145 && Math.max(r, g, b) - Math.min(r, g, b) < 32);
      count++;
    }
  }
  return colored / count > .56 ? "active" : grey / count > .60 ? "grey" : null;
}

function recognize(read, box, size) {
  const bank = glyphBank[size];
  const glyphs = glyphsAt(read, ...box);
  if (!glyphs.length || glyphs.length > (size === "small" ? 4 : 3)) return null;
  let result = "";
  for (const glyph of glyphs) {
    const nearest = Object.entries(bank).map(([digit, variants]) => {
      const distance = Math.min(...variants.map(([width, bits]) => {
        let errors = 0;
        for (let i = 0; i < bits.length; i++) errors += Number(bits[i] !== glyph.bits[i]);
        return errors / bits.length + Math.abs(width - glyph.width) * .028;
      }));
      return [digit, distance];
    }).sort((a,b) => a[1] - b[1]);
    if (nearest[0][1] > (size === "small" && nearest[0][0] === "/" ? .38 : .30) || nearest[1][1] - nearest[0][1] < .028) return null;
    result += nearest[0][0];
  }
  return result;
}

export function parsePrintedHp(readout, player) {
  if (!readout) return null;
  const match = (player ? /^([0-9]{1,3})\/([0-9]{1,3})$/ : /^([0-9]{1,3})%$/).exec(readout);
  if (!match) return null;
  const hp = Number(match[1]);
  const maxHp = player ? Number(match[2]) : 100;
  if (maxHp <= 0 || hp > maxHp) return null;
  const ratio = hp * 100 / maxHp;
  return { percent: Math.round(ratio), min: Math.floor(ratio), max: Math.ceil(ratio), method: "digits", readout };
}

function percentMark(read, [x, y, w, h]) {
  let upper = 0, lower = 0;
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      const bright = Math.min(...read(x + dx, y + dy)) >= 149;
      if (dy < 4 && dx < 8) upper += Number(bright);
      if (dy >= 4 && dx >= 4) lower += Number(bright);
    }
  }
  return upper >= 3 && lower >= 3 && upper + lower < 45;
}

function filled([r,g,b]) {
  return (g > 85 && g > b * 1.42 && g > r * 1.05) ||
    (r > 126 && r > b * 1.55 && (g > b * 1.25 || r > g * 1.6));
}

function measureBar(read, [left, right, center]) {
  const lengths = [];
  for (const dy of [-1, 0, 1]) {
    const row = Array.from({ length: right - left }, (_, i) => filled(read(left + i, center + dy)));
    if (!row.slice(0, 6).some(Boolean)) continue;
    let end = 0;
    let holes = 0;
    for (let i = 0; i < row.length && holes < 4; i++) {
      if (row[i]) { end = i + 1; holes = 0; }
      else holes++;
    }
    if (end < 4 || row.slice(end + 4).filter(Boolean).length > 5) continue;
    lengths.push(end);
  }
  if (lengths.length < 2) return null;
  const min = Math.min(...lengths);
  const max = Math.max(...lengths);
  if (max - min > 6) return null;
  const length = right - left;
  // Include endpoint calibration and changes across scan lines.
  return { method: "bar", percent: Math.round((min + max) * 50 / length),
    min: Math.max(0, Math.floor((min - 4) * 100 / length)),
    max: Math.min(100, Math.ceil((max + 4) * 100 / length)) };
}

function filmedFill([r, g, b]) {
  return (g > 95 && g > b * 1.24 && g > r * 1.12) ||
    (r > 132 && r > b * 1.6 && g < r * .98 && (g > b * 1.28 || r > g * 1.65));
}

function measureFilmedBar(read, [left, right, center]) {
  const width = right - left;
  const rows = [];
  for (let y = center - 7; y <= center + 7; y++) {
    const ink = Array.from({ length: width + 30 }, (_, i) => filmedFill(read(left - 15 + i, y)));
    const start = ink.indexOf(true);
    if (start < 0 || start > 29) { rows.push(null); continue; }
    let end = start;
    let holes = 0;
    for (let i = start; i < ink.length && holes < 4; i++) {
      if (ink[i]) { end = i + 1; holes = 0; }
      else holes++;
    }
    const length = end - start;
    const tail = ink.slice(end + 4, start + width).filter(Boolean).length;
    rows.push(length >= 5 && length <= width + 9 && tail <= 8 ? { start, length } : null);
  }

  // A narrow selection highlight can run along the full panel. Require a band
  // of aligned rows, rather than using the longest bright line alone.
  let best = null;
  for (let i = 0; i + 4 < rows.length; i++) {
    const window = rows.slice(i, i + 5);
    if (window.some(row => !row)) continue;
    const starts = window.map(row => row.start);
    const lengths = window.map(row => row.length);
    if (Math.max(...starts) - Math.min(...starts) > 6 || Math.max(...lengths) - Math.min(...lengths) > 12) continue;
    const minLength = Math.min(...lengths), maxLength = Math.max(...lengths);
    if (!best || maxLength > best.maxLength) best = { minLength, maxLength };
  }
  if (!best) return null;
  const min = Math.max(0, Math.floor(((best.minLength - 7) * 100 / width) / 5) * 5);
  const max = Math.min(100, Math.ceil(((best.maxLength + 7) * 100 / width) / 5) * 5);
  return { method: "bar", percent: Math.min(100, Math.round((best.minLength + best.maxLength) * 50 / width)), min, max };
}

const alignedOffsets = [[0,0],[0,-1],[0,1],[-2,0],[2,0],[0,-2],[0,2]];
const filmedOffsets = [...alignedOffsets, ...Array.from({ length: 27 }, (_, i) => i + 3)
  .flatMap(y => [[0,-y],[0,y]]),
  ...[-6, 6].flatMap(x => Array.from({ length: 25 }, (_, i) => [x, i * 2 - 24]))];

const filmedPlayerOffsets = [...filmedOffsets, ...filmedOffsets.map(([x, y]) => [x, y, true])];

export function inspectChampionsHp(getPixel, index, filmed = false) {
  const layout = layouts[index];
  const player = index < 2;
  const candidates = filmed ? (player ? filmedPlayerOffsets : filmedOffsets) : alignedOffsets;

  for (const [dx, dy, tinted] of candidates) {
    const read = dx || dy ? (x,y) => getPixel(x + dx, y + dy) : getPixel;
    const type = panel(read, layout.header, player, tinted);
    if (!type) continue;
    const number = recognize(read, layout.number, "large");
    const suffix = player ? recognize(read, layout.suffix, "small") : percentMark(read, layout.suffix) ? "%" : null;
    const digits = parsePrintedHp(number && suffix ? number + suffix : null, player);
    const bar = type === "active" ? (filmed ? measureFilmedBar : measureBar)(read, layout.bar) : null;
    if (type === "grey" && digits?.max !== 0) continue;
    if (digits && bar && (digits.max < bar.min - 3 || digits.min > bar.max + 3)) {
      return { status: "unknown", reason: "digit_bar_conflict", digits, bar };
    }
    if (digits || bar) return { status: "observed", confidence: digits ? .95 : .7, ...(digits ?? bar), digits, bar };
  }
  return { status: "unknown", reason: "hp_panel_unreadable" };
}

export function createHpConfirmation() {
  let lastTime = null, lastKey = "", count = 0;
  const recentBars = [];
  return {
    reset() { lastTime = null; lastKey = ""; count = 0; recentBars.length = 0; },
    update(result, mediaTime, filmed = false) {
      if (lastTime !== null && mediaTime < lastTime) this.reset();
      if (result.status !== "observed") { this.reset(); return { ...result, stable: false }; }
      if (filmed && result.method === "bar") {
        if (lastTime !== null && mediaTime - lastTime > .18) recentBars.length = 0;
        if (lastTime !== mediaTime) {
          recentBars.push({ min: result.min, max: result.max });
          if (recentBars.length > 3) recentBars.shift();
          lastTime = mediaTime;
        }
        lastKey = "";
        count = 0;
        const lo = recentBars.map(row => row.min), hi = recentBars.map(row => row.max);
        const mid = recentBars.map(row => (row.min + row.max) / 2);
        const min = Math.min(...lo), max = Math.max(...hi);
        const stable = recentBars.length === 3 && Math.max(...lo) <= Math.min(...hi) &&
          Math.max(...mid) - Math.min(...mid) <= 8 && max - min <= 30;
        return stable ? { ...result, min, max, stable } : { ...result, stable: false };
      }
      recentBars.length = 0;
      const key = result.readout ?? result.min + ":" + result.max;
      if (mediaTime !== lastTime) {
        count = key === lastKey ? count + 1 : 1;
        lastTime = mediaTime;
        lastKey = key;
      }
      return { ...result, stable: key === lastKey && count >= 3 };
    }
  };
}
