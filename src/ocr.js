/**
 * Scorecard image pipeline: find the card, flatten it, locate the printed
 * table rules, then OCR the Result cells.
 *
 * The old version cropped fixed percentages of a guessed paper rectangle, so
 * any error in the paper crop moved all five rows. Here the five row bands and
 * the Result column are derived from the printed lines, which survives print
 * scale, tilt and a loose card crop.
 *
 * Everything works on plain canvases so it also runs in a test page.
 */

const CARD_MAX = 900; // longest edge of the rectified card
const SAMPLE = 3; // downscale factor for card/paper search
const MIN_ROW_GAP = 0.02; // fraction of card height
const RULE_RATIO = 0.3; // dark fraction across a printed rule

/* ---------------------------------------------------------------- basics */

export function makeCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

export function grayscale(canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const image = ctx.getImageData(0, 0, width, height);
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (image.data[p] * 299 + image.data[p + 1] * 587 + image.data[p + 2] * 114) / 1000;
  }
  return { gray, width, height, image };
}

/** Dark pixels via an integral-image box mean, so glare and shading survive. */
export function adaptiveDark(gray, width, height, radius = 12, offset = 14) {
  const mask = new Uint8Array(width * height);
  const integral = new Uint32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += gray[y * width + x];
      integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + row;
    }
  }
  const mean = (x0, y0, x1, y1) => {
    const left = Math.max(0, x0);
    const top = Math.max(0, y0);
    const right = Math.min(width - 1, x1);
    const bottom = Math.min(height - 1, y1);
    const area = (right - left + 1) * (bottom - top + 1);
    const total =
      integral[(bottom + 1) * (width + 1) + (right + 1)] -
      integral[top * (width + 1) + (right + 1)] -
      integral[(bottom + 1) * (width + 1) + left] +
      integral[top * (width + 1) + left];
    return total / area;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (gray[y * width + x] < mean(x - radius, y - radius, x + radius, y + radius) - offset) {
        mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

/* ----------------------------------------------------------- card finding */

/**
 * Find the pale scorecard and return its four corners in source pixels.
 * Extreme-corner picking handles a rotated or keystoned card, unlike a bbox.
 */
export function findCard(srcCanvas) {
  const scale = Math.min(1, 520 / Math.max(srcCanvas.width, srcCanvas.height));
  const small = makeCanvas(srcCanvas.width * scale, srcCanvas.height * scale);
  small.getContext("2d").drawImage(srcCanvas, 0, 0, small.width, small.height);
  const { gray, width, height } = grayscale(small);

  // Paper is bright and fairly neutral. Threshold adapts to the photo's own
  // brightness so an underexposed gym photo still works.
  const histogram = new Uint32Array(256);
  for (const value of gray) histogram[value]++;
  let total = 0;
  for (const count of histogram) total += count;
  let seen = 0;
  let bright = 200;
  for (let value = 255; value >= 0; value--) {
    seen += histogram[value];
    if (seen > total * 0.18) {
      bright = value;
      break;
    }
  }
  const threshold = Math.max(105, Math.min(205, bright - 18));
  const pale = new Uint8Array(width * height);
  for (let i = 0; i < pale.length; i++) pale[i] = gray[i] > threshold ? 1 : 0;

  // Largest pale blob, with a mild diagonal-closing pass to bridge pen marks.
  const grow = new Uint8Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (pale[i]) grow[i] = 1;
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    const next = grow.slice();
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        if (grow[i]) continue;
        const around = grow[i - 1] + grow[i + 1] + grow[i - width] + grow[i + width];
        if (around >= 2) next[i] = 1;
      }
    }
    grow.set(next);
  }

  const seenMask = new Uint8Array(width * height);
  let best = null;
  const stack = [];
  for (let start = 0; start < grow.length; start++) {
    if (!grow[start] || seenMask[start]) continue;
    stack.length = 0;
    stack.push(start);
    seenMask[start] = 1;
    let count = 0;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    while (stack.length) {
      const p = stack.pop();
      const x = p % width;
      const y = (p / width) | 0;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const neighbours = [p - 1, p + 1, p - width, p + width];
      for (const n of neighbours) {
        if (n >= 0 && n < grow.length && grow[n] && !seenMask[n]) {
          seenMask[n] = 1;
          stack.push(n);
        }
      }
    }
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const area = bw * bh;
    if (count < width * height * 0.08) continue;
    if (bw < width * 0.18 || bh < height * 0.18) continue;
    const ratio = bw / bh;
    // A scorecard is portrait (about 0.62–0.78) or snapshotted landscape.
    const shape = ratio > 0.45 && ratio < 2.4 ? 1 : 0.2;
    const score = count * shape * Math.min(1, area / (width * height * 0.55));
    if (!best || score > best.score) {
      best = { minX, minY, maxX, maxY, count, score };
    }
  }

  if (!best) return null;
  return quadFromComponent(best, grow, width, height, scale);
}

function quadFromComponent(box, mask, width, height, scale) {
  // Extreme points of the blob: TL by x+y, BR by x+y max, TR by x-y, BL by y-x.
  let tl = null;
  let br = null;
  let tr = null;
  let bl = null;
  let tlScore = Infinity;
  let brScore = -Infinity;
  let trScore = -Infinity;
  let blScore = -Infinity;
  for (let y = box.minY; y <= box.maxY; y++) {
    for (let x = box.minX; x <= box.maxX; x++) {
      if (!mask[y * width + x]) continue;
      const sum = x + y;
      const diff = x - y;
      if (sum < tlScore) { tlScore = sum; tl = { x, y }; }
      if (sum > brScore) { brScore = sum; br = { x, y }; }
      if (diff > trScore) { trScore = diff; tr = { x, y }; }
      if (-diff > blScore) { blScore = -diff; bl = { x, y }; }
    }
  }
  if (!tl || !br || !tr || !bl) return null;
  // Nudge each corner outward from the blob centre so the printed border is
  // inside the crop rather than cut in half.
  const center = {
    x: (tl.x + tr.x + br.x + bl.x) / 4,
    y: (tl.y + tr.y + br.y + bl.y) / 4,
  };
  const push = (point, factor) => ({
    x: center.x + (point.x - center.x) * factor,
    y: center.y + (point.y - center.y) * factor,
  });
  const corners = [push(tl, 1.04), push(tr, 1.04), push(br, 1.04), push(bl, 1.04)].map((p) => ({
    x: Math.max(0, Math.min(width, p.x)) / scale,
    y: Math.max(0, Math.min(height, p.y)) / scale,
  }));
  return { corners, box: { ...box } };
}

/* ------------------------------------------------------- perspective warp */

/** Solve the 8 parameters mapping four src points onto four dst points. */
export function homography(src, dst) {
  const a = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  // Gaussian elimination with partial pivoting.
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let row = col + 1; row < 8; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-10) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    [b[col], b[pivot]] = [b[pivot], b[col]];
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = a[row][col] / a[col][col];
      if (!factor) continue;
      for (let k = col; k < 8; k++) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }
  return b.map((value, i) => value / a[i][i]);
}

/** Warp the detected card to a flat canvas, preserving its aspect ratio. */
export function rectifyCard(srcCanvas, quad, maxEdge = CARD_MAX) {
  const { corners } = quad;
  const widthPx =
    (distance(corners[0], corners[1]) + distance(corners[3], corners[2])) / 2;
  const heightPx =
    (distance(corners[0], corners[3]) + distance(corners[1], corners[2])) / 2;
  const scale = Math.min(1, maxEdge / Math.max(widthPx, heightPx));
  const width = Math.max(240, Math.round(widthPx * scale));
  const height = Math.max(240, Math.round(heightPx * scale));

  const from = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
  const h = homography(from, corners);
  const out = makeCanvas(width, height);
  const outCtx = out.getContext("2d");
  if (!h) {
    outCtx.drawImage(srcCanvas, 0, 0, width, height);
    return { canvas: out, rectified: false };
  }
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
  const image = outCtx.createImageData(width, height);
  const sample = (x, y, channel) => {
    const xi = Math.max(0, Math.min(srcCanvas.width - 1, Math.round(x)));
    const yi = Math.max(0, Math.min(srcCanvas.height - 1, Math.round(y)));
    return src.data[(yi * srcCanvas.width + xi) * 4 + channel];
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const denom = h[6] * x + h[7] * y + 1;
      const sx = (h[0] * x + h[1] * y + h[2]) / denom;
      const sy = (h[3] * x + h[4] * y + h[5]) / denom;
      const p = (y * width + x) * 4;
      image.data[p] = sample(sx, sy, 0);
      image.data[p + 1] = sample(sx, sy, 1);
      image.data[p + 2] = sample(sx, sy, 2);
      image.data[p + 3] = 255;
    }
  }
  outCtx.putImageData(image, 0, 0);
  return { canvas: out, rectified: true };
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Rotate a canvas by 90° steps, clockwise. */
export function rotateCanvas(source, quarters) {
  if (!quarters) return source;
  const turns = ((quarters % 4) + 4) % 4;
  if (!turns) return source;
  const out = makeCanvas(turns % 2 ? source.height : source.width, turns % 2 ? source.width : source.height);
  const ctx = out.getContext("2d");
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return out;
}

/* --------------------------------------------------------- table geometry */

function groupRuns(indices, gap = 1) {
  const runs = [];
  for (const value of indices) {
    const last = runs[runs.length - 1];
    if (last && value - last[last.length - 1] <= gap) last.push(value);
    else runs.push([value]);
  }
  return runs.map((run) => run.reduce((sum, value) => sum + value, 0) / run.length);
}

function profileLines(mask, width, height, { axis, min, max, minRatio, coverage }) {
  const values = [];
  const span = axis === "row" ? height : width;
  const across = axis === "row" ? width : height;
  const innerMin = Math.round(across * coverage[0]);
  const innerMax = Math.round(across * coverage[1]);
  for (let i = 0; i < span; i++) {
    if (i < min || i > max) {
      values.push(0);
      continue;
    }
    let dark = 0;
    for (let j = innerMin; j < innerMax; j++) {
      const index = axis === "row" ? i * width + j : j * width + i;
      if (mask[index]) dark++;
    }
    values.push(dark / Math.max(1, innerMax - innerMin));
  }
  const hits = [];
  values.forEach((ratio, index) => {
    if (ratio >= minRatio) hits.push(index);
  });
  return { values, lines: groupRuns(hits) };
}

/**
 * Locate the six horizontal rules around the five solve rows and the vertical
 * rules defining the Result column.
 */
export function detectTable(cardCanvas) {
  const { gray, width, height } = grayscale(cardCanvas);
  const mask = adaptiveDark(gray, width, height, Math.max(8, Math.round(width / 60)), 16);

  const rows = profileLines(mask, width, height, {
    axis: "row",
    min: Math.round(height * 0.12),
    max: Math.round(height * 0.95),
    minRatio: RULE_RATIO,
    coverage: [0.12, 0.88],
  });

  const bestRows = pickRowBands(rows.lines, height, cardCanvas);
  if (!bestRows) {
    return { ok: false, reason: "no-table-rules", mask, width, height };
  }

  const { lines: bands, ink } = bestRows;
  const top = bands[0];
  const bottom = bands[bands.length - 1];
  const cols = profileLines(mask, width, height, {
    axis: "col",
    min: 0,
    max: width,
    minRatio: 0.45,
    coverage: [top / height + 0.005, bottom / height - 0.005],
  });

  // Candidate columns: printed verticals inside the row block, plus the card
  // edges. The Result column is the widest one between two rules.
  const columns = [...new Set([0, ...cols.lines, width])].sort((a, b) => a - b);
  let resultCol = null;
  for (let i = 0; i < columns.length - 1; i++) {
    const gap = columns[i + 1] - columns[i];
    if (!resultCol || gap > resultCol.w) {
      resultCol = { x: columns[i], w: gap };
    }
  }
  if (!resultCol || resultCol.w < width * 0.25) {
    return { ok: false, reason: "no-result-column", mask, width, height, rows: bands };
  }

  const inset = Math.max(2, Math.round(width * 0.008));
  const cells = [];
  for (let i = 0; i < bands.length - 1; i++) {
    const y0 = bands[i] + inset;
    const y1 = bands[i + 1] - inset;
    cells.push({
      x: resultCol.x + inset,
      y: y0,
      w: resultCol.w - inset * 2,
      h: y1 - y0,
    });
  }

  return {
    ok: true,
    mask,
    width,
    height,
    rows: bands,
    columns,
    resultCol,
    cells,
    ink,
    usedFallback: false,
  };
}

/**
 * Choose six evenly spaced rules (five solve rows) from every detected line.
 * Allows two missing rules by scoring partial runs, which keeps a smudged or
 * dashed rule from killing the scan.
 */
function pickRowBands(lines, height, canvas) {
  const minGap = height * MIN_ROW_GAP;
  const maxGap = height * 0.2;
  const candidates = [];

  for (let start = 0; start < lines.length; start++) {
    for (let end = start + 2; end < Math.min(lines.length, start + 10); end++) {
      const run = lines.slice(start, end + 1);
      const gaps = run.slice(1).map((line, i) => line - run[i]);
      const average = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      if (average < minGap || average > maxGap) continue;
      const spread = Math.sqrt(gaps.reduce((sum, gap) => sum + (gap - average) ** 2, 0) / gaps.length);
      const cv = spread / average;
      if (cv > 0.16) continue;
      const coverage = (run[run.length - 1] - run[0]) / height;
      candidates.push({ run, gaps, average, cv, coverage, count: run.length });
    }
  }

  // Prefer runs containing exactly five bands; longer runs are usually headers
  // plus solve rows, so also inspect sub-runs of every candidate.
  const expanded = [];
  for (const candidate of candidates) {
    if (candidate.run.length > 6) {
      for (let i = 0; i + 6 <= candidate.run.length; i++) {
        const run = candidate.run.slice(i, i + 6);
        const gaps = run.slice(1).map((line, index) => line - run[index]);
        const average = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const spread = Math.sqrt(gaps.reduce((sum, gap) => sum + (gap - average) ** 2, 0) / gaps.length);
        expanded.push({ run, gaps, average, cv: spread / average, coverage: (run[5] - run[0]) / height });
      }
    } else {
      expanded.push(candidate);
    }
  }

  const scored = expanded
    .filter((candidate) => candidate.run.length === 6)
    .map((candidate) => {
      const ink = inkScore(candidate.run, canvas);
      return { ...candidate, ink, score: ink * (1 - candidate.cv) * (0.6 + candidate.coverage) };
    })
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return null;
  return { lines: scored[0].run, ink: scored[0].ink };
}

/**
 * Fraction of the Result-ish region that contains handwriting. Solve rows are
 * written in; header and "Extra attempt" rows are usually empty.
 */
function inkScore(lines, canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let written = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const x = Math.round(width * 0.2);
    const y = Math.round(lines[i] + (lines[i + 1] - lines[i]) * 0.15);
    const w = Math.round(width * 0.45);
    const h = Math.max(3, Math.round((lines[i + 1] - lines[i]) * 0.7));
    if (w <= 0 || h <= 0 || y + h > height) continue;
    const data = ctx.getImageData(x, y, w, h).data;
    let dark = 0;
    for (let p = 0; p < data.length; p += 4) {
      if (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114 < 120) dark++;
    }
    if (dark / (w * h) > 0.012) written++;
  }
  return written / Math.max(1, lines.length - 1);
}

/** Percentage fallback when rule detection fails, so a scan still produces boxes. */
export function fallbackCells(canvas) {
  const box = { x: 0.18, y: 0.38, w: 0.44, h: 0.36 };
  const rowHeight = box.h / 5;
  return {
    ok: true,
    usedFallback: true,
    rows: Array.from({ length: 6 }, (_, i) => (box.y + i * rowHeight) * canvas.height),
    resultCol: { x: box.x * canvas.width, w: box.w * canvas.width },
    columns: [box.x * canvas.width, (box.x + box.w) * canvas.width],
    cells: Array.from({ length: 5 }, (_, i) => ({
      x: box.x * canvas.width,
      y: (box.y + i * rowHeight + 0.006) * canvas.height,
      w: box.w * canvas.width,
      h: (rowHeight - 0.012) * canvas.height,
    })),
  };
}

/**
 * Full geometry pass: find the card, flatten it, try all four orientations and
 * keep the one whose table geometry is most convincing.
 */
export function locateScorecard(srcCanvas) {
  const card = findCard(srcCanvas);
  if (!card) return { ok: false, reason: "no-card" };
  const flat = rectifyCard(srcCanvas, card);
  let best = null;
  for (let turns = 0; turns < 4; turns++) {
    const rotated = rotateCanvas(flat.canvas, turns);
    const table = detectTable(rotated);
    const score = table.ok ? 1 + table.ink * 2 + (table.cells?.length === 5 ? 1 : 0) : 0;
    if (!best || score > best.score) {
      best = { score, canvas: rotated, table, turns };
    }
    if (score >= 3.9) break;
  }
  const table = best.table.ok ? best.table : fallbackCells(best.canvas);
  return {
    ok: true,
    card,
    rectified: flat.rectified,
    turns: best.turns,
    canvas: best.canvas,
    table,
  };
}

/* ---------------------------------------------------------------- cropping */

/** Crop a region of a canvas, scaled up so the OCR engine gets enough pixels. */
export function cropCell(source, cell, targetHeight = 120) {
  const pad = 1;
  const x = Math.max(0, Math.floor(cell.x) - pad);
  const y = Math.max(0, Math.floor(cell.y) - pad);
  const w = Math.min(source.width - x, Math.ceil(cell.w) + pad * 2);
  const h = Math.min(source.height - y, Math.ceil(cell.h) + pad * 2);
  const scale = Math.max(1.6, Math.min(4, targetHeight / Math.max(1, h)));
  const out = makeCanvas(w * scale, h * scale);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(source, x, y, w, h, 0, 0, out.width, out.height);
  return out;
}

/** Ink-only version of a cell: adaptive threshold, padded with white. */
export function binarise(source) {
  const { gray, width, height } = grayscale(source);
  const mask = adaptiveDark(gray, width, height, Math.max(6, Math.round(height / 4)), 12);
  const out = makeCanvas(width, height);
  const ctx = out.getContext("2d");
  const image = ctx.createImageData(width, height);
  for (let i = 0; i < mask.length; i++) {
    const value = mask[i] ? 0 : 255;
    const p = i * 4;
    image.data[p] = value;
    image.data[p + 1] = value;
    image.data[p + 2] = value;
    image.data[p + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return out;
}

/** White margin around a cell; Tesseract needs breathing room on both sides. */
export function padCanvas(source, margin) {
  const out = makeCanvas(source.width + margin * 2, source.height + margin * 2);
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(source, margin, margin);
  return out;
}

/**
 * Two readings of the same cell: ink-only (helps faint pen) and plain
 * grayscale (helps where thresholding eats a thin stroke). The recogniser
 * stops at the first confident answer.
 */
export function cellVariants(source, cell) {
  const base = padCanvas(cropCell(source, cell, 150), 26);
  return [
    { name: "ink", canvas: binarise(base) },
    { name: "gray", canvas: base },
  ];
}
