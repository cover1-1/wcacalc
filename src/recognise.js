/**
 * Tesseract worker management.
 *
 * The old code called `Tesseract.recognize()` once per cell, and once per
 * orientation guess, so a single scan started nine fresh engines and
 * re-downloaded the language model each time. One worker is created lazily and
 * reused for every cell and every scan.
 */

let enginePromise = null;
let progressHandler = () => {};

const PARAMETERS = {
  tessedit_pageseg_mode: "7", // single text line
  tessedit_char_whitelist: "0123456789.,:+DNF",
  preserve_interword_spaces: "0",
};

export function tesseractAvailable() {
  return typeof globalThis.Tesseract !== "undefined";
}

export function setProgressHandler(handler) {
  progressHandler = typeof handler === "function" ? handler : () => {};
}

/** Create (once) and return the shared worker. */
export async function getEngine() {
  if (!tesseractAvailable()) {
    throw new Error("Tesseract.js did not load. Check your connection and reload the page.");
  }
  if (!enginePromise) {
    enginePromise = (async () => {
      const worker = await globalThis.Tesseract.createWorker("eng", 1, {
        logger: (event) => {
          if (event?.status) {
            progressHandler({
              status: event.status,
              progress: typeof event.progress === "number" ? event.progress : 0,
            });
          }
        },
      });
      await worker.setParameters(PARAMETERS);
      return worker;
    })().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

export async function disposeEngine() {
  if (!enginePromise) return;
  const pending = enginePromise;
  enginePromise = null;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // Nothing useful to do if the worker never started.
  }
}

/**
 * Recognise one cell. Returns the best reading plus its confidence (0–1).
 * `variants` lets the caller try a second preprocessing pass only when the
 * first is weak, which keeps the normal scan fast.
 */
export async function recogniseCell(engine, variants) {
  const attempts = [];
  for (const variant of variants) {
    const { data } = await engine.recognize(variant.canvas);
    const text = (data?.text ?? "").replace(/\s+/g, " ").trim();
    const confidence = Math.max(0, Math.min(1, (data?.confidence ?? 0) / 100));
    attempts.push({ ...variant, text, confidence });
    if (text && confidence >= 0.55) break;
  }
  const best = attempts.reduce(
    (winner, attempt) => (attempt.confidence > winner.confidence || (!winner.text && attempt.text) ? attempt : winner),
    attempts[0],
  );
  return {
    text: best?.text ?? "",
    confidence: best?.confidence ?? 0,
    variant: best?.name ?? "",
    attempts,
  };
}
