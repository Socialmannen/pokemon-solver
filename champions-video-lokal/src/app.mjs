import { inspectHpPixels, createStabilityTracker } from "./hp-analysis.mjs";

const $ = (id) => document.getElementById(id);
const video = $("sourceVideo");
const overlay = $("sourceOverlay");
const rect = $("rectified");
const rectCtx = rect.getContext("2d", { willReadFrequently: true });
const sourceCanvas = document.createElement("canvas");
const sourceCtx = sourceCanvas.getContext("2d", { willReadFrequently: true });
const sampleCanvas = document.createElement("canvas");
const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
const tracker = createStabilityTracker();
const records = [];
let sourceType = null, sourceLabel = "", stream = null, fileUrl = null;
let fixtureUrl = null, corners = [], warp = null, roi = null, choosingRoi = false;
let roiStart = null, latest = null, generation = 0, callbackId = null, rafId = null;
let lastPresentedFrames = null, lastMediaTime = null, lastTime = null;
let currentMediaTime = null, frameCoverage = "clear", missedCallbacks = 0;

const nowIso = () => new Date().toISOString();
const makeId = () => crypto.randomUUID();

function changeGeneration() {
  generation += 1;
  tracker.reset();
  latest = null;
  lastPresentedFrames = null;
  lastMediaTime = null;
  lastTime = null;
  currentMediaTime = null;
  frameCoverage = "clear";
  missedCallbacks = 0;
}

function sourceContentRect() {
  const box = $("videoStage").getBoundingClientRect();
  const width = video.videoWidth || 16, height = video.videoHeight || 9;
  const scale = Math.min(box.width / width, box.height / height);
  const drawWidth = width * scale, drawHeight = height * scale;
  return { left: (box.width - drawWidth) / 2, top: (box.height - drawHeight) / 2, width: drawWidth, height: drawHeight };
}

function drawCorners() {
  const box = $("videoStage").getBoundingClientRect(), dpr = devicePixelRatio || 1;
  overlay.width = Math.max(1, Math.round(box.width * dpr));
  overlay.height = Math.max(1, Math.round(box.height * dpr));
  const ctx = overlay.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, box.width, box.height);
  overlay.style.pointerEvents = corners.length < 4 ? "auto" : "none";
  if (!corners.length) return;
  const content = sourceContentRect();
  const points = corners.map((p) => ({ x: content.left + p.x * content.width, y: content.top + p.y * content.height }));
  ctx.lineWidth = 2; ctx.strokeStyle = ctx.fillStyle = "#c8f169";
  ctx.beginPath();
  points.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
  if (points.length === 4) ctx.closePath();
  ctx.stroke();
  points.forEach((point, index) => { ctx.beginPath(); ctx.arc(point.x, point.y, 5, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = "#111713"; ctx.font = "10px monospace"; ctx.fillText(String(index + 1), point.x + 8, point.y - 7); ctx.fillStyle = "#c8f169"; });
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

function buildWarp(points) {
  const width = rect.width - 1, height = rect.height - 1;
  const targets = [[0, 0], [width, 0], [width, height], [0, height]];
  const matrix = [], values = [];
  points.forEach((point, index) => {
    const [u, v] = targets[index];
    matrix.push([u, v, 1, 0, 0, 0, -u * point.x, -v * point.x], [0, 0, 0, u, v, 1, -u * point.y, -v * point.y]);
    values.push(point.x, point.y);
  });
  return solveLinear(matrix, values);
}

function updateCalibration() {
  warp = corners.length === 4 ? buildWarp(corners) : null;
  tracker.reset();
  $("cornerStatus").textContent = corners.length === 4 ? "Fyra hörn satta." : "Klicka hörn medurs från uppe till vänster. " + corners.length + "/4.";
  document.querySelectorAll(".steps i").forEach((item, index) => item.classList.toggle("done", index < corners.length));
  $("rectifiedEmpty").classList.toggle("hidden", Boolean(warp));
  $("selectRegion").disabled = !warp;
  drawCorners();
}

overlay.addEventListener("pointerdown", (event) => {
  if (!video.videoWidth || corners.length >= 4) return;
  const bounds = overlay.getBoundingClientRect(), content = sourceContentRect();
  const x = event.clientX - bounds.left, y = event.clientY - bounds.top;
  if (x < content.left || y < content.top || x > content.left + content.width || y > content.top + content.height) return;
  corners.push({ x: (x - content.left) / content.width, y: (y - content.top) / content.height });
  updateCalibration();
});

$("clearCorners").onclick = () => { corners = []; roi = null; $("roiBox").classList.add("hidden"); updateCalibration(); };
window.addEventListener("resize", () => { drawCorners(); drawRoi(); });
video.addEventListener("loadedmetadata", () => { drawCorners(); $("emptyVideo").classList.add("hidden"); });
function stopFrameLoop() {
  if (callbackId !== null && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(callbackId);
  if (rafId !== null) cancelAnimationFrame(rafId);
  callbackId = rafId = null;
}
function scheduleFrame(jobGeneration) {
  if (jobGeneration !== generation || video.paused || video.ended) return;
  if (video.requestVideoFrameCallback) {
    callbackId = video.requestVideoFrameCallback((now, metadata) => {
      if (jobGeneration !== generation) return;
      const frameNumber = metadata.presentedFrames;
      const gap = Number.isFinite(frameNumber) && lastPresentedFrames !== null
        ? Math.max(0, frameNumber - lastPresentedFrames - 1) : 0;
      if (Number.isFinite(frameNumber)) lastPresentedFrames = frameNumber;
      currentMediaTime = metadata.mediaTime ?? video.currentTime;
      if (gap > 0) {
        missedCallbacks += gap;
        frameCoverage = "missed";
        latest = { status: "unknown", reason: "missed_callbacks", mediaTimeSeconds: currentMediaTime, presentedFrames: frameNumber };
        showUnknown("missed_callbacks");
        if (sourceType && roi) recordMissedFrame(currentMediaTime, frameNumber, gap);
      } else {
        frameCoverage = "clear";
        missedCallbacks = 0;
        processFrame(now, jobGeneration, currentMediaTime);
      }
      lastMediaTime = currentMediaTime;
      scheduleFrame(jobGeneration);
    });
  } else {
    rafId = requestAnimationFrame((now) => {
      if (jobGeneration !== generation) return;
      currentMediaTime = video.currentTime;
      processFrame(now, jobGeneration, currentMediaTime);
      scheduleFrame(jobGeneration);
    });
  }
}
function startFrameLoop() {
  stopFrameLoop();
  scheduleFrame(generation);
}
video.addEventListener("play", startFrameLoop);
video.addEventListener("pause", stopFrameLoop);
video.addEventListener("ended", stopFrameLoop);
video.addEventListener("seeking", () => {
  if (lastMediaTime !== null && video.currentTime < lastMediaTime - 0.01) { stopFrameLoop(); changeGeneration(); }
});
video.addEventListener("seeked", () => { if (!video.paused && callbackId === null && rafId === null) startFrameLoop(); });
video.addEventListener("seeking", () => {
  if (lastMediaTime !== null && video.currentTime < lastMediaTime - 0.01) {
    changeGeneration();
    if (!video.paused) startFrameLoop();
  }
});
video.addEventListener("seeked", () => {
  if (!video.paused && callbackId === null && rafId === null) startFrameLoop();
});

let lastProcessAt = 0;
function processFrame(now, jobGeneration, mediaTime) {
  if (jobGeneration !== generation || !warp || !video.videoWidth || video.readyState < 2 || now - lastProcessAt < 180) return;
  lastProcessAt = now;
  const sw = Math.min(960, video.videoWidth);
  const sh = Math.max(1, Math.round(video.videoHeight * sw / video.videoWidth));
  sourceCanvas.width = sw; sourceCanvas.height = sh;
  sourceCtx.drawImage(video, 0, 0, sw, sh);
  const source = sourceCtx.getImageData(0, 0, sw, sh).data;
  const output = rectCtx.createImageData(rect.width, rect.height);
  for (let y = 0; y < rect.height; y += 1) {
    for (let x = 0; x < rect.width; x += 1) {
      const den = warp[6] * x + warp[7] * y + 1;
      const sx = Math.round(((warp[0] * x + warp[1] * y + warp[2]) / den) * (sw - 1));
      const sy = Math.round(((warp[3] * x + warp[4] * y + warp[5]) / den) * (sh - 1));
      const out = (y * rect.width + x) * 4;
      if (sx >= 0 && sx < sw && sy >= 0 && sy < sh) {
        const input = (sy * sw + sx) * 4;
        output.data[out] = source[input]; output.data[out + 1] = source[input + 1];
        output.data[out + 2] = source[input + 2]; output.data[out + 3] = 255;
      } else {
        output.data[out] = 12; output.data[out + 1] = 17; output.data[out + 2] = 13; output.data[out + 3] = 255;
      }
    }
  }
  if (jobGeneration !== generation) return;
  rectCtx.putImageData(output, 0, 0);
  $("rectifiedEmpty").classList.add("hidden");
  lastTime = mediaTime;
  currentMediaTime = mediaTime;
  if (roi) analyzeRegion(jobGeneration, mediaTime);
}
function showUnknown(reason) {
  $("hpValue").textContent = "Okänt";
  $("hpMeter").style.width = "0%";
  $("hpDetail").textContent = "Osäker eller saknad bildruta. Äldre observationer finns kvar.";
  $("analysisSignal").className = "signal";
  $("analysisSignal").textContent = "Avläsning okänd";
  $("addObservation").disabled = false;
}
function analyzeRegion(jobGeneration, mediaTime) {
  if (jobGeneration !== generation) return;
  if (frameCoverage === "missed") return showUnknown("missed_callbacks");
  sampleCanvas.width = Math.min(180, roi.width);
  sampleCanvas.height = Math.min(44, roi.height);
  sampleCtx.drawImage(rect, roi.x, roi.y, roi.width, roi.height, 0, 0, sampleCanvas.width, sampleCanvas.height);
  const data = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
  const result = inspectHpPixels(data, sampleCanvas.width, sampleCanvas.height);
  if (jobGeneration !== generation) return;
  if (result.status !== "observed") {
    tracker.update(result);
    latest = { ...result, stable: false, mediaTimeSeconds: mediaTime };
    showUnknown(result.reason);
    return;
  }
  const stability = tracker.update(result);
  latest = { ...result, ...stability, mediaTimeSeconds: mediaTime, presentedFrames: lastPresentedFrames };
  $("hpValue").textContent = result.min + "–" + result.max + "%";
  $("hpMeter").style.width = result.percent + "%";
  $("hpDetail").textContent = "Pixelandel " + result.percent + "% · tillförlitlighet " + Math.round(result.confidence * 100) + "%";
  $("analysisSignal").className = "signal " + (stability.stable ? "ok" : "warn");
  $("analysisSignal").textContent = stability.stable ? "Stabil bild" : "Bekräftar " + stability.similarFrames + "/3";
  $("addObservation").disabled = false;
}
function drawRoi() {
  if (!roi) return;
  const canvas = rect.getBoundingClientRect(), parent = rect.parentElement.getBoundingClientRect(), box = $("roiBox");
  box.style.left = (roi.x / rect.width * canvas.width + canvas.left - parent.left) + "px";
  box.style.top = (roi.y / rect.height * canvas.height + canvas.top - parent.top) + "px";
  box.style.width = roi.width / rect.width * canvas.width + "px";
  box.style.height = roi.height / rect.height * canvas.height + "px";
  box.classList.remove("hidden");
}
$("selectRegion").onclick = () => {
  choosingRoi = !choosingRoi;
  $("selectRegion").textContent = choosingRoi ? "Dra HP-området…" : "Markera HP-område";
  rect.style.cursor = choosingRoi ? "crosshair" : "default";
};
rect.addEventListener("pointerdown", (event) => {
  if (!choosingRoi) return;
  const bounds = rect.getBoundingClientRect();
  roiStart = { x: (event.clientX - bounds.left) / bounds.width * rect.width, y: (event.clientY - bounds.top) / bounds.height * rect.height };
  rect.setPointerCapture(event.pointerId);
});
rect.addEventListener("pointerup", (event) => {
  if (!roiStart) return;
  const bounds = rect.getBoundingClientRect();
  const endX = (event.clientX - bounds.left) / bounds.width * rect.width;
  const endY = (event.clientY - bounds.top) / bounds.height * rect.height;
  const x = Math.max(0, Math.min(roiStart.x, endX)), y = Math.max(0, Math.min(roiStart.y, endY));
  const width = Math.min(rect.width - x, Math.abs(endX - roiStart.x));
  const height = Math.min(rect.height - y, Math.abs(endY - roiStart.y));
  roi = width > 8 && height > 5 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
  roiStart = null; choosingRoi = false;
  $("selectRegion").textContent = "Markera HP-område";
  rect.style.cursor = "default";
  tracker.reset(); drawRoi();
  if (roi) analyzeRegion(generation, currentMediaTime ?? video.currentTime);
});
function setSourceTab(isFile) {
  $("fileControls").classList.toggle("hidden", !isFile);
  $("cameraControls").classList.toggle("hidden", isFile);
  $("fileTab").classList.toggle("active", isFile);
  $("cameraTab").classList.toggle("active", !isFile);
}
$("fileTab").onclick = () => setSourceTab(true);
$("togglePlayback").onclick = () => { if (video.paused) video.play(); else video.pause(); };
video.addEventListener("play", () => { $("togglePlayback").textContent = "Pausa"; });
video.addEventListener("pause", () => { $("togglePlayback").textContent = "Spela"; });
$("cameraTab").onclick = async () => { setSourceTab(false); await refreshCameras(); };

function stopSource() {
  stopFrameLoop();
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.pause();
  video.srcObject = null;
  if (fileUrl) URL.revokeObjectURL(fileUrl);
  fileUrl = null;
  sourceType = null;
}
$("fileInput").addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  changeGeneration(); stopSource();
  sourceType = "file"; sourceLabel = file.name;
  $("fixtureBadge").classList.add("hidden");
  fileUrl = URL.createObjectURL(file);
  video.src = fileUrl; video.load();
  $("emptyVideo").classList.add("hidden");
  video.play().catch(() => {});
});
async function refreshCameras() {
  const select = $("cameraSelect"), previous = select.value;
  select.innerHTML = "";
  select.add(new Option("Standardenhet", ""));
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    devices.filter((device) => device.kind === "videoinput").forEach((device, i) => {
      select.add(new Option(device.label || "Kamera " + (i + 1), device.deviceId));
    });
  } catch { /* Local camera permission is requested only after the start button. */ }
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}
$("refreshCameras").onclick = refreshCameras;
navigator.mediaDevices?.addEventListener?.("devicechange", refreshCameras);
$("startCamera").onclick = async () => {
  changeGeneration(); stopSource();
  try {
    const id = $("cameraSelect").value;
    const constraints = { audio: false, video: id ? { deviceId: { exact: id }, width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 1280 }, height: { ideal: 720 } } };
    stream = await navigator.mediaDevices.getUserMedia(constraints);
    video.srcObject = stream; sourceType = "camera";
    sourceLabel = stream.getVideoTracks()[0]?.label || "Windows-kamera";
    $("stopCamera").disabled = false;
    await video.play(); await refreshCameras();
  } catch (error) {
    sourceType = null;
    $("cornerStatus").textContent = "Kameran kunde inte starta: " + error.name + ". Kontrollera webbläsarens kameratillstånd.";
  }
};
$("stopCamera").onclick = () => {
  changeGeneration(); stopSource();
  video.removeAttribute("src"); video.load();
  $("stopCamera").disabled = true; $("emptyVideo").classList.remove("hidden");
};
function recordMissedFrame(mediaTime, presentedFrames, count) {
  const region = roi ? "hp_player_1" : "frame";
  appendRecord({
    contractVersion: "champions-observation/1", kind: "screen_observation", id: makeId(),
    generation, observedAt: nowIso(), source: { type: sourceType || "file", label: sourceLabel },
    mediaTimeSeconds: mediaTime, presentedFrames, turn: { status: "unknown" }, confidence: 0,
    coverage: { frame: "missed", missedCallbacks: count, regions: { [region]: "unknown" } },
    observation: { region, status: "unknown", reason: "missed_callbacks" }
  });
}
function appendRecord(record) {
  records.push(record);
  $("logCount").textContent = records.length + (records.length === 1 ? " post" : " poster");
  const list = $("logList"), empty = list.querySelector("p");
  if (empty) empty.remove();
  const row = document.createElement("div"), time = document.createElement("time");
  row.className = "logrow";
  time.textContent = new Date(record.observedAt).toLocaleTimeString("sv-SE");
  const title = document.createElement("strong"), detail = document.createElement("span");
  if (record.kind === "match_event") {
    title.textContent = record.event.name; detail.textContent = record.event.detail;
  } else if (record.observation.status === "observed") {
    title.textContent = "HP " + record.observation.hpPercent.min + "–" + record.observation.hpPercent.max + "%";
    detail.textContent = "Stabil · " + record.source.label;
  } else {
    title.textContent = "Avläsning okänd"; detail.textContent = record.observation.reason + " · historik bevarad";
  }
  row.append(time, title, detail); list.prepend(row);
}
$("addObservation").onclick = () => {
  if (!latest || !sourceType) return;
  const isReadable = latest.status === "observed" && latest.stable;
  const turn = $("turnInput").value ? { status: "known", value: Number($("turnInput").value) } : { status: "unknown" };
  const reason = latest.reason || "unstable_frame";
  const coverageFrame = reason === "missed_callbacks" ? "missed" : isReadable ? "clear" : "partial";
  const base = {
    contractVersion: "champions-observation/1", kind: "screen_observation", id: makeId(),
    generation, observedAt: nowIso(), source: { type: sourceType, label: sourceLabel },
    mediaTimeSeconds: latest.mediaTimeSeconds ?? currentMediaTime ?? video.currentTime,
    turn, confidence: isReadable ? latest.confidence : 0,
    coverage: { frame: coverageFrame, regions: { hp_player_1: isReadable ? "observed" : "unknown" } }
  };
  if (Number.isFinite(latest.presentedFrames)) base.presentedFrames = latest.presentedFrames;
  if (coverageFrame === "missed" && missedCallbacks > 0) base.coverage.missedCallbacks = missedCallbacks;
  base.observation = isReadable
    ? { region: "hp_player_1", status: "observed", hpPercent: { min: latest.min, max: latest.max }, stable: true }
    : { region: "hp_player_1", status: "unknown", reason };
  appendRecord(base);
};

$("addEvent").onclick = () => {
  const detail = $("eventDetail").value.trim();
  if (!detail) { $("eventDetail").focus(); return; }
  const turn = $("turnInput").value ? { status: "known", value: Number($("turnInput").value) } : { status: "unknown" };
  appendRecord({
    contractVersion: "champions-observation/1", kind: "match_event", id: makeId(), generation,
    observedAt: nowIso(), source: { type: sourceType || "manual", label: sourceLabel || "Manuell observation" },
    mediaTimeSeconds: currentMediaTime ?? (Number.isFinite(video.currentTime) ? video.currentTime : null),
    turn, confidence: 0.7,
    coverage: { frame: frameCoverage, regions: { event: "observed" } },
    event: { name: $("eventKind").value, detail }
  });
  $("eventDetail").value = "";
};

$("downloadLog").onclick = () => {
  const lines = records.map((record) => JSON.stringify(record)).join("\n");
  const blob = new Blob([lines + (lines ? "\n" : "")], { type: "application/x-ndjson" });
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url; link.download = "champions-observation-v1.jsonl"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

function syntheticBar(fill, mode) {
  const width = 100, height = 16, pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    let color = x < width * fill ? [55, 205, 103] : [45, 54, 48];
    if (mode === "occluded" && x > 34 && x < 66) color = [20, 21, 20];
    if (mode === "glare" && x > 35 && x < 65) color = [245, 249, 246];
    if (mode === "blur" && x > 37 && x < 64) color = [137, 151, 140];
    const i = (y * width + x) * 4;
    pixels[i] = color[0]; pixels[i + 1] = color[1]; pixels[i + 2] = color[2]; pixels[i + 3] = 255;
  }
  return inspectHpPixels(pixels, width, height);
}
$("runChecks").onclick = () => {
  const clear = syntheticBar(0.62, "clear"), glare = syntheticBar(0.62, "glare");
  const blur = syntheticBar(0.62, "blur"), blocked = syntheticBar(0.62, "occluded");
  const trackerTest = createStabilityTracker();
  trackerTest.update(clear); trackerTest.update(clear);
  const checks = [
    ["HP-pixelandel 62 %", clear.status === "observed" && clear.percent >= 59 && clear.percent <= 65],
    ["Stabil efter tre liknande rutor", trackerTest.update(clear).stable],
    ["Reflektion blir okänd", glare.status === "unknown"],
    ["Oskärpa blir okänd", blur.status === "unknown"],
    ["Skymd stapel blir okänd", blocked.status === "unknown"]
  ];
  $("checkResults").innerHTML = checks.map(([label, pass]) => "<div>" + (pass ? "✓ " : "× ") + label + "</div>").join("");
};
function drawSyntheticFixture(ctx, elapsed) {
  const page = document.createElement("canvas");
  page.width = 1000; page.height = 550;
  const screen = page.getContext("2d");
  screen.fillStyle = "#101820"; screen.fillRect(0, 0, page.width, page.height);
  screen.fillStyle = "#172b28"; screen.fillRect(0, 0, page.width, 55);
  screen.fillStyle = "#dae8d5"; screen.font = "bold 20px sans-serif";
  screen.fillText("SYNTETISKT TESTKLIPP · EJ CHAMPIONS", 25, 36);
  screen.fillStyle = "#45634d"; screen.fillRect(35, 100, 430, 200); screen.fillRect(535, 100, 430, 200);
  screen.fillStyle = "#182119"; screen.fillRect(75, 135, 350, 112); screen.fillRect(575, 135, 350, 112);
  screen.fillStyle = "#e7eedf"; screen.font = "bold 18px sans-serif";
  screen.fillText("TESTVY", 76, 286); screen.fillText("PELIPPER · TESTDATA", 575, 286);
  screen.font = "16px sans-serif"; screen.fillText("HP teststapel", 575, 350);
  screen.fillStyle = "#25322a"; screen.fillRect(575, 369, 335, 30);
  const fraction = elapsed < 3 ? 0.64 : 0.39;
  screen.fillStyle = "#37cd67"; screen.fillRect(578, 372, Math.round(329 * fraction), 24);
  screen.fillStyle = "#eaf1e7"; screen.font = "16px monospace";
  screen.fillText(Math.round(fraction * 100) + "%", 922, 392);
  screen.fillStyle = "#b8c9bc"; screen.font = "14px sans-serif";
  const label = elapsed < 3 ? "Tydlig bild" : elapsed < 5 ? "Fixturevariation: reflektion" : elapsed < 7 ? "Fixturevariation: oskärpa" : "Fixturevariation: skymd HP";
  screen.fillText(label, 42, 500);

  ctx.fillStyle = "#252a26"; ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.fillStyle = "#3e4540"; ctx.fillRect(0, ctx.canvas.height * 0.75, ctx.canvas.width, ctx.canvas.height * 0.25);
  const topLeft = { x: 120, y: 80 }, topRight = { x: 1125, y: 128 }, bottomLeft = { x: 36, y: 625 };
  const a = (topRight.x - topLeft.x) / page.width, b = (topRight.y - topLeft.y) / page.width;
  const c = (bottomLeft.x - topLeft.x) / page.height, d = (bottomLeft.y - topLeft.y) / page.height;
  ctx.save();
  ctx.transform(a, b, c, d, topLeft.x, topLeft.y);
  ctx.filter = elapsed >= 5 && elapsed < 7 ? "blur(5px)" : "none";
  ctx.drawImage(page, 0, 0);
  ctx.restore();
  if (elapsed >= 3 && elapsed < 5) {
    ctx.fillStyle = "#ffffff99"; ctx.beginPath(); ctx.moveTo(655,145); ctx.lineTo(785,125);
    ctx.lineTo(1040,480); ctx.lineTo(950,510); ctx.closePath(); ctx.fill();
  }
  if (elapsed >= 7) {
    ctx.fillStyle = "#b5b2a7"; ctx.beginPath(); ctx.ellipse(850,505,155,56,-0.1,0,Math.PI*2); ctx.fill();
  }
}

let fixtureTimer = null;
$("makeFixture").onclick = () => {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    $("cornerStatus").textContent = "Chrome saknar stöd för att skapa WebM-fixture."; return;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1280; canvas.height = 720;
  const ctx = canvas.getContext("2d"), capture = canvas.captureStream(15);
  const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8" : "video/webm";
  const recorder = new MediaRecorder(capture, { mimeType: mime }), chunks = [], startedAt = performance.now();
  recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
  recorder.onstop = () => {
    clearInterval(fixtureTimer); capture.getTracks().forEach((track) => track.stop());
    if (fixtureUrl) URL.revokeObjectURL(fixtureUrl);
    fixtureUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
    changeGeneration(); stopSource();
    sourceType = "file"; sourceLabel = "syntetisk fixture · ej Champions";
    $("fixtureBadge").classList.remove("hidden");
    video.src = fixtureUrl; video.load(); video.play().catch(() => {});
  };
  recorder.start();
  fixtureTimer = setInterval(() => {
    const elapsed = (performance.now() - startedAt) / 1000;
    drawSyntheticFixture(ctx, elapsed);
    if (elapsed >= 9 && recorder.state === "recording") recorder.stop();
  }, 1000 / 15);
  $("cornerStatus").textContent = "Skapar testklipp med vinkel, reflektion, oskärpa och skymning…";
};
window.addEventListener("beforeunload", () => { stopSource(); if (fixtureUrl) URL.revokeObjectURL(fixtureUrl); });
updateCalibration();
refreshCameras();
