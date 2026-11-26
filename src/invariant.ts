import { MAX_COINS, MIN_COINS, WAD } from "./constants.js";
import { OracleError } from "./errors.js";
import { at, divUp, mulDivDown } from "./fixed.js";

// The StableSwap invariant as stated in the StableSwap paper (Egorov, 2019),
// for n coins with normalized balances x_k and amplification A:
//
//   A·nⁿ·Σx + D = A·D·nⁿ + D^(n+1) / (nⁿ·Πx)
//
// A is the paper's amplification coefficient, an integer >= 1 here. Everything
// below is derived from that equation alone.

/** OMER-normalized balances x_k = ⌊balance_k·rate_k / 1e18⌋ (rounded down, against the holder). */
export function xpOf(balances: readonly bigint[], rates: readonly bigint[]): bigint[] {
  return balances.map((b, k) => mulDivDown(b, at(rates, k), WAD));
}

/**
 * F(x, D) = A·nⁿ·Σx + D − A·D·nⁿ − D^(n+1)/(nⁿ·Πx), multiplied by nⁿ·Πx > 0
 * so it is an exact integer with the sign of F:
 *
 *   G(D) = (A·nⁿ·Σx + D − A·nⁿ·D)·nⁿ·Πx − D^(n+1)
 *
 * F is increasing in every x_k and, for A >= 1, strictly decreasing in D:
 * G'(D) = (1 − A·nⁿ)·nⁿ·Πx − (n+1)·Dⁿ < 0. G(0) > 0 and G(Σx) <= 0 (AM-GM),
 * so the real root D* is unique and lies in (0, Σx]. G is concave in D.
 */
export function invariantResidual(xp: readonly bigint[], d: bigint, a: bigint): bigint {
  const n = BigInt(xp.length);
  const nn = n ** n;
  let s = 0n;
  let p = 1n;
  for (const x of xp) {
    s += x;
    p *= x;
  }
  return (a * nn * s + d - a * nn * d) * nn * p - d ** (n + 1n);
}

/** ⌊D*⌋ and ⌈D*⌉ of the real invariant; down = up exactly when D* is an integer. */
export interface DBounds {
  readonly down: bigint;
  readonly up: bigint;
}

const NEWTON_LIMIT = 256;

/**
 * Exact integer bracket of D*. Newton's method on G from D = Σx: G is
 * decreasing and concave, so each tangent crosses zero at or to the right of
 * the root, and rounding that crossing up keeps every iterate >= D*. The
 * iteration stops when a step would be below one unit; then D* is in
 * (D − 1, D]. Bisection on the sign of G takes over if Newton has not
 * finished in 256 steps (it does in a handful for any practical pool).
 *
 * Preconditions (INVALID_SNAPSHOT): 2 <= n <= 4, every x > 0, A >= 1.
 */
export function dBounds(xp: readonly bigint[], a: bigint): DBounds {
  const n = BigInt(xp.length);
  if (xp.length < MIN_COINS || xp.length > MAX_COINS) throw new OracleError("INVALID_SNAPSHOT", `need ${MIN_COINS}..${MAX_COINS} balances`);
  if (a < 1n) throw new OracleError("INVALID_SNAPSHOT", "A must be >= 1");
  let s = 0n;
  let p = 1n;
  for (const x of xp) {
    if (x <= 0n) throw new OracleError("INVALID_SNAPSHOT", "dBounds needs every normalized balance > 0");
    s += x;
    p *= x;
  }
  const nn = n ** n;
  const g = (d: bigint): bigint => invariantResidual(xp, d, a);
  const slope = (d: bigint): bigint => (a * nn - 1n) * nn * p + (n + 1n) * d ** n; // −G'(D) > 0
  let d = s;
  let gd = g(d);
  for (let k = 0; k < NEWTON_LIMIT && gd < 0n; k++) {
    const step = -gd / slope(d);
    if (step === 0n) break;
    d -= step;
    gd = g(d);
  }
  if (gd === 0n) return { down: d, up: d };
  if (gd < 0n && g(d - 1n) >= 0n) return g(d - 1n) === 0n ? { down: d - 1n, up: d - 1n } : { down: d - 1n, up: d };
  // Fallback: bisection with g(lo) >= 0 > g(hi).
  let lo = 0n;
  let hi = s;
  if (g(hi) === 0n) return { down: hi, up: hi };
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (g(mid) >= 0n) lo = mid;
    else hi = mid;
  }
  return g(lo) === 0n ? { down: lo, up: lo } : { down: lo, up: hi };
}

/** Share price D·1e18/supply, bracketed: ⌊D*⌋ rounded down, ⌈D*⌉ rounded up. */
export function sharePriceBounds(d: DBounds, supply: bigint): { readonly down: bigint; readonly up: bigint } {
  if (supply <= 0n) throw new OracleError("UNPRICEABLE", "share price needs supply > 0");
  return { down: mulDivDown(d.down, WAD, supply), up: divUp(d.up * WAD, supply) };
}
