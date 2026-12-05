export function inspectHpPixels(pixels, width, height) {
  if (!pixels || width < 1 || height < 1 || pixels.length < width * height * 4) {
    return { status: "unknown", reason: "invalid_pixels", confidence: 0 };
  }
  let filled = 0, empty = 0, glare = 0, midtone = 0;
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4, r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const saturation = max === 0 ? 0 : (max - min) / max;
    const coloredFill = saturation > 0.28 && max > 68 && (
      (g > r * 1.18 && g > b * 1.04) ||
      (r > g * 1.28 && r > b * 1.18) ||
      (r > 145 && g > 100 && r > b * 1.35 && g > b * 1.2)
    );
    if (coloredFill) filled += 1;
    else if (max < 88) empty += 1;
    else if (min > 226) glare += 1;
    else midtone += 1;
  }
  const total = width * height;
  const coverage = (filled + empty) / total;
  const glareRatio = glare / total, midRatio = midtone / total;
  if (glareRatio > 0.09) return { status: "unknown", reason: "glare", confidence: 0, coverage };
  if (midRatio > 0.25) return { status: "unknown", reason: "blur_or_occlusion", confidence: 0, coverage };
  if (coverage < 0.72 || filled + empty < 20) return { status: "unknown", reason: "insufficient_coverage", confidence: 0, coverage };
  const percent = Math.round(filled / (filled + empty) * 100);
  const confidence = Math.max(0.55, Math.min(0.99, coverage * (1 - midRatio) * 0.98));
  return {
    status: "observed", percent,
    min: Math.max(0, percent - 2), max: Math.min(100, percent + 2),
    confidence: Math.round(confidence * 100) / 100,
    coverage: Math.round(coverage * 100) / 100
  };
}
export function createStabilityTracker(required = 3, maxDifference = 3) {
  let recent = [];
  return {
    update(result) {
      if (!result || result.status !== "observed") { recent = []; return { stable: false, similarFrames: 0 }; }
      if (recent.length && Math.abs(recent.at(-1) - result.percent) > maxDifference) recent = [];
      recent.push(result.percent);
      recent = recent.slice(-required);
      return { stable: recent.length >= required, similarFrames: recent.length };
    },
    reset() { recent = []; }
  };
}
