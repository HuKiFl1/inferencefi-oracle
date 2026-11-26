import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dBounds, solveY, spotPriceBounds, toNativePrice } from "../src/index.js";
import { RUNS, T0, WAD, omerWorth, rig } from "./helpers.js";

// The marginal price in spot.ts comes from implicitly differentiating the
// paper's invariant. These tests check it against the swap curve itself,
// with no shared formula: the average exchange rate of a finite swap along
// the level set must converge to the marginal price as the swap shrinks, and
// (the curve being convex) must lie between the marginal prices at the two
// ends of the swap.

const curve = fc.record({
  xp: fc
    .tuple(fc.integer({ min: 2, max: 4 }), fc.bigInt({ min: 10n ** 22n, max: 10n ** 27n }))
    .chain(([n, base]) => fc.array(fc.bigInt({ min: 4n, max: 40n }).map((m) => (base * m) / 8n), { minLength: n, maxLength: n })),
  a: fc.bigInt({ min: 1n, max: 2_000n }),
});

/** Moves dx of coin i in along the level set of D = ⌈D*⌉; returns the new balances and the j paid out. */
function along(xp: readonly bigint[], a: bigint, i: number, j: number, dx: bigint): { post: bigint[]; dy: bigint } {
  const d = dBounds(xp, a).up;
  const moved = xp.map((x, k) => (k === i ? x + dx : x));
  const y = solveY(moved, a, d, j);
  return { post: moved.map((x, k) => (k === j ? y : x)), dy: xp[j]! - y };
}

describe("marginal price vs the swap curve", () => {
  it("mean-value bound: the average rate of a swap lies between the marginal prices at its ends", () => {
    fc.assert(
      fc.property(curve, fc.nat(), fc.integer({ min: 4, max: 12 }), ({ xp, a }, k, shift) => {
        const n = xp.length;
        const i = k % n;
        const j = (i + 1) % n;
        const dx = xp[i]! >> BigInt(shift);
        const { post, dy } = along(xp, a, i, j, dx);
        const before = spotPriceBounds(xp, a, dBounds(xp, a), i, j);
        const after = spotPriceBounds(post, a, dBounds(post, a), i, j);
        // dy/dx ∈ [p(after), p(before)], up to a few units of y: y is an integer and
        // the swap keeps ⌈D*⌉ rather than D*, which only lowers dy.
        expect(dy * WAD <= before.up * dx).toBe(true);
        expect((dy + 8n) * WAD >= after.down * dx).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("convergence: the error of the finite-difference rate shrinks with the swap", () => {
    fc.assert(
      fc.property(curve, fc.nat(), ({ xp, a }, k) => {
        const n = xp.length;
        const i = k % n;
        const j = (i + 1 + (k % (n - 1))) % n;
        const p = spotPriceBounds(xp, a, dBounds(xp, a), i, j);
        const mid = Number(p.down + p.up) / 2 / 1e18;
        const errors = [6, 12, 18].map((shift) => {
          const dx = xp[i]! >> BigInt(shift);
          const { dy } = along(xp, a, i, j, dx);
          return Math.abs(Number(dy) / Number(dx) - mid);
        });
        expect(errors[1]!).toBeLessThanOrEqual(errors[0]! + 1e-9);
        expect(errors[2]!).toBeLessThan(1e-4 * mid + 1e-9);
      }),
      { numRuns: RUNS },
    );
  });

  it("on the reference pool, a fee-free tiny swap pays the native marginal price p·rate_i/rate_j", () => {
    const { pool, rates } = rig(3, 1_000_000n, { baseFee: 0n });
    pool.swap("skew", 0, 1, omerWorth(0, 300_000n), T0 + 1n);
    const xp = pool.balances.map((b, k) => (b * rates[k]!) / WAD);
    const native = toNativePrice(spotPriceBounds(xp, pool.config.A, dBounds(xp, pool.config.A), 0, 1), rates[0]!, rates[1]!);
    const dx = omerWorth(0, 1n);
    const q = pool.quote(0, 1, dx, T0 + 2n);
    const rate = (Number(q.dy) / Number(dx)) * 1e18;
    expect(Math.abs(rate - Number(native.down)) / Number(native.down)).toBeLessThan(1e-5);
  });
});
