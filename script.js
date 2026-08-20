"use strict";

/*
 * Calculator
 *
 * OCR pipeline:
 *
 *   Image
 *     ↓
 *   Orientation detection
 *     ↓
 *   Scorecard layout crop
 *     ↓
 *   Result column
 *     ↓
 *   5 individual result cells
 *     ↓
 *   Image preprocessing
 *     ↓
 *   Tesseract OCR
 *     ↓
 *   WCA result parser
 *     ↓
 *   Ao5 calculation
 *
 * This version is specifically designed around the layout of
 * standard WCA-style scorecards.
 */

// ============================================================
// DOM REFERENCES
// ============================================================

const imageInput = document.getElementById("imageInput");
const dropZone = document.getElementById("dropZone");
const imagePreview = document.getElementById("imagePreview");
const imagePreviewContainer = document.getElementById(
  "imagePreviewContainer"
);
const removeImageButton = document.getElementById("removeImageButton");

const scanButton = document.getElementById("scanButton");

const ocrStatus = document.getElementById("ocrStatus");
const ocrStatusTitle = document.getElementById("ocrStatusTitle");
const ocrStatusMessage = document.getElementById("ocrStatusMessage");

const ocrTextContainer = document.getElementById("ocrTextContainer");
const ocrText = document.getElementById("ocrText");

const ocrResultsContainer = document.getElementById(
  "ocrResultsContainer"
);
const ocrTimesGrid = document.getElementById("ocrTimesGrid");
const calculateOcrButton = document.getElementById(
  "calculateOcrButton"
);

const calculateManualButton = document.getElementById(
  "calculateManualButton"
);

const resultCard = document.getElementById("resultCard");
const averageResult = document.getElementById("averageResult");
const bestResult = document.getElementById("bestResult");
const worstResult = document.getElementById("worstResult");
const calculationExplanation = document.getElementById(
  "calculationExplanation"
);

const resetButton = document.getElementById("resetButton");
const errorMessage = document.getElementById("errorMessage");

// ============================================================
// STATE
// ============================================================

let selectedImage = null;

// ============================================================
// SCORECARD LAYOUT
// ============================================================

/*
 * These coordinates describe the scorecard after it has been
 * rotated upright.
 *
 * They are normalized from 0 → 1, so they work with different
 * image resolutions.
 *
 * Based on the scorecard you provided:
 *
 *   Result column:
 *
 *   x ≈ 20% → 64%
 *   y ≈ 43% → 83%
 *
 * We intentionally leave a small margin around the edges so
 * the table borders are less likely to interfere with OCR.
 */

const SCORECARD_LAYOUT = {
  resultColumn: {
    x: 0.20,
    y: 0.435,
    width: 0.435,
    height: 0.395
  }
};

// ============================================================
// IMAGE UPLOAD
// ============================================================

imageInput.addEventListener("change", (event) => {
  const file = event.target.files[0];

  if (!file) {
    return;
  }

  handleSelectedImage(file);
});

dropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropZone.classList.add("dragging");
});

dropZone.addEventListener("dragleave", () => {
  dropZone.classList.remove("dragging");
});

dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("dragging");

  const file = event.dataTransfer.files[0];

  if (!file) {
    return;
  }

  handleSelectedImage(file);
});

dropZone.addEventListener("click", (event) => {
  if (event.target.closest("label")) {
    return;
  }

  imageInput.click();
});

dropZone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    imageInput.click();
  }
});

function handleSelectedImage(file) {
  clearError();
  hideResult();

  if (!file.type.startsWith("image/")) {
    showError("Please select an image file.");
    return;
  }

  selectedImage = file;

  const reader = new FileReader();

  reader.onload = (event) => {
    imagePreview.src = event.target.result;
    imagePreviewContainer.classList.remove("hidden");
    scanButton.disabled = false;
  };

  reader.onerror = () => {
    showError("The selected image could not be loaded.");
  };

  reader.readAsDataURL(file);
}

removeImageButton.addEventListener("click", clearSelectedImage);

function clearSelectedImage() {
  selectedImage = null;
  imageInput.value = "";

  imagePreview.src = "";
  imagePreviewContainer.classList.add("hidden");

  scanButton.disabled = true;

  ocrStatus.classList.add("hidden");
  ocrTextContainer.classList.add("hidden");
  ocrResultsContainer.classList.add("hidden");
}

// ============================================================
// MAIN OCR PIPELINE
// ============================================================

scanButton.addEventListener("click", extractScorecard);

async function extractScorecard() {
  clearError();
  hideResult();

  if (!selectedImage) {
    showError("Please select a scorecard image first.");
    return;
  }

  setOcrLoading(true);

  try {
    // --------------------------------------------------------
    // STEP 1: Load image
    // --------------------------------------------------------

    updateOcrStatus(
      "Loading image...",
      "Preparing scorecard for analysis."
    );

    const image = await loadImage(selectedImage);

    // --------------------------------------------------------
    // STEP 2: Determine orientation
    // --------------------------------------------------------

    updateOcrStatus(
      "Analyzing orientation...",
      "Determining how the scorecard is positioned."
    );

    const orientedImage = await findBestOrientation(image);

    // --------------------------------------------------------
    // STEP 3: Crop result column
    // --------------------------------------------------------

    updateOcrStatus(
      "Locating results...",
      "Finding the five solve-result cells."
    );

    const resultColumn = cropNormalized(
      orientedImage,
      SCORECARD_LAYOUT.resultColumn
    );

    // --------------------------------------------------------
    // STEP 4: Split into five cells
    // --------------------------------------------------------

    const cells = splitResultColumn(resultColumn);

    // --------------------------------------------------------
    // STEP 5: OCR each cell
    // --------------------------------------------------------

    const detectedSolves = [];

    for (let i = 0; i < cells.length; i++) {
      updateOcrStatus(
        `Reading solve ${i + 1} of 5...`,
        "Recognizing the handwritten result."
      );

      const result = await recognizeSolveCell(cells[i]);

      detectedSolves.push(result);
    }

    // --------------------------------------------------------
    // STEP 6: Display OCR output
    // --------------------------------------------------------

    const rawOutput = detectedSolves
      .map((solve, index) => {
        return `Solve ${index + 1}: ${solve.raw || "Could not read"}`;
      })
      .join("\n");

    ocrText.textContent = rawOutput;
    ocrTextContainer.classList.remove("hidden");

    // --------------------------------------------------------
    // STEP 7: Populate editable inputs
    // --------------------------------------------------------

    populateOcrTimes(
      detectedSolves.map((solve) => solve.raw || "")
    );

    ocrResultsContainer.classList.remove("hidden");

    setOcrLoading(false);

    // If any result wasn't recognized, tell the user.
    const failedCount = detectedSolves.filter(
      (solve) => !solve.raw
    ).length;

    if (failedCount > 0) {
      showError(
        `${failedCount} solve${
          failedCount === 1 ? "" : "s"
        } could not be read automatically. Please review the detected times below.`
      );
    }
  } catch (error) {
    console.error(error);

    setOcrLoading(false);

    showError(
      error.message ||
        "Something went wrong while processing the scorecard."
    );
  }
}

// ============================================================
// IMAGE LOADING
// ============================================================

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();

    image.onload = () => resolve(image);
    image.onerror = () =>
      reject(new Error("The image could not be loaded."));

    image.src = URL.createObjectURL(file);
  });
}

// ============================================================
// ORIENTATION DETECTION
// ============================================================

/*
 * Tesseract does not make automatic document orientation
 * detection particularly convenient in the browser.
 *
 * Instead, we try the four possible orientations:
 *
 *   0°
 *   90°
 *   180°
 *   270°
 *
 * We perform a small OCR pass on each and score the result
 * based on words that are commonly present on a WCA scorecard.
 *
 * The orientation with the strongest score is selected.
 *
 * This is slower than simply assuming an orientation, but it
 * allows a user to upload the card in any rotation.
 */

async function findBestOrientation(image) {
  const rotations = [0, 90, 180, 270];

  let best = null;

  for (const degrees of rotations) {
    const canvas = rotateImage(image, degrees);

    // Make the orientation test relatively small.
    const testCanvas = resizeCanvas(canvas, 700);

    const result = await Tesseract.recognize(
      testCanvas,
      "eng",
      {
        tessedit_pageseg_mode: "6",
        logger: () => {}
      }
    );

    const text = result?.data?.text || "";
    const score = scoreOrientation(text);

    if (!best || score > best.score) {
      best = {
        degrees,
        score,
        canvas
      };
    }
  }

  return best.canvas;
}

function scoreOrientation(text) {
  const normalized = text.toLowerCase();

  let score = 0;

  /*
   * These words are strong indicators that the image is
   * oriented correctly.
   */
  const keywords = [
    "result",
    "round",
    "group",
    "station",
    "name",
    "judge",
    "comp",
    "scr"
  ];

  for (const keyword of keywords) {
    if (normalized.includes(keyword)) {
      score += 10;
    }
  }

  /*
   * Scorecard results commonly contain decimal times.
   */
  const timeMatches =
    normalized.match(/\d{1,3}\.\d{1,3}/g) || [];

  score += Math.min(timeMatches.length, 10) * 2;

  return score;
}

// ============================================================
// IMAGE ROTATION
// ============================================================

function rotateImage(image, degrees) {
  const canvas = document.createElement("canvas");

  if (degrees === 90 || degrees === 270) {
    canvas.width = image.height;
    canvas.height = image.width;
  } else {
    canvas.width = image.width;
    canvas.height = image.height;
  }

  const ctx = canvas.getContext("2d");

  ctx.translate(
    canvas.width / 2,
    canvas.height / 2
  );

  ctx.rotate((degrees * Math.PI) / 180);

  ctx.drawImage(
    image,
    -image.width / 2,
    -image.height / 2
  );

  return canvas;
}

// ============================================================
// IMAGE CROPPING
// ============================================================

function cropNormalized(source, region) {
  const x = Math.round(source.width * region.x);
  const y = Math.round(source.height * region.y);

  const width = Math.round(
    source.width * region.width
  );

  const height = Math.round(
    source.height * region.height
  );

  const canvas = document.createElement("canvas");

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");

  ctx.drawImage(
    source,
    x,
    y,
    width,
    height,
    0,
    0,
    width,
    height
  );

  return canvas;
}

// ============================================================
// SPLIT RESULT COLUMN
// ============================================================

function splitResultColumn(columnCanvas) {
  const cells = [];

  const rowHeight = columnCanvas.height / 5;

  for (let i = 0; i < 5; i++) {
    /*
     * Slightly shrink each crop vertically.
     *
     * This helps prevent the horizontal table borders from
     * being included in the OCR image.
     */
    const verticalPadding = rowHeight * 0.08;

    const sourceY =
      i * rowHeight + verticalPadding;

    const sourceHeight =
      rowHeight - verticalPadding * 2;

    const cell = document.createElement("canvas");

    cell.width = columnCanvas.width;
    cell.height = sourceHeight;

    const ctx = cell.getContext("2d");

    ctx.drawImage(
      columnCanvas,
      0,
      sourceY,
      columnCanvas.width,
      sourceHeight,
      0,
      0,
      columnCanvas.width,
      sourceHeight
    );

    cells.push(cell);
  }

  return cells;
}

// ============================================================
// OCR SINGLE SOLVE
// ============================================================

async function recognizeSolveCell(cell) {
  /*
   * We try two versions of the cell:
   *
   * 1. Normal grayscale image
   * 2. High-contrast image
   *
   * Handwriting can respond differently to preprocessing,
   * so we keep whichever OCR result produces the strongest
   * valid WCA result.
   */

  const normal = preprocessCell(cell, false);
  const thresholded = preprocessCell(cell, true);

  const results = [];

  for (const processed of [normal, thresholded]) {
    const result = await Tesseract.recognize(
      processed,
      "eng",
      {
        tessedit_pageseg_mode: "7",
        tessedit_char_whitelist:
          "0123456789.DNF+:-= ",
        logger: () => {}
      }
    );

    const text = result?.data?.text || "";
    const parsed = parseWcaResult(text);

    results.push({
      raw: text.trim(),
      parsed,
      confidence: result?.data?.confidence || 0
    });
  }

  /*
   * Prefer a valid parsed result.
   *
   * If both are valid, prefer the one with higher OCR
   * confidence.
   */
  const validResults = results.filter(
    (result) => result.parsed !== null
  );

  if (validResults.length === 0) {
    return {
      raw: "",
      parsed: null,
      confidence: 0
    };
  }

  validResults.sort(
    (a, b) => b.confidence - a.confidence
  );

  return validResults[0];
}

// ============================================================
// IMAGE PREPROCESSING
// ============================================================

function preprocessCell(source, threshold) {
  /*
   * Resize significantly before OCR.
   *
   * The handwritten numbers on a scorecard are relatively
   * small, so giving Tesseract a larger image helps.
   */

  const scale = 3;

  const canvas = document.createElement("canvas");

  canvas.width = source.width * scale;
  canvas.height = source.height * scale;

  const ctx = canvas.getContext("2d");

  ctx.drawImage(
    source,
    0,
    0,
    canvas.width,
    canvas.height
  );

  const imageData = ctx.getImageData(
    0,
    0,
    canvas.width,
    canvas.height
  );

  const data = imageData.data;

  for (let i = 0; i < data.length; i += 4) {
    const gray =
      0.299 * data[i] +
      0.587 * data[i + 1] +
      0.114 * data[i + 2];

    if (threshold) {
      /*
       * Simple binary threshold.
       *
       * This makes handwriting darker and the paper lighter.
       */
      const value = gray < 160 ? 0 : 255;

      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    } else {
      data[i] = gray;
      data[i + 1] = gray;
      data[i + 2] = gray;
    }
  }

  ctx.putImageData(imageData, 0, 0);

  return canvas;
}

// ============================================================
// RESIZE CANVAS
// ============================================================

function resizeCanvas(source, maxWidth) {
  if (source.width <= maxWidth) {
    return source;
  }

  const scale = maxWidth / source.width;

  const canvas = document.createElement("canvas");

  canvas.width = maxWidth;
  canvas.height = Math.round(
    source.height * scale
  );

  const ctx = canvas.getContext("2d");

  ctx.drawImage(
    source,
    0,
    0,
    canvas.width,
    canvas.height
  );

  return canvas;
}

// ============================================================
// WCA RESULT PARSER
// ============================================================

function parseWcaResult(text) {
  if (!text) {
    return null;
  }

  let normalized = text
    .toUpperCase()
    .replace(/[\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  /*
   * Common OCR mistakes.
   */
  normalized = normalized
    .replace(/[Oo]/g, "0")
    .replace(/[Il|]/g, "1")
    .replace(/S/g, "5");

  /*
   * DNF
   */
  if (/\bDNF\b/.test(normalized)) {
    return {
      type: "DNF",
      value: Infinity,
      display: "DNF"
    };
  }

  /*
   * Remove obvious non-result characters while preserving
   * digits, decimal points, colon, plus and equals.
   */
  normalized = normalized.replace(
    /[^0-9.+:=\s-]/g,
    ""
  );

  /*
   * Find all possible numeric values.
   *
   * Example:
   *
   * "17.65 + 4 = 21.65"
   *
   * gives:
   *
   * ["17.65", "4", "21.65"]
   */
  const numbers =
    normalized.match(/\d+(?:\.\d+)?/g);

  if (!numbers || numbers.length === 0) {
    return null;
  }

  /*
   * The final number is usually the final recorded result.
   */
  let value = Number(numbers[numbers.length - 1]);

  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }

  /*
   * If OCR read a simple time like:
   *
   * 5.169
   *
   * this works directly.
   *
   * If OCR read:
   *
   * 5.169 + 2
   *
   * the final number is 2, which would be wrong.
   *
   * Detect that situation and use the first number + 2.
   */
  if (
    numbers.length >= 2 &&
    /\+/.test(normalized) &&
    !normalized.includes("=")
  ) {
    const base = Number(numbers[0]);

    if (Number.isFinite(base)) {
      value = base + 2;
    }
  }

  /*
   * WCA results are normally represented to hundredths
   * for the displayed result.
   */
  return {
    type: "TIME",
    value,
    display: value.toFixed(2)
  };
}

// ============================================================
// OCR TIME INPUTS
// ============================================================

function populateOcrTimes(times) {
  ocrTimesGrid.innerHTML = "";

  times.forEach((time, index) => {
    const wrapper = document.createElement("div");

    wrapper.className = "time-input-group";

    const label = document.createElement("label");

    label.textContent = `Solve ${index + 1}`;
    label.setAttribute(
      "for",
      `ocrTime${index + 1}`
    );

    const input = document.createElement("input");

    input.type = "text";
    input.className = "time-input";
    input.id = `ocrTime${index + 1}`;
    input.value = time;
    input.autocomplete = "off";

    wrapper.appendChild(label);
    wrapper.appendChild(input);

    ocrTimesGrid.appendChild(wrapper);
  });
}

// ============================================================
// MANUAL CALCULATION
// ============================================================

calculateManualButton.addEventListener(
  "click",
  () => {
    clearError();

    const inputs = Array.from(
      document.querySelectorAll(
        "#manualTimesGrid .time-input"
      )
    );

    const values = inputs.map(
      (input) => input.value.trim()
    );

    calculateAndDisplay(values);
  }
);

// ============================================================
// OCR CALCULATION
// ============================================================

calculateOcrButton.addEventListener(
  "click",
  () => {
    clearError();

    const inputs = Array.from(
      document.querySelectorAll(
        "#ocrTimesGrid .time-input"
      )
    );

    const values = inputs.map(
      (input) => input.value.trim()
    );

    calculateAndDisplay(values);
  }
);

// ============================================================
// CALCULATION
// ============================================================

function calculateAndDisplay(values) {
  const solves = values.map(parseSolve);

  const validation = validateSolves(solves);

  if (!validation.valid) {
    showError(validation.message);
    return;
  }

  const result = calculateAo5(solves);

  displayResult(result);
}

// ============================================================
// VALIDATION
// ============================================================

function validateSolves(solves) {
  if (solves.length !== 5) {
    return {
      valid: false,
      message:
        "An Average of 5 requires exactly five solves."
    };
  }

  if (solves.some((solve) => solve === null)) {
    return {
      valid: false,
      message:
        "One or more solve times are invalid. Use values such as 5.169, +2, or DNF."
    };
  }

  return {
    valid: true
  };
}

// ============================================================
// AO5
// ============================================================

function calculateAo5(solves) {
  const dnfCount = solves.filter(
    (solve) => solve.type === "DNF"
  ).length;

  /*
   * Two or more DNFs means the average is DNF.
   */
  if (dnfCount >= 2) {
    return {
      average: Infinity,
      best: getBestSolve(solves),
      worst: getWorstSolve(solves),
      included: [],
      dnf: true
    };
  }

  /*
   * Sort by actual numerical result.
   *
   * DNF has Infinity as its value, so it naturally becomes
   * the worst result.
   */
  const sorted = [...solves].sort(
    (a, b) => a.value - b.value
  );

  const best = sorted[0];
  const worst = sorted[sorted.length - 1];

  /*
   * Drop exactly one best and one worst.
   *
   * slice() correctly handles duplicate times because we're
   * removing positions rather than filtering by value.
   */
  const included = sorted.slice(1, -1);

  const total = included.reduce(
    (sum, solve) => sum + solve.value,
    0
  );

  const average = total / 3;

  return {
    average,
    best,
    worst,
    included,
    dnf: false
  };
}

function getBestSolve(solves) {
  return solves.reduce((best, solve) =>
    solve.value < best.value
      ? solve
      : best
  );
}

function getWorstSolve(solves) {
  return solves.reduce((worst, solve) =>
    solve.value > worst.value
      ? solve
      : worst
  );
}

// ============================================================
// DISPLAY RESULTS
// ============================================================

function displayResult(result) {
  resultCard.classList.remove("hidden");

  bestResult.textContent =
    result.best.display;

  worstResult.textContent =
    result.worst.display;

  if (result.dnf) {
    averageResult.textContent = "DNF";

    calculationExplanation.textContent =
      "The average is DNF because two or more solves were DNF.";
  } else {
    averageResult.textContent =
      result.average.toFixed(2);

    const includedTimes = result.included
      .map((solve) => solve.display)
      .join(", ");

    calculationExplanation.textContent =
      `Dropped the best (${result.best.display}) ` +
      `and worst (${result.worst.display}) results. ` +
      `Averaged: ${includedTimes}.`;
  }

  resultCard.scrollIntoView({
    behavior: "smooth",
    block: "center"
  });
}

function hideResult() {
  resultCard.classList.add("hidden");
}

// ============================================================
// OCR STATUS
// ============================================================

function setOcrLoading(isLoading) {
  if (isLoading) {
    ocrStatus.classList.remove("hidden");

    scanButton.disabled = true;
    scanButton.textContent = "Scanning...";
  } else {
    ocrStatus.classList.add("hidden");

    scanButton.disabled = !selectedImage;
    scanButton.textContent = "Scan Scorecard";
  }
}

function updateOcrStatus(title, message) {
  ocrStatusTitle.textContent = title;
  ocrStatusMessage.textContent = message;
}

// ============================================================
// ERROR HANDLING
// ============================================================

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.classList.remove("hidden");
}

function clearError() {
  errorMessage.textContent = "";
  errorMessage.classList.add("hidden");
}

// ============================================================
// RESET
// ============================================================

resetButton.addEventListener(
  "click",
  resetApplication
);

function resetApplication() {
  clearError();
  hideResult();
  clearSelectedImage();

  document
    .querySelectorAll(
      "#manualTimesGrid .time-input"
    )
    .forEach((input) => {
      input.value = "";
    });

  ocrTimesGrid.innerHTML = "";

  ocrText.textContent = "";

  ocrTextContainer.classList.add(
    "hidden"
  );

  ocrResultsContainer.classList.add(
    "hidden"
  );

  window.scrollTo({
    top: 0,
    behavior: "smooth"
  });
}

// ============================================================
// KEYBOARD SUPPORT
// ============================================================

document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Enter") {
      return;
    }

    if (
      event.target.closest(
        "#manualTimesGrid"
      )
    ) {
      calculateManualButton.click();
    }
  }
);