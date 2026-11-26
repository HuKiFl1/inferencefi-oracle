import { EXP_SCALE } from "./constants.js";
import { OracleError } from "./errors.js";

// Every helper here takes non-negative operands and a positive divisor.
// Callers pick the rounding direction explicitly; see SPEC.md §7.

export function divUp(a: bigint, b: bigint): bigint {
  return a === 0n ? 0n : (a - 1n) / b + 1n;
}

export function mulDivDown(a: bigint, b: bigint, c: bigint): bigint {
  return (a * b) / c;
}

export function mulDivUp(a: bigint, b: bigint, c: bigint): bigint {
  return divUp(a * b, c);
}

/** ⌈a / 2^k⌉. */
export function shiftUp(a: bigint, k: bigint): bigint {
  return a === 0n ? 0n : ((a - 1n) >> k) + 1n;
}

/** ⌊√a⌋ by Newton's method from above. */
export function isqrt(a: bigint): bigint {
  if (a < 0n) throw new OracleError("INVALID_QUERY", "isqrt of a negative number");
  if (a < 2n) return a;
  let x = 1n << (BigInt(a.toString(2).length + 1) >> 1n);
  for (;;) {
    const y = (x + a / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export function at<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new OracleError("INVALID_QUERY", `index ${index} out of range`);
  return value;
}

/** A closed interval [lo, hi] of integers that contains an exact real value. */
export interface Bracket {
  readonly lo: bigint;
  readonly hi: bigint;
}

/**
 * ln 2 · EXP_SCALE, bracketed. ln 2 = Σ_{k≥1} 1/(k·2^k) is summed at 1e40 with
 * every term floored (each loses < 1 unit). The tail beyond k = 140 is below
 * 1e40/2^140 < 1 unit, so the true value lies in [Σ, Σ + 141].
 */
function ln2Bracket(): Bracket {
  const p = 10n ** 40n;
  const terms = 140n;
  let lo = 0n;
  for (let k = 1n; k <= terms; k++) lo += p / (k * (1n << k));
  const hi = lo + terms + 1n;
  const s = p / EXP_SCALE;
  return { lo: lo / s, hi: divUp(hi, s) };
}

export const LN2: Bracket = Object.freeze(ln2Bracket());

const EXP_TERMS = 48n;

/**
 * e^y · EXP_SCALE for 0 ≤ y < EXP_SCALE (y is a fraction scaled by EXP_SCALE),
 * bracketed. The Taylor series has only positive terms: flooring every term
 * gives a lower bound, ceiling every term gives an upper bound. After 48
 * terms (y < 1) the remainder is at most twice the last term, which is added
 * to the upper bound.
 */
export function expBracket(y: bigint): Bracket {
  if (y < 0n || y >= EXP_SCALE) throw new OracleError("INVALID_QUERY", "expBracket: y outside [0, 1)");
  let tLo = EXP_SCALE;
  let tHi = EXP_SCALE;
  let lo = EXP_SCALE;
  let hi = EXP_SCALE;
  for (let k = 1n; k <= EXP_TERMS; k++) {
    tLo = (tLo * y) / (k * EXP_SCALE);
    tHi = divUp(tHi * y, k * EXP_SCALE);
    lo += tLo;
    hi += tHi;
  }
  return { lo, hi: hi + 2n * tHi + 1n };
}

/**
 * Decay factor α = 2^(−Δ/h) · EXP_SCALE, bracketed: αLo ≤ α ≤ αHi, where h
 * is the EMA half-life. Δ = q·h + r with 0 ≤ r < h, so
 * α = 2^(−q) · e^(−r·ln2/h) and r·ln2/h < ln 2 < 1.
 */
export function decayBracket(delta: bigint, halfLife: bigint): Bracket {
  if (delta < 0n || halfLife < 1n) throw new OracleError("INVALID_QUERY", "decayBracket: need delta >= 0 and halfLife >= 1");
  const q = delta / halfLife;
  const r = delta % halfLife;
  if (r === 0n) return { lo: EXP_SCALE >> q, hi: shiftUp(EXP_SCALE, q) };
  const yLo = (r * LN2.lo) / halfLife;
  const yHi = divUp(r * LN2.hi, halfLife);
  const square = EXP_SCALE * EXP_SCALE;
  // e^(−y) is decreasing in y: the lower bound uses the largest y and the largest e^y.
  const eNegLo = square / expBracket(yHi).hi;
  const eNegHi = min(EXP_SCALE, divUp(square, expBracket(yLo).lo));
  return { lo: eNegLo >> q, hi: shiftUp(eNegHi, q) };
}
