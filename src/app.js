/**
 * Page wiring: file handling, scan orchestration, the review table, and the
 * result card.
 *
 * Calculation and image work live in ./calc.js and ./ocr.js so they can be
 * tested without a browser.
 */

import {
  averageOf5,
  formatSolve,
  formatTime,
  parseInputs,
  parseSolve,
} from "./calc.js";
import {
  cellVariants,
  fallbackCells,
  locateScorecard,
  makeCanvas,
} from "./ocr.js";
import { getEngine, recogniseCell, setProgressHandler, tesseractAvailable } from "./recognise.js";

const $ = (id) => document.getElementById(id);

const ui = {
  imageInput: $("imageInput"),
  dropZone: $("dropZone"),
  imagePreview: $("imagePreview"),
  imagePreviewContainer: $("imagePreviewContainer"),
  removeImageButton: $("removeImageButton"),
  scanButton: $("scanButton"),
  scanPreview: $("scanPreview"),
  scanCanvas: $("scanCanvas"),
  scanNote: $("scanNote"),
  ocrStatus: $("ocrStatus"),
  ocrStatusTitle: $("ocrStatusTitle"),
  ocrStatusMessage: $("ocrStatusMessage"),
  ocrProgressBar: $("ocrProgressBar"),
  ocrTextContainer: $("ocrTextContainer"),
  ocrText: $("ocrText"),
  ocrResultsContainer: $("ocrResultsContainer"),
  ocrTimesGrid: $("ocrTimesGrid"),
  ocrReviewNote: $("ocrReviewNote"),
  calculateOcrButton: $("calculateOcrButton"),
  calculateManualButton: $("calculateManualButton"),
  manualTimesGrid: $("manualTimesGrid"),
  errorMessage: $("errorMessage"),
  resultCard: $("resultCard"),
  averageResult: $("averageResult"),
  bestResult: $("bestResult"),
  worstResult: $("worstResult"),
  calculationExplanation: $("calculationExplanation"),
  resetButton: $("resetButton"),
};

let selectedFile = null;
let previewUrl = null;
let lastScan = null;
let scanning = false;

/* --------------------------------------------------------------- helpers */

function show(element, visible = true) {
  element?.classList.toggle("hidden", !visible);
}

function setStatus(title, message, progress = null, visible = true) {
  show(ui.ocrStatus, visible);
  if (ui.ocrStatusTitle) ui.ocrStatusTitle.textContent = title;
  if (ui.ocrStatusMessage) ui.ocrStatusMessage.textContent = message;
  if (ui.ocrProgressBar) {
    ui.ocrProgressBar.classList.toggle("hidden", progress === null);
    ui.ocrProgressBar.style.width = `${Math.round((progress ?? 0) * 100)}%`;
  }
}

function showError(message, focusElement = null) {
  if (!ui.errorMessage) return;
  ui.errorMessage.textContent = message;
  show(ui.errorMessage, Boolean(message));
  document.querySelectorAll(".input-invalid").forEach((element) => element.classList.remove("input-invalid"));
  if (focusElement) {
    focusElement.classList.add("input-invalid");
    focusElement.focus();
  }
  if (message && ui.errorMessage) ui.errorMessage.scrollIntoView({ block: "center", behavior: "smooth" });
}

function releasePreview() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
}

/* ------------------------------------------------------------- file input */

function useFile(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    showError("That file is not an image. Use a PNG, JPG or WEBP photo of the scorecard.");
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    showError("That image is larger than 25 MB. Resize it or take the photo at a lower resolution.");
    return;
  }
  showError("");
  selectedFile = file;
  releasePreview();
  previewUrl = URL.createObjectURL(file);
  if (ui.imagePreview) ui.imagePreview.src = previewUrl;
  if (ui.scanButton) ui.scanButton.disabled = false;
  show(ui.imagePreviewContainer);
  show(ui.ocrResultsContainer, false);
  show(ui.scanPreview, false);
  show(ui.ocrTextContainer, false);
  setStatus("", "", null, false);
}

function clearFile() {
  selectedFile = null;
  if (ui.imageInput) ui.imageInput.value = "";
  if (ui.scanButton) ui.scanButton.disabled = true;
  releasePreview();
  if (ui.imagePreview) ui.imagePreview.removeAttribute("src");
  show(ui.imagePreviewContainer, false);
  show(ui.ocrResultsContainer, false);
  show(ui.scanPreview, false);
  show(ui.ocrTextContainer, false);
  setStatus("", "", null, false);
}

ui.imageInput?.addEventListener("change", () => useFile(ui.imageInput.files?.[0]));
ui.removeImageButton?.addEventListener("click", clearFile);

["dragenter", "dragover"].forEach((name) => {
  ui.dropZone?.addEventListener(name, (event) => {
    event.preventDefault();
    ui.dropZone.classList.add("dragging");
  });
});
["dragleave", "drop"].forEach((name) => {
  ui.dropZone?.addEventListener(name, (event) => {
    event.preventDefault();
    ui.dropZone.classList.remove("dragging");
  });
});
ui.dropZone?.addEventListener("drop", (event) => useFile(event.dataTransfer?.files?.[0]));
ui.dropZone?.addEventListener("click", (event) => {
  if (event.target.closest("label, input, button")) return;
  ui.imageInput?.click();
});
ui.dropZone?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    ui.imageInput?.click();
  }
});

/* ------------------------------------------------------------- scanning */

/** Decode a photo at full resolution, honouring EXIF orientation. */
async function loadSource(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      const canvas = makeCanvas(bitmap.width, bitmap.height);
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      bitmap.close?.();
      return canvas;
    } catch (error) {
      console.warn("createImageBitmap failed, falling back to <img>", error);
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = makeCanvas(image.naturalWidth, image.naturalHeight);
    canvas.getContext("2d").drawImage(image, 0, 0);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function drawScanPreview(canvas, table) {
  if (!ui.scanCanvas) return;
  const out = makeCanvas(canvas.width, canvas.height);
  const ctx = out.getContext("2d");
  ctx.drawImage(canvas, 0, 0);

  const line = Math.max(2, Math.round(canvas.width / 320));
  ctx.lineWidth = line;
  ctx.strokeStyle = "rgba(37, 99, 235, 0.95)";
  ctx.fillStyle = "rgba(37, 99, 235, 0.1)";
  const { resultCol, rows } = table;
  if (resultCol && rows?.length === 6) {
    ctx.fillRect(resultCol.x, rows[0], resultCol.w, rows[5] - rows[0]);
    ctx.strokeRect(resultCol.x, rows[0], resultCol.w, rows[5] - rows[0]);
    ctx.strokeStyle = "rgba(16, 185, 129, 0.95)";
    ctx.lineWidth = Math.max(1.5, line / 2);
    for (let i = 0; i < 5; i++) {
      const x = resultCol.x + 2;
      const y = rows[i] + 2;
      const w = resultCol.w - 4;
      const h = rows[i + 1] - rows[i] - 4;
      ctx.strokeRect(x, y, w, h);
      if (w > 34) {
        ctx.fillStyle = "rgba(16, 185, 129, 0.95)";
        ctx.font = `${Math.round(canvas.width / 40)}px ui-sans-serif, system-ui, sans-serif`;
        ctx.fillText(String(i + 1), x + 6, y + Math.round(canvas.width / 30));
        ctx.fillStyle = "rgba(16, 185, 129, 0.12)";
        ctx.fillRect(x, y, w, h);
      }
    }
  }

  ui.scanCanvas.width = out.width;
  ui.scanCanvas.height = out.height;
  ui.scanCanvas.getContext("2d").drawImage(out, 0, 0);
  show(ui.scanPreview);
}

function confidenceClass(confidence) {
  if (confidence >= 0.7) return "conf-high";
  if (confidence >= 0.45) return "conf-mid";
  return "conf-low";
}

function renderReadings(readings) {
  if (!ui.ocrTimesGrid) return;
  ui.ocrTimesGrid.innerHTML = "";
  readings.forEach((reading, index) => {
    const group = document.createElement("div");
    group.className = "time-input-group";

    const label = document.createElement("label");
    label.htmlFor = `ocrTime${index + 1}`;
    label.textContent = `Solve ${index + 1}`;
    if (reading.badge) {
      const badge = document.createElement("span");
      badge.className = `confidence ${confidenceClass(reading.confidence)}`;
      badge.textContent = reading.badge;
      badge.title = reading.detail ?? "";
      label.append(" ", badge);
    }

    const input = document.createElement("input");
    input.type = "text";
    input.id = `ocrTime${index + 1}`;
    input.name = `ocrTime${index + 1}`;
    input.className = "time-input";
    input.autocomplete = "off";
    input.inputMode = "text";
    input.value = reading.value ?? "";
    input.placeholder = "Solve " + (index + 1);
    if (!input.value) input.classList.add("input-missing");
    if (reading.confidence < 0.45 && input.value) input.classList.add("input-unsure");
    input.setAttribute("aria-label", `Solve ${index + 1} result`);
    input.dataset.confidence = String(reading.confidence ?? 0);
    input.addEventListener("input", () => {
      input.classList.remove("input-missing", "input-unsure");
      if (!input.value.trim()) input.classList.add("input-missing");
    });

    group.append(label, input);
    ui.ocrTimesGrid.append(group);
  });
  show(ui.ocrResultsContainer);
}

async function scan() {
  if (scanning) return;
  if (!selectedFile) return;
  if (!tesseractAvailable()) {
    setStatus("Scanner unavailable", "The OCR library could not be loaded. You can still type the times below.");
    return;
  }

  scanning = true;
  ui.scanButton.disabled = true;
  showError("");
  show(ui.ocrResultsContainer, false);
  show(ui.ocrTextContainer, false);
  setStatus("Preparing photo", "Finding the card and straightening the photo…");

  try {
    const source = await loadSource(selectedFile);

    const located = locateScorecard(source);
    if (!located.ok) {
      setStatus(
        "Could not find the scorecard",
        "Photograph the whole card against a plain background, or type the times below.",
        null,
        true,
      );
      return;
    }

    lastScan = located;
    drawScanPreview(located.canvas, located.table);
    if (ui.scanNote) {
      const notes = [];
      if (!located.table.usedFallback) notes.push("Card straightened and five solve rows found.");
      else notes.push("Rows could not be detected, so evenly spaced boxes were used. Check them carefully.");
      if (located.table.usedFallback) notes.push("Try a straighter photo with the card edges visible.");
      if (!located.rectified) notes.push("The card outline was not clear, so the photo was not perspective-corrected.");
      ui.scanNote.textContent = notes.join(" ");
    }

    setProgressHandler(({ status, progress }) => {
      if (status === "recognizing text") {
        setStatus("Reading scorecard", "Recognising handwriting…", progress * 0.15);
      } else if (progress > 0) {
        setStatus("Loading OCR engine", "First scan downloads the language model once.", progress * 0.1);
      }
    });

    let engine;
    try {
      engine = await getEngine();
    } catch (error) {
      console.error(error);
      setStatus("OCR engine failed to load", "Check your connection, then try again — or type the times below.");
      return;
    }

    const cells = located.table.cells ?? fallbackCells(located.canvas).cells;
    const readings = [];
    for (let i = 0; i < 5; i++) {
      setStatus("Reading scorecard", `Reading result ${i + 1} of 5…`, (i / 5) * 0.85 + 0.1);
      const variants = cellVariants(located.canvas, cells[i]);
      const reading = await recogniseCell(engine, variants);
      const parsed = parseSolve(reading.text);
      readings.push({
        raw: reading.text,
        value: parsed.ok ? parsed.text : reading.text,
        confidence: reading.confidence,
        detail: reading.text ? `OCR read "${reading.text}"` : "Nothing recognised",
        badge: parsed.ok && parsed.notes.length ? "check" : reading.confidence >= 0.7 ? "read" : "",
        notes: parsed.notes ?? [],
      });
    }

    if (ui.ocrText) {
      ui.ocrText.textContent = readings
        .map((reading, index) => `${index + 1}: ${reading.raw || "(unread)"}  ·  ${Math.round(reading.confidence * 100)}%`)
        .join("\n");
    }
    show(ui.ocrTextContainer);
    renderReadings(readings);

    const unsure = readings.filter((reading) => !reading.value || reading.confidence < 0.5).length;
    if (ui.ocrReviewNote) {
      ui.ocrReviewNote.textContent = unsure
        ? `${unsure} result${unsure === 1 ? "" : "s"} need checking — handwriting is read as a guess, so confirm each box against the card.`
        : "All five results were read with reasonable confidence. Confirm them against the card before calculating.";
    }
    setStatus("Review the results", "Correct anything OCR misread, then calculate.", 1);
    ui.calculateOcrButton?.focus();
  } catch (error) {
    console.error(error);
    setStatus("Scan failed", "Something went wrong reading that photo. Try another, or type the times below.");
  } finally {
    setProgressHandler(null);
    scanning = false;
    ui.scanButton.disabled = !selectedFile;
  }
}

ui.scanButton?.addEventListener("click", scan);

/* ------------------------------------------------------------ calculating */

const inputGroups = () => [...document.querySelectorAll("#manualTimesGrid input")];

/** Split a pasted list ("6.87 6.40 6.85 DNF 5.87") across the five boxes. */
function handlePaste(event) {
  const text = event.clipboardData?.getData("text") ?? "";
  const parts = text
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return;
  event.preventDefault();
  const groups = inputGroups();
  const index = groups.indexOf(event.target);
  parts.slice(0, groups.length - index).forEach((part, offset) => {
    groups[index + offset].value = part;
    groups[index + offset].classList.remove("input-invalid");
  });
}

ui.manualTimesGrid?.addEventListener("paste", handlePaste);
ui.manualTimesGrid?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  const groups = inputGroups();
  const index = groups.indexOf(event.target);
  if (index < groups.length - 1) groups[index + 1].focus();
  else calculateManual();
});

function readManualInputs() {
  return inputGroups().map((input) => input.value.trim());
}

function calculateManual() {
  calculate(readManualInputs(), "manual");
}

function readOcrInputs() {
  return [...document.querySelectorAll("#ocrTimesGrid input")].map((input) => input.value.trim());
}

ui.calculateManualButton?.addEventListener("click", calculateManual);
ui.calculateOcrButton?.addEventListener("click", () => calculate(readOcrInputs(), "ocr"));

function calculate(values, source) {
  const scope = source === "ocr" ? "#ocrTimesGrid input" : "#manualTimesGrid input";
  const inputs = [...document.querySelectorAll(scope)];
  inputs.forEach((input) => input.classList.remove("input-invalid"));

  if (values.length !== 5) {
    showError("This calculator expects five results. Reload the page if a box is missing.");
    return;
  }

  const blankIndex = values.findIndex((value) => !value);
  if (blankIndex !== -1) {
    showError(`Solve ${blankIndex + 1} is empty. Enter a time, or type DNF if it was not finished.`, inputs[blankIndex]);
    return;
  }

  const parsed = parseInputs(values);
  const badIndex = parsed.findIndex((entry) => !entry.ok);
  if (badIndex !== -1) {
    showError(
      `Solve ${badIndex + 1} ("${values[badIndex]}") is not a time. Use 6.85, 1:02.43, 12.34+2 or DNF.`,
      inputs[badIndex],
    );
    return;
  }

  showError("");
  const result = averageOf5(parsed.map((entry) => entry.solve));
  renderResult(result, parsed);
}

function describeResult(result, parsed) {
  const parts = [];
  const dnfCount = parsed.filter((entry) => entry.solve.dnf).length;
  if (result.dnf) {
    parts.push(
      dnfCount >= 2
        ? "Two results were DNF, so the average is DNF."
        : "The middle three include a DNF, so the average is DNF.",
    );
  } else {
    const exact = result.counted.reduce((total, solve) => total + solve.cs, 0) / 3;
    parts.push(`Dropped ${formatSolve(result.best)} (best) and ${formatSolve(result.worst)} (worst).`);
    parts.push(`Middle three: ${result.counted.map((solve) => formatSolve(solve)).join(", ")}.`);
    parts.push(`Mean ${(exact / 100).toFixed(3)}s, truncated to ${formatTime(result.cs)}.`);
  }
  if (parsed.some((entry) => entry.notes?.includes("decimal point assumed"))) {
    parts.push("Note: a decimal point was assumed in at least one result.");
  }
  return parts.join(" ");
}

function renderResult(result, parsed) {
  if (!ui.resultCard) return;
  if (ui.averageResult) ui.averageResult.textContent = result.label;
  if (ui.bestResult) ui.bestResult.textContent = formatSolve(result.best);
  if (ui.worstResult) ui.worstResult.textContent = formatSolve(result.worst);
  if (ui.calculationExplanation) ui.calculationExplanation.textContent = describeResult(result, parsed);
  show(ui.resultCard);
  ui.resultCard.scrollIntoView({ block: "nearest", behavior: "smooth" });
  ui.resetButton?.focus({ preventScroll: true });
}

/* ---------------------------------------------------------------- reset */

function resetAll() {
  show(ui.resultCard, false);
  if (ui.averageResult) ui.averageResult.textContent = "--";
  if (ui.bestResult) ui.bestResult.textContent = "--";
  if (ui.worstResult) ui.worstResult.textContent = "--";
  if (ui.calculationExplanation) ui.calculationExplanation.textContent = "";
  inputGroups().forEach((input) => {
    input.value = "";
    input.classList.remove("input-invalid", "input-missing", "input-unsure");
  });
  document.querySelectorAll("#ocrTimesGrid input").forEach((input) => {
    input.classList.remove("input-invalid");
  });
  clearFile();
  showError("");
  window.scrollTo({ top: 0, behavior: "smooth" });
  ui.dropZone?.focus();
}

ui.resetButton?.addEventListener("click", resetAll);

/* --------------------------------------------------------------- startup */

// Small hook for the browser test and for debugging a live scan.
globalThis.__wcaDebug = {
  parseSolve,
  averageOf5,
  formatTime,
  locateScorecard,
  cellVariants,
  get lastScan() {
    return lastScan;
  },
};
