/**
 * WCA time parsing, formatting and average maths.
 *
 * Everything internal is an integer number of centiseconds (cs). A solve is
 * `{ cs, dnf, plusTwo }` where `cs` already includes any +2 penalty, so the
 * average maths never has to care about penalties. `dnf` solves carry cs = 0
 * and are sorted last.
 *
 * No DOM access in this file: it is imported by the page and by the tests.
 */

export const DNF = Object.freeze({ cs: 0, dnf: true, plusTwo: false });

/** WCA scorecard fields hold at most 5 results (extra attempts live elsewhere). */
export const SOLVE_COUNT = 5;

const TWO_DIGITS = 100;
const MINUTE = 6000;

/**
 * Parse a single hand-written or typed result.
 *
 * Handwriting OCR rarely returns a clean `ss.cc`, so this returns every
 * plausible reading plus a note about which assumption was made:
 *
 *   "6.85"        -> 6.85
 *   "685"         -> 6.85   (decimal point missed by OCR / pen)
 *   "1234"        -> 12.34
 *   "12345"       -> 1:23.45
 *   "1,23.45"     -> 1:23.45 (comma used as a separator)
 *   "6:85"        -> 6.85   (colon where a point was meant)
 *   "6.8"         -> 6.80
 *   "12.34+2"     -> 14.34 with the penalty already applied
 *   "DNF"         -> did not finish
 *   "DNF(6.85)"   -> DNF, with 6.85 kept as the raw attempt
 *
 * Returns `{ ok: true, solve, text, confidence, notes }` or
 * `{ ok: false, text, notes }`. `text` is the normalised result string.
 */
export function parseSolve(input) {
  const raw = String(input ?? "").trim();
  const notes = [];
  if (!raw) return { ok: false, text: "", notes: ["empty"] };

  let compact = raw
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[，]/g, ",")
    .replace(/[。｡]/g, ".")
    .replace(/[–—−]/g, "-");

  // DNF / DNS, optionally with the raw time in brackets: DNF(6.85), DNF (6.85)
  const dnfMatch = compact.match(/^(D\s*N\s*[FS])\s*(?:\(([^)]*)\))?$/);
  if (dnfMatch) {
    const kind = dnfMatch[1].replace(/\s/g, "");
    const inner = dnfMatch[2] ? parseSolve(dnfMatch[2]) : null;
    return {
      ok: true,
      solve: { cs: inner?.ok ? inner.solve.cs : 0, dnf: true, plusTwo: false },
      text: inner?.ok ? `${kind}(${inner.text})` : kind,
      confidence: 0.95,
      notes: kind === "DNS" ? ["did not start"] : ["did not finish"],
    };
  }

  let plusTwo = false;
  if (/(?:\+2|2\+)$/.test(compact)) {
    plusTwo = true;
    compact = compact.replace(/(?:\+2|2\+)$/, "");
  }

  // A cell with no digits at all is not a time; without this guard "abc"
  // collapses to "5" through the letter lookalikes below.
  if (!/\d/.test(compact)) {
    return { ok: false, text: compact, notes: ["no digits"] };
  }

  // Common OCR confusions. Only digits, separators and a trailing penalty can
  // survive, so replacing lookalikes here cannot corrupt a valid time.
  const normalised = compact
    .replace(/[OQ]/g, "0")
    .replace(/[IL|!]/g, "1")
    .replace(/[SZ]/g, "5")
    .replace(/[BG]/g, "6")
    .replace(/[^0-9.:,+]/g, "");

  const candidates = buildCandidates(normalised, notes);
  if (!candidates.length) {
    return { ok: false, text: normalised, notes: notes.concat("not a time") };
  }

  const best = candidates.sort((a, b) => b.confidence - a.confidence || a.edits - b.edits)[0];
  const cs = best.cs + (plusTwo ? 200 : 0);
  notes.push(...best.notes);

  return {
    ok: true,
    solve: { cs, dnf: false, plusTwo },
    text: formatSolve({ cs, dnf: false, plusTwo }),
    confidence: Math.max(0.2, best.confidence - (plusTwo ? 0.05 : 0)),
    notes,
  };
}

/**
 * Every reading of a normalised string that forms a legal WCA time.
 * Longer, more literal readings score higher.
 */
function buildCandidates(normalised, notes) {
  let text = normalised;
  // A lone comma is a decimal comma ("6,85"); with a point present it is a
  // separator ("1,23.45").
  if (text.includes(",") && !/[.:]/.test(text)) text = text.replace(",", ".");
  if (!text) return [];
  const out = [];
  const add = (cs, confidence, edits, note) => {
    if (!Number.isFinite(cs) || cs < 0) return;
    if (cs > 60 * 60 * 100) return; // an hour is not a 3x3 result
    out.push({ cs, confidence, edits, notes: note ? [note] : [] });
  };

  const exact = text.match(/^(\d{1,2}):(\d{2})\.(\d{1,3})$/);
  if (exact) {
    add(compose(+exact[1], +exact[2], exact[3]), 0.97, 0);
  }

  const minutesSecondsCs = text.match(/^(\d{1,2}):(\d{2})$/);
  if (minutesSecondsCs) {
    // "6:85" is far more likely a decimal point than 6 min 85 s.
    if (+minutesSecondsCs[2] <= 59) {
      add(compose(+minutesSecondsCs[1], +minutesSecondsCs[2], ""), 0.9, 1, "read as minutes:seconds");
    }
    if (+minutesSecondsCs[2] > 59) {
      add(compose(0, +minutesSecondsCs[1], minutesSecondsCs[2]), 0.55, 2, "read as seconds.hundredths");
    }
  }

  const plain = text.match(/^(\d{1,2})\.(\d{1,3})$/);
  if (plain) {
    if (+plain[1] <= 59) add(compose(0, +plain[1], plain[2]), 0.95, 0);
  }

  // No separator at all: the decimal point was missed.
  const digits = text.match(/^(\d+)$/);
  if (digits) {
    const d = digits[1];
    if (d.length === 1) add(compose(0, +d, ""), 0.4, 2, "single digit, read as seconds");
    if (d.length === 2) {
      if (+d <= 59) add(compose(0, +d, ""), 0.6, 1, "read as seconds");
      else add(compose(0, Math.floor(+d / 10), d.slice(-1)), 0.25, 3, "seconds above 59, decimal assumed");
    }
    if (d.length === 3) add(compose(0, +d.slice(0, 1), d.slice(1)), 0.7, 1, "decimal point assumed before the last two digits");
    if (d.length === 4) add(compose(0, +d.slice(0, 2), d.slice(2)), 0.75, 1, "decimal point assumed before the last two digits");
    if (d.length === 5) add(compose(+d.slice(0, 1), +d.slice(1, 3), d.slice(3)), 0.7, 1, "read as minutes:seconds.hundredths");
    if (d.length === 6) add(compose(+d.slice(0, 2), +d.slice(2, 4), d.slice(4)), 0.65, 1, "read as minutes:seconds.hundredths");
  }

  // Two separators: "1.23.45", "1:23.45", "1.23:45" — treat one as a colon.
  const twoSep = text.match(/^(\d{1,2})[.:,](\d{1,2})[.:,](\d{1,3})$/);
  if (twoSep) {
    add(compose(+twoSep[1], +twoSep[2], twoSep[3]), 0.8, 1, "separators normalised");
  }

  return out.filter((candidate, index, all) => {
    if (candidate.cs === 0 && candidate.confidence < 0.5) return false;
    return all.findIndex((other) => other.cs === candidate.cs) === index;
  });
}

function compose(minutes, seconds, fraction) {
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return NaN;
  if (seconds > 59) return NaN;
  if (minutes > 59) return NaN;
  const hundredths = Number((fraction || "0").padEnd(2, "0").slice(0, 2));
  return (minutes * 60 + seconds) * 100 + hundredths;
}

/** Format centiseconds the way WCA results are written: `6.85`, `1:02.43`. */
export function formatTime(cs) {
  if (!Number.isFinite(cs)) return "DNF";
  const value = Math.max(0, Math.trunc(cs));
  const minutes = Math.floor(value / MINUTE);
  const seconds = Math.floor((value % MINUTE) / TWO_DIGITS);
  const hundredths = value % TWO_DIGITS;
  const tail = `${String(seconds).padStart(minutes ? 2 : 1, "0")}.${String(hundredths).padStart(2, "0")}`;
  return minutes ? `${minutes}:${tail}` : tail;
}

/** Format a single solve, keeping the +2 marker visible. */
export function formatSolve(solve) {
  if (!solve) return "";
  if (solve.dnf) return "DNF";
  return `${formatTime(solve.cs)}${solve.plusTwo ? "+2" : ""}`;
}

/**
 * Average of 5: discard the best and worst, mean the middle three, then
 * truncate to the hundredth (WCA results are truncated, never rounded).
 */
export function averageOf5(solves) {
  return average(solves, 5);
}

/** Mean of 3: no trimming, truncate to the hundredth. */
export function meanOf3(solves) {
  return average(solves, 3);
}

export function average(solves, size = 5) {
  if (!Array.isArray(solves) || solves.length !== size) {
    throw new Error(`expected ${size} solves, received ${solves?.length ?? 0}`);
  }

  const ordered = [...solves]
    .map((solve, index) => ({ solve, index }))
    .sort((a, b) => {
      if (a.solve.dnf !== b.solve.dnf) return a.solve.dnf ? 1 : -1;
      return a.solve.cs - b.solve.cs;
    })
    .map((entry) => entry.solve);

  const trim = size === 5 ? 1 : 0;
  const counted = ordered.slice(trim, size - trim);
  const trimmed = [...ordered.slice(0, trim), ...ordered.slice(size - trim)];
  const dnf = counted.some((solve) => solve.dnf);

  let cs = null;
  if (!dnf) {
    cs = Math.floor(counted.reduce((total, solve) => total + solve.cs, 0) / counted.length);
  }

  return {
    size,
    cs,
    dnf,
    label: dnf ? "DNF" : formatTime(cs),
    counted,
    trimmed,
    best: ordered[0],
    worst: ordered[ordered.length - 1],
    didNotFinish: ordered.filter((solve) => solve.dnf).length,
  };
}

/**
 * Turn a list of raw input strings into solves. Keeps blanks as `null` so the
 * UI can point at the empty cell instead of silently shifting results.
 */
export function parseInputs(values) {
  return values.map((value) => {
    const parsed = parseSolve(value);
    return { input: String(value ?? ""), ...parsed };
  });
}
