import { MAX_COINS, WAD } from "./constants.js";
import { OracleError } from "./errors.js";
import { at, divUp, max, min } from "./fixed.js";
import type { DBounds } from "./invariant.js";

/** An exact real value v bracketed in fixed point: down ≤ v·1e18 ≤ up. */
export interface PriceBounds {
  readonly down: bigint;
  readonly up: bigint;
}

/**
 * Index of the ordered pair (i, j), i ≠ j, in per-pair arrays of length n(n−1).
 * Pairs are ordered by i, then j: (0,1), (0,2), …, (1,0), (1,2), …
 */
export function pairIndex(n: number, i: number, j: number): number {
  if (n > MAX_COINS || !Number.isInteger(i) || !Number.isInteger(j) || i === j || i < 0 || j < 0 || i >= n || j >= n) {
    throw new OracleError("INVALID_QUERY", `pair (${i}, ${j}) must be two distinct coin indices below ${n}`);
  }
  return i * (n - 1) + (j > i ? j - 1 : j);
}

export function pairCount(n: number): number {
  return n * (n - 1);
}

/**
 * Marginal price of coin i in units of coin j at invariant D, in normalized
 * units and without fees: how much x_j the pool gives up per unit of x_i
 * added, in the limit of a small trade along the level set F(x, D) = 0.
 *
 * Implicit differentiation of F(x, D) = A·nⁿ·Σx + D − A·D·nⁿ − D^(n+1)/(nⁿ·Πx)
 * at fixed D gives
 *
 *   ∂F/∂x_k = A·nⁿ + D^(n+1)/(nⁿ·Πx·x_k)
 *   p_ij    = −dx_j/dx_i = (∂F/∂x_i) / (∂F/∂x_j)
 *
 * Multiplying numerator and denominator by nⁿ·Πx·x_i·x_j keeps it in integers:
 *
 *   c    = A·n²ⁿ·Πx,   e = D^(n+1)
 *   p_ij = (c·x_i + e)·x_j / ((c·x_j + e)·x_i)
 *
 * p_ij = 1 for a balanced pool and falls as x_i grows (selling i in).
 */
export function marginalPriceRational(xp: readonly bigint[], a: bigint, d: bigint, i: number, j: number): { num: bigint; den: bigint } {
  const n = BigInt(xp.length);
  pairIndex(xp.length, i, j);
  let p = 1n;
  for (const x of xp) p *= x;
  const c = a * n ** (2n * n) * p;
  const e = d ** (n + 1n);
  const xi = at(xp, i);
  const xj = at(xp, j);
  return { num: (c * xi + e) * xj, den: (c * xj + e) * xi };
}

/**
 * The marginal price at the real invariant D*, bracketed: down ≤ p_ij(D*)·1e18 ≤ up.
 *
 * As a function of e = D^(n+1), p_ij = (c·x_i + e)·x_j / ((c·x_j + e)·x_i) is
 * a ratio of two linear functions, hence monotone in D. So p_ij(D*) lies
 * between its values at ⌊D*⌋ and ⌈D*⌉: down is the floor of the smaller, up
 * the ceiling of the larger.
 */
export function spotPriceBounds(xp: readonly bigint[], a: bigint, d: DBounds, i: number, j: number): PriceBounds {
  const lo = marginalPriceRational(xp, a, d.down, i, j);
  const loDown = (lo.num * WAD) / lo.den;
  const loUp = divUp(lo.num * WAD, lo.den);
  if (d.up === d.down) return { down: loDown, up: loUp };
  const hi = marginalPriceRational(xp, a, d.up, i, j);
  return { down: min(loDown, (hi.num * WAD) / hi.den), up: max(loUp, divUp(hi.num * WAD, hi.den)) };
}

/** Spot bounds for every ordered pair, indexed by `pairIndex`. */
export function allSpotBounds(xp: readonly bigint[], a: bigint, d: DBounds): PriceBounds[] {
  const n = xp.length;
  const out: PriceBounds[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j) out.push(spotPriceBounds(xp, a, d, i, j));
    }
  }
  return out;
}

/**
 * Converts a normalized price of coin i in coin j to native units of j per
 * native unit of i: p·rate_i/rate_j, rounded outward.
 */
export function toNativePrice(price: PriceBounds, rateI: bigint, rateJ: bigint): PriceBounds {
  if (rateI < 1n || rateJ < 1n) throw new OracleError("INVALID_QUERY", "rates must be >= 1");
  return { down: (price.down * rateI) / rateJ, up: divUp(price.up * rateI, rateJ) };
}
