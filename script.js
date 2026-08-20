"use strict";

/*
 * WCA scorecard scanner
 *
 * Required HTML ids (the ids in the current page): imageInput, dropZone,
 * imagePreview, imagePreviewContainer, removeImageButton, scanButton,
 * ocrStatus, ocrStatusTitle, ocrStatusMessage, ocrTextContainer, ocrText,
 * ocrResultsContainer, ocrTimesGrid, calculateOcrButton, calculateManualButton
 * and resultCard.  Tesseract must be loaded before this file.
 *
 * Optional, but strongly recommended for photos taken at an angle: load
 * OpenCV.js before this file.  The scanner automatically falls back cleanly
 * when OpenCV is not present.
 */

document.addEventListener("DOMContentLoaded", () => {
  const $ = (id) => document.getElementById(id);
  const ui = {
    imageInput: $("imageInput"), dropZone: $("dropZone"), imagePreview: $("imagePreview"),
    imagePreviewContainer: $("imagePreviewContainer"), removeImageButton: $("removeImageButton"),
    scanButton: $("scanButton"), ocrStatus: $("ocrStatus"), ocrStatusTitle: $("ocrStatusTitle"),
    ocrStatusMessage: $("ocrStatusMessage"), ocrTextContainer: $("ocrTextContainer"),
    ocrText: $("ocrText"), ocrResultsContainer: $("ocrResultsContainer"),
    ocrTimesGrid: $("ocrTimesGrid"), calculateOcrButton: $("calculateOcrButton"),
    calculateManualButton: $("calculateManualButton"), resultCard: $("resultCard")
  };
  let selectedFile = null;

  const setStatus = (title, message, visible = true) => {
    if (ui.ocrStatus) ui.ocrStatus.classList.toggle("hidden", !visible);
    if (ui.ocrStatusTitle) ui.ocrStatusTitle.textContent = title;
    if (ui.ocrStatusMessage) ui.ocrStatusMessage.textContent = message;
  };
  const show = (el, yes = true) => el && el.classList.toggle("hidden", !yes);

  function useFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    selectedFile = file;
    ui.scanButton.disabled = false;
    if (ui.imagePreview) ui.imagePreview.src = URL.createObjectURL(file);
    show(ui.imagePreviewContainer);
    show(ui.ocrResultsContainer, false);
  }
  ui.imageInput?.addEventListener("change", () => useFile(ui.imageInput.files[0]));
  ui.removeImageButton?.addEventListener("click", () => {
    selectedFile = null; ui.imageInput.value = ""; ui.scanButton.disabled = true;
    if (ui.imagePreview?.src) URL.revokeObjectURL(ui.imagePreview.src);
    show(ui.imagePreviewContainer, false); show(ui.ocrResultsContainer, false);
  });
  ["dragenter", "dragover"].forEach((name) => ui.dropZone?.addEventListener(name, (event) => {
    event.preventDefault(); ui.dropZone.classList.add("dragging");
  }));
  ["dragleave", "drop"].forEach((name) => ui.dropZone?.addEventListener(name, (event) => {
    event.preventDefault(); ui.dropZone.classList.remove("dragging");
  }));
  ui.dropZone?.addEventListener("drop", (event) => useFile(event.dataTransfer.files[0]));
  ui.dropZone?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") ui.imageInput?.click();
  });

  async function loadImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image(); image.src = url; await image.decode(); return image;
    } finally { URL.revokeObjectURL(url); }
  }
  function canvasFrom(image) {
    const scale = Math.min(1, 2200 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.naturalWidth * scale); canvas.height = Math.round(image.naturalHeight * scale);
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height); return canvas;
  }
  function rotate(source, quarterTurns) {
    if (!quarterTurns) return source;
    const out = document.createElement("canvas");
    out.width = quarterTurns % 2 ? source.height : source.width;
    out.height = quarterTurns % 2 ? source.width : source.height;
    const c = out.getContext("2d"); c.translate(out.width / 2, out.height / 2);
    c.rotate(quarterTurns * Math.PI / 2); c.drawImage(source, -source.width / 2, -source.height / 2); return out;
  }
  function crop(source, box, pad = 0) {
    const x = Math.max(0, Math.round((box.x - pad) * source.width));
    const y = Math.max(0, Math.round((box.y - pad) * source.height));
    const r = Math.min(source.width, Math.round((box.x + box.w + pad) * source.width));
    const b = Math.min(source.height, Math.round((box.y + box.h + pad) * source.height));
    const out = document.createElement("canvas"); out.width = r - x; out.height = b - y;
    out.getContext("2d").drawImage(source, x, y, out.width, out.height, 0, 0, out.width, out.height); return out;
  }
  function preprocess(source) {
    const scale = Math.max(2, Math.ceil(1000 / Math.max(1, source.height)));
    const out = document.createElement("canvas"); out.width = source.width * scale; out.height = source.height * scale;
    const ctx = out.getContext("2d", { willReadFrequently: true }); ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, 0, 0, out.width, out.height);
    const data = ctx.getImageData(0, 0, out.width, out.height);
    let sum = 0;
    for (let i = 0; i < data.data.length; i += 4) { const g = .299 * data.data[i] + .587 * data.data[i + 1] + .114 * data.data[i + 2]; data.data[i] = data.data[i + 1] = data.data[i + 2] = g; sum += g; }
    const threshold = Math.max(110, Math.min(205, sum / (data.data.length / 4) - 22));
    for (let i = 0; i < data.data.length; i += 4) { const v = data.data[i] < threshold ? 0 : 255; data.data[i] = data.data[i + 1] = data.data[i + 2] = v; }
    ctx.putImageData(data, 0, 0); return out;
  }

  // OpenCV, when included, removes a photographed page's keystone distortion.
  // A scan or straight-on image simply passes through.  No cv dependency is required.
  function rectifyWithOpenCv(source) {
    if (!window.cv?.Mat) return source;
    let src, gray, edges, contours, hierarchy, quad, result;
    try {
      src = cv.imread(source); gray = new cv.Mat(); edges = new cv.Mat();
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY); cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
      cv.Canny(gray, edges, 60, 180); contours = new cv.MatVector(); hierarchy = new cv.Mat();
      cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      let best = null, area = 0;
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i), a = cv.contourArea(c), approx = new cv.Mat();
        cv.approxPolyDP(c, approx, .02 * cv.arcLength(c, true), true); c.delete();
        if (approx.rows === 4 && a > area) { best?.delete(); best = approx; area = a; } else approx.delete();
      }
      if (!best || area < src.cols * src.rows * .25) { best?.delete(); return source; }
      const p = Array.from({ length: 4 }, (_, i) => ({ x: best.intPtr(i, 0)[0], y: best.intPtr(i, 0)[1] })); best.delete();
      const ordered = orderCorners(p); const w = Math.max(distance(ordered[0], ordered[1]), distance(ordered[2], ordered[3]));
      const h = Math.max(distance(ordered[0], ordered[3]), distance(ordered[1], ordered[2]));
      const from = cv.matFromArray(4, 1, cv.CV_32FC2, ordered.flatMap(({x,y}) => [x,y]));
      const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0,0,w,0,w,h,0,h]); const m = cv.getPerspectiveTransform(from, to);
      result = new cv.Mat(); cv.warpPerspective(src, result, m, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      const out = document.createElement("canvas"); cv.imshow(out, result); from.delete(); to.delete(); m.delete(); return out;
    } catch (error) { console.warn("Perspective correction skipped:", error); return source; }
    finally { src?.delete(); gray?.delete(); edges?.delete(); contours?.delete(); hierarchy?.delete(); result?.delete(); }
  }
  function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function orderCorners(points) {
    const bySum = [...points].sort((a,b) => a.x+a.y - b.x-b.y), byDiff = [...points].sort((a,b) => a.x-a.y - (b.x-b.y));
    return [bySum[0], byDiff[3], bySum[3], byDiff[0]]; // TL, TR, BR, BL
  }

  async function recognize(canvas, mode = 7, numericOnly = true) {
    const config = { logger: () => {}, tessedit_pageseg_mode: mode };
    if (numericOnly) config.tessedit_char_whitelist = "0123456789:.+DNFdnf";
    const result = await Tesseract.recognize(canvas, "eng", config);
    return result.data.text.trim();
  }
  // This is deliberately based on the WCA scorecard grid, not on a whole-page
  // OCR guess.  On the supplied scorecard, Result is the wide centre column.
  // Measured against the WCA scorecard itself (not the surrounding photo).
  // It covers all five result rows and excludes the Extra attempts block.
  const RESULT_GRID = { x: .145, y: .315, w: .590, h: .455 };

  // Find the light paper before using normalized scorecard coordinates. This
  // prevents the patterned mat, timer, and cube from shifting the crop.
  function findPaper(source) {
    const sample = 4, w = Math.ceil(source.width / sample), h = Math.ceil(source.height / sample);
    const pixels = source.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, source.width, source.height).data;
    const light = new Uint8Array(w * h), seen = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = ((y * sample * source.width) + x * sample) * 4;
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      // Paper is pale and comparatively neutral; this excludes the orange cube.
      light[y * w + x] = (r + g + b) / 3 > 155 && Math.max(r,g,b) - Math.min(r,g,b) < 75;
    }
    let winner = null;
    for (let start = 0; start < light.length; start++) {
      if (!light[start] || seen[start]) continue;
      const queue = [start]; seen[start] = 1; let count = 0, minX = w, minY = h, maxX = 0, maxY = 0;
      for (let head = 0; head < queue.length; head++) {
        const p = queue[head], x = p % w, y = (p / w) | 0; count++; minX = Math.min(minX,x); maxX = Math.max(maxX,x); minY = Math.min(minY,y); maxY = Math.max(maxY,y);
        for (const n of [p - 1, p + 1, p - w, p + w]) if (n >= 0 && n < light.length && light[n] && !seen[n]) { seen[n] = 1; queue.push(n); }
      }
      const bw = maxX - minX + 1, bh = maxY - minY + 1, ratio = bw / bh, area = bw * bh;
      // WCA scorecards are roughly square in a portrait photo; favour a large,
      // self-contained pale rectangle, rather than a white piece of a cube.
      const score = count * (ratio > .72 && ratio < 1.65 ? 1 : .15) * (area > w*h*.06 ? 1 : .1);
      if (!winner || score > winner.score) winner = { minX, minY, maxX, maxY, score };
    }
    if (!winner) return source;
    const margin = 10 * sample, x = Math.max(0, winner.minX * sample - margin), y = Math.max(0, winner.minY * sample - margin);
    const right = Math.min(source.width, (winner.maxX + 1) * sample + margin), bottom = Math.min(source.height, (winner.maxY + 1) * sample + margin);
    const out = document.createElement("canvas"); out.width = right - x; out.height = bottom - y;
    out.getContext("2d").drawImage(source, x, y, out.width, out.height, 0, 0, out.width, out.height); return out;
  }
  async function chooseLayout(source) {
    // The card title is printed at its top. It is much more reliable for
    // orientation than trying to identify handwritten result digits.
    let best = { score: -1, canvas: source };
    for (let turns = 0; turns < 4; turns++) {
      const oriented = turns ? rotate(source, turns) : source;
      const title = (await recognize(preprocess(crop(oriented, { x: .15, y: .03, w: .7, h: .22 })), 6, false)).toUpperCase();
      const score = /ROUND|GROUP|DIVERS|SKEWB|RESULT/.test(title) ? 100 : title.length;
      if (score > best.score) best = { score, canvas: oriented };
    }
    return { ...best, box: RESULT_GRID };
  }
  function splitFiveCells(source, box) {
    const rowHeight = box.h / 5;
    return Array.from({ length: 5 }, (_, i) => crop(source, { x: box.x + .012, y: box.y + i * rowHeight + .006, w: box.w - .024, h: rowHeight - .012 }));
  }
  function parseResult(raw) {
    const compact = raw.toUpperCase().replace(/\s/g, "").replace(/[Oo]/g, "0").replace(/[Il|]/g, "1").replace(/,/g, ".");
    if (/D[NM][FPT]?|^DNF/.test(compact)) return "DNF";
    const plusTwo = /\+2|2\+$/.test(compact);
    const value = compact.replace(/\+2|2\+|[^0-9:.]/g, "");
    // WCA accepts ss.cc and m:ss.cc (two decimal digits are preserved if written).
    const match = value.match(/^(?:(\d+):)?(\d{1,2})(?:[.:](\d{1,2}))?$/);
    if (!match) return "";
    const minutes = match[1] ? Number(match[1]) : 0, seconds = Number(match[2]), hundredths = (match[3] || "0").padEnd(2, "0").slice(0, 2);
    if (seconds > 59 || minutes > 59) return "";
    return `${minutes ? `${minutes}:` : ""}${seconds}.${hundredths}${plusTwo ? "+2" : ""}`;
  }
  function renderCells(raws) {
    ui.ocrTimesGrid.innerHTML = "";
    raws.forEach((raw, index) => {
      const input = document.createElement("input"); input.type = "text"; input.className = "time-input";
      input.name = `ocrTime${index + 1}`; input.value = parseResult(raw); input.placeholder = `Solve ${index + 1}`;
      input.autocomplete = "off"; input.setAttribute("aria-label", `Solve ${index + 1}`); ui.ocrTimesGrid.append(input);
    });
    show(ui.ocrResultsContainer); ui.calculateOcrButton.disabled = false;
  }
  async function scan() {
    if (!selectedFile || !window.Tesseract) { setStatus("Scanner unavailable", "Select an image and make sure Tesseract.js is loaded."); return; }
    ui.scanButton.disabled = true;
    try {
      setStatus("Preparing scorecard", "Straightening the image and finding the Result column…");
      const image = await loadImage(selectedFile);
      // OpenCV removes keystone distortion when present; findPaper is still
      // needed afterwards because the photo contains much more than the card.
      const flat = findPaper(rectifyWithOpenCv(canvasFrom(image)));
      const layout = await chooseLayout(flat);
      setStatus("Reading five results", "Reading each Result cell separately…");
      const cells = splitFiveCells(layout.canvas, layout.box);
      const texts = [];
      for (const cell of cells) texts.push(await recognize(preprocess(cell), 7));
      if (ui.ocrText) ui.ocrText.textContent = texts.map((t, i) => `${i + 1}: ${t || "(unread)"}`).join("\n");
      show(ui.ocrTextContainer); renderCells(texts);
      setStatus("Review the results", "Handwriting can be ambiguous; correct any blank or incorrect value before calculating.", false);
    } catch (error) { console.error(error); setStatus("Could not scan the scorecard", "Try a sharper, straight-on photo with the full scorecard visible."); }
    finally { ui.scanButton.disabled = !selectedFile; }
  }
  ui.scanButton?.addEventListener("click", scan);
  ui.calculateOcrButton?.addEventListener("click", () => calculate(readInputs("input[name^='ocrTime']")));
  ui.calculateManualButton?.addEventListener("click", () => calculate(readInputs("[data-manual-time], #manualTimesGrid input, #manualTimes input")));

  function readInputs(selector) { return [...document.querySelectorAll(selector)].map((input) => input.value.trim()).filter(Boolean); }
  function toCentiseconds(text) {
    if (/^DNF$/i.test(text)) return Infinity;
    const plus = /\+2\s*$/.test(text) ? 200 : 0; const clean = text.replace(/\+2\s*$/, "");
    const m = clean.match(/^(?:(\d+):)?(\d{1,2})(?:\.(\d{1,2}))?$/); if (!m) return null;
    return ((Number(m[1] || 0) * 60 + Number(m[2])) * 100 + Number((m[3] || "0").padEnd(2, "0").slice(0, 2)) + plus);
  }
  function calculate(values) {
    const solves = values.map(toCentiseconds); if (solves.length !== 5 || solves.some((v) => v === null)) return alert("Enter exactly five results, such as 12.34, 1:02.34, 12.34+2, or DNF.");
    const sorted = [...solves].sort((a,b) => a-b); const middle = sorted.slice(1,4);
    const average = middle.includes(Infinity) ? Infinity : middle.reduce((a,b) => a+b, 0) / 3;
    const label = average === Infinity ? "DNF" : `${Math.floor(average / 6000) ? `${Math.floor(average / 6000)}:` : ""}${((average % 6000) / 100).toFixed(2).padStart(Math.floor(average / 6000) ? 5 : 0, "0")}`;
    if (ui.resultCard) { ui.resultCard.textContent = `Average of 5: ${label}`; show(ui.resultCard); }
  }
});
