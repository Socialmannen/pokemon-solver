import { inspectChampionsHp, createHpConfirmation, hpSlots } from "./champions-hp.mjs";
import { calibrationProblem, createImageQuality, screenEdges, buildWarp, displacedScreenEdges } from "./calibration.mjs";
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
const records = [], diagnostics = [];
const confirmations = hpSlots.map(() => createHpConfirmation());
const imageQuality = createImageQuality();
const isChampions = () => $("hpMode").value === "champions";
let latestSlots = [], edgeReference = null, lastAnalyzedTime = null;
const qualityText = {
  corners: "Visa hela skärmen. Backa eller rikta om och markera alla fyra hörn.",
  small: "Spelytan är liten. För mobilen närmare med alla hörn kvar i bild.",
  angle: "Vinkeln är för sned. Flytta mobilen mer rakt framför skärmen.",
  moved: "Skärmkanten har flyttats. Ställ mobilen stadigt och kalibrera om.",
  edge_lost: "Skärmkanten kan inte bekräftas. Rikta om mobilen och markera hörnen på nytt.",
  glare: "Stort ljust område i HP-panelen. Justera ljuset eller mobilens vinkel.",
  blur: "Skärmkanten har blivit oskarp. Kontrollera fokus och håll mobilen stilla."
};
function resetReadings() {
  tracker.reset();
  confirmations.forEach(item => item.reset());
  latest = null;
  latestSlots = [];
  lastAnalyzedTime = null;
  $("addObservation").disabled = true;
  $("hpValue").textContent = "Okänt";
  $("hpMeter").style.width = "0%";
  $("analysisSignal").textContent = "Ingen avläsning";
  $("slotReadings").replaceChildren();
}
let sourceType = null, sourceLabel = "", stream = null, fileUrl = null;
let fixtureUrl = null, corners = [], warp = null, roi = null, choosingRoi = false;
let roiStart = null, latest = null, generation = 0, callbackId = null, rafId = null;
let lastPresentedFrames = null, lastMediaTime = null, lastTime = null;
let currentMediaTime = null, frameCoverage = "clear", missedCallbacks = 0;

const nowIso = () => new Date().toISOString();
const makeId = () => crypto.randomUUID();

function changeGeneration() {
  generation += 1;
  resetReadings(); imageQuality.reset(); lastProcessAt = 0;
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
function updateCalibration() {
  const problem = calibrationProblem(corners);
  warp = problem ? null : buildWarp(corners, rect.width - 1, rect.height - 1);
  resetReadings(); imageQuality.reset(); edgeReference = null;
  $("cameraQuality").textContent = problem
    ? qualityText[problem]
    : "Hörnen är bekräftade. Väntar på en läsbar HP-panel.";
  tracker.reset();
  $("cornerStatus").textContent = corners.length === 4 ? "Fyra hörn satta." : "Klicka hörn medurs från uppe till vänster. " + corners.length + "/4.";
  document.querySelectorAll(".steps i").forEach((item, index) => item.classList.toggle("done", index < corners.length));
  $("rectifiedEmpty").classList.toggle("hidden", Boolean(warp));
  if (!warp) rectCtx.clearRect(0, 0, rect.width, rect.height);
  $("selectRegion").disabled = !warp || isChampions();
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
video.addEventListener("error", () => { if (!sourceType || !video.error) return; resetReadings(); $("cameraQuality").textContent = "Videon kunde inte spelas upp. Prova en MP4-fil med H.264 eller ett WebM-klipp."; });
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
      if (gap > 0) { resetReadings();
        missedCallbacks += gap;
        frameCoverage = "missed";
        latest = { status: "unknown", reason: "missed_callbacks", mediaTimeSeconds: currentMediaTime, presentedFrames: frameNumber };
        showUnknown("missed_callbacks");
        if (sourceType && warp) recordMissedFrame(currentMediaTime, frameNumber, gap);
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
video.addEventListener("seeking", () => { stopFrameLoop(); changeGeneration(); });
video.addEventListener("seeked", () => {
  if (video.paused) processFrame(performance.now(), generation, video.currentTime);
  else startFrameLoop();
});
$("filmedScreen").onchange = () => { edgeReference = null; imageQuality.reset(); resetReadings(); };
$("hpMode").onchange = () => {
  resetReadings();
  $("selectRegion").disabled = !warp || isChampions();
  $("roiBox").classList.toggle("hidden", isChampions() || !roi);
};

let lastProcessAt = 0;
function processFrame(now, jobGeneration, mediaTime) {
  if (jobGeneration !== generation || !sourceType || !warp || !video.videoWidth || video.readyState < 2 || now - lastProcessAt < 180) return;
  lastProcessAt = now;
  const sw = Math.min(1280, video.videoWidth);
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
  if (mediaTime === lastAnalyzedTime) return;
  lastAnalyzedTime = mediaTime;
  const quality = qualityForFrame(source, sw, sh, output.data);
  if (quality.blocked) {
    confirmations.forEach(item => item.reset());
    tracker.reset();
    latest = null;
    latestSlots = [];
    $("addObservation").disabled = true;
    $("hpValue").textContent = "Okänt";
    $("hpMeter").style.width = "0%";
    $("analysisSignal").textContent = "Väntar på användbar bild";
    $("slotReadings").replaceChildren();
    return;
  }
  if (isChampions()) analyzeChampions(output.data, mediaTime);
  else if (roi) analyzeRegion(jobGeneration, mediaTime);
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
  if (roi && !isChampions()) analyzeRegion(generation, currentMediaTime ?? video.currentTime);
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

function stopSource({ clear = true } = {}) {
  if (clear) {
    corners = []; roi = null; edgeReference = null;
    $("roiBox").classList.add("hidden");
    updateCalibration();
    records.length = 0; diagnostics.length = 0;
    $("logCount").textContent = "0 poster";
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Inga observationer ännu.";
    $("logList").replaceChildren(empty);
  }
  $("stopCamera").disabled = true;
  $("fixtureBadge").classList.add("hidden");
  stopFrameLoop();
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.pause();
  video.srcObject = null;
  video.removeAttribute("src");
  video.load();
  $("emptyVideo").classList.remove("hidden");
  if (fileUrl) URL.revokeObjectURL(fileUrl);
  fileUrl = null;
  sourceType = null;
}
$("fileInput").addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  event.target.value = "";
  changeGeneration(); stopSource();
  sourceType = "file"; sourceLabel = file.name; $("filmedScreen").checked = false;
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
async function openCapture(type, request) {
  changeGeneration();
  stopSource();
  const requestedGeneration = generation;
  try {
    const acquired = await request();
    if (generation !== requestedGeneration) {
      acquired.getTracks().forEach(track => track.stop());
      return;
    }
    stream = acquired;
    sourceType = type;
    $("filmedScreen").checked = type === "camera";
    sourceLabel = type === "display" ? "Valt fönster eller bildskärm" : acquired.getVideoTracks()[0]?.label || "Windows-kamera";
    const track = acquired.getVideoTracks()[0];
    track.addEventListener("ended", () => { if (stream === acquired) stopCapture(); });
    video.srcObject = acquired;
    $("stopCamera").disabled = false;
    await video.play();
    if (type === "camera") await refreshCameras();
  } catch (error) {
    if (generation !== requestedGeneration) return;
    stopSource();
    $("cameraQuality").textContent = error.name === "NotAllowedError"
      ? "Bildkällan valdes inte eller kunde inte godkännas."
      : "Bildkällan kunde inte starta. Kontrollera att den är tillgänglig i webbläsaren.";
  }
}
$("startCamera").onclick = () => {
  const id = $("cameraSelect").value;
  const video = id ? { deviceId: { exact: id }, width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 1280 }, height: { ideal: 720 } };
  openCapture("camera", () => navigator.mediaDevices.getUserMedia({ audio: false, video }));
};
$("startDisplay").onclick = () => openCapture("display", () =>
  navigator.mediaDevices.getDisplayMedia({ audio: false, video: true }));
function stopCapture() { changeGeneration(); stopSource(); }
$("stopCamera").onclick = stopCapture;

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
  if (!sourceType) return;
  const entries = isChampions() ? latestSlots : latest ? [{ region: "hp_player_1", ...latest }] : [];
  entries.forEach(saveReading);
};
function saveReading(latest) {
  const isReadable = latest.status === "observed" && latest.stable;
  const turn = $("turnInput").value ? { status: "known", value: Number($("turnInput").value) } : { status: "unknown" };
  const reason = latest.reason || "unstable_frame";
  const coverageFrame = reason === "missed_callbacks" ? "missed" : isReadable ? "clear" : "partial";
  const base = {
    contractVersion: "champions-observation/1", kind: "screen_observation", id: makeId(),
    generation, observedAt: nowIso(), source: { type: sourceType, label: sourceLabel },
    mediaTimeSeconds: latest.mediaTimeSeconds ?? currentMediaTime ?? video.currentTime,
    turn, confidence: isReadable ? latest.confidence : 0,
    coverage: { frame: coverageFrame, regions: { [latest.region]: isReadable ? "observed" : "unknown" } }
  };
  if (Number.isFinite(latest.presentedFrames)) base.presentedFrames = latest.presentedFrames;
  if (coverageFrame === "missed" && missedCallbacks > 0) base.coverage.missedCallbacks = missedCallbacks;
  base.observation = isReadable
    ? { region: latest.region, status: "observed", hpPercent: { min: latest.min, max: latest.max }, stable: true }
    : { region: latest.region, status: "unknown", reason };
  appendRecord(base);
}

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
  const fixtureGeneration = generation;
  $("makeFixture").disabled = true;
  recorder.onstop = () => {
    clearInterval(fixtureTimer); capture.getTracks().forEach((track) => track.stop());
    $("makeFixture").disabled = false; if (generation !== fixtureGeneration) return;
    if (fixtureUrl) URL.revokeObjectURL(fixtureUrl);
    fixtureUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
    changeGeneration(); stopSource();
    $("filmedScreen").checked = false; $("hpMode").value = "manual"; sourceType = "file"; sourceLabel = "syntetisk fixture · ej Champions";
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
window.addEventListener("beforeunload", () => { stopSource({clear:false}); if (fixtureUrl) URL.revokeObjectURL(fixtureUrl); });
updateCalibration();
refreshCameras();

function qualityForFrame(source, width, height, image) {
  let reason = null;
  if ($("filmedScreen").checked) {
    const edges = screenEdges(source, width, height, corners);
    if (!edgeReference && edges.every(edge => edge.matches >= 5 && Math.abs(edge.offset) <= 5)) edgeReference = edges;
    if (!edgeReference) reason = "edge_lost";
    if (edgeReference) {
      const lost = edges.filter(edge => edge.matches < 4).length;
      const moved = displacedScreenEdges(edges, edgeReference);
      const softened = edges.filter((edge, i) => edge.matches >= 4 && edge.strength < edgeReference[i].strength * .50).length;
      if (moved >= 2) reason = "moved";
      else if (lost >= 2) reason = "edge_lost";
      else if (softened >= 3) reason = "blur";
    }
    // A broad clipped area crossing the panel rows differs from white HP glyphs.
    const glare = [30, 430].some(y => {
      let clipped = 0, sampled = 0;
      for (let dy = 0; dy < 36; dy += 3) {
        for (let x = y < 100 ? 485 : 30; x < (y < 100 ? 840 : 365); x += 3) {
          const index = ((y + dy) * rect.width + x) * 4;
          clipped += Number(Math.min(image[index], image[index+1], image[index+2]) >= 248);
          sampled++;
        }
      }
      return clipped / sampled > .48;
    });
    if (glare) reason = "glare";
  }
  const status = imageQuality.update(reason);
  if (status.reason) $("cameraQuality").textContent = qualityText[status.reason];
  else if (!status.blocked) $("cameraQuality").textContent = "Kalibrerad bild. Avläsning pågår.";
  if (status.blocked) diagnostics.push({ generation, mediaTimeSeconds: currentMediaTime, reason: reason ?? status.reason });
  return status;
}

function analyzeChampions(pixels, mediaTimeSeconds) {
  const readPixel = (x,y) => {
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return [0,0,0];
    const index = (y * rect.width + x) * 4;
    return pixels.subarray(index, index + 3);
  };
  latestSlots = hpSlots.map((region, index) => {
    const filmed = $("filmedScreen").checked;
    const result = confirmations[index].update(inspectChampionsHp(readPixel, index, filmed), mediaTimeSeconds, filmed);
    const reading = { ...result, region, mediaTimeSeconds, presentedFrames: lastPresentedFrames };
    diagnostics.push({ generation, ...reading });
    return reading;
  });
  const labels = ["Egen vänster", "Egen höger", "Motståndare vänster", "Motståndare höger"];
  $("slotReadings").replaceChildren(...latestSlots.map((reading, index) => {
    const item = document.createElement("li");
    const value = reading.min === reading.max ? reading.min : reading.min + "–" + reading.max;
    item.textContent = labels[index] + " · " + (reading.stable ? value + " %" : "Okänt");
    return item;
  }));
  const count = latestSlots.filter(item => item.stable).length;
  $("hpValue").textContent = count + "/4";
  $("hpMeter").style.width = count * 25 + "%";
  $("hpDetail").textContent = count ? "Bekräftade HP-paneler" : "HP-panelen kan vara tillfälligt dold eller oläsbar.";
  $("analysisSignal").className = "signal " + (count ? "ok" : "");
  $("analysisSignal").textContent = count ? "HP avläst" : "Ingen bekräftad HP-panel";
  $("addObservation").disabled = false;
}

$("downloadDiagnostics").onclick = () => {
  const content = diagnostics.map(row => JSON.stringify(row)).join("\n");
  const url = URL.createObjectURL(new Blob([content + "\n"], { type: "application/x-ndjson" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "champions-hp-diagnostik.jsonl";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
