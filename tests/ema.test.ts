import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ema, emaUpdate, replayObserver, type OracleConfig, type PoolSnapshot, type PriceBounds } from "../src/index.js";
import { RUNS, WAD, closes, config, expectCode, snap, spotOf, steps, toSnapshots } from "./helpers.js";

function fold(c: OracleConfig, snapshots: readonly PoolSnapshot[]) {
  return replayObserver(c, snapshots.map((snapshot) => ({ type: "Snapshot" as const, snapshot })));
}

/** Reference: seed with the first close, then one step per later completed block with that block's close and the gap to the next block (or H). */
function referenceEma(c: OracleConfig, snapshots: readonly PoolSnapshot[], h: bigint, i: number, j: number): PriceBounds {
  const blocks = [...closes(snapshots.filter((s) => s.height < h)).values()].sort((a, b) => (a.height < b.height ? -1 : 1));
  const cap = (p: PriceBounds): PriceBounds => (c.emaPriceCap === null ? p : { down: p.down < c.emaPriceCap ? p.down : c.emaPriceCap, up: p.up < c.emaPriceCap ? p.up : c.emaPriceCap });
  let e = cap(spotOf(blocks[0]!, i, j));
  for (let k = 1; k < blocks.length; k++) {
    const next = k + 1 < blocks.length ? blocks[k + 1]!.height : h;
    e = emaUpdate(e, spotOf(blocks[k]!, i, j), next - blocks[k]!.height, c.emaHalfLife, c.emaPriceCap);
  }
  return e;
}

describe("EMA (half-life in clock units, once per completed interval)", () => {
  it("equals the reference fold: one update per completed block, using that block's last price", () => {
    fc.assert(
      fc.property(steps(), fc.integer({ min: 0, max: 30 }), fc.bigInt({ min: 1n, max: 50n }), fc.boolean(), (xs, extra, hl, capped) => {
        const c = config({ emaHalfLife: hl, emaPriceCap: capped ? WAD + WAD / 100n : null });
        const snaps = toSnapshots(xs);
        const h = snaps.at(-1)!.height + BigInt(extra);
        if (h <= snaps[0]!.height) return;
        const state = fold(c, snaps);
        for (const [i, j] of [[0, 1], [2, 0]] as const) expect(ema(state, c, h, i, j)).toEqual(referenceEma(c, snaps, h, i, j));
      }),
      { numRuns: RUNS },
    );
  });

  it("tracks the floating-point EMA 2^(−Δ/h) to 1e-12 relative", () => {
    const c = config({ emaHalfLife: 7n });
    const prices = [0n, 1n, 3n, 2n, 5n, 4n, 4n, 9n];
    const snaps = prices.map((k, n) => snap(100n + BigInt(n) * 3n, [WAD * (100n + k * 7n), WAD * 100n, WAD * 100n]));
    const state = fold(c, snaps);
    const h = 130n;
    let f = Number(spotOf(snaps[0]!, 0, 1).down);
    snaps.slice(1).forEach((s, n) => {
      const next = n + 2 < snaps.length ? snaps[n + 2]!.height : h;
      const a = 2 ** (-Number(next - s.height) / 7);
      f = f * a + Number(spotOf(s, 0, 1).down) * (1 - a);
    });
    const got = ema(state, c, h, 0, 1);
    expect(Math.abs(Number(got.down) - f) / f < 1e-12).toBe(true);
  });

  it("after a price step held for exactly one half-life, the EMA is halfway", () => {
    const c = config({ emaHalfLife: 10n });
    const lo = snap(100n, [WAD * 200n, WAD * 100n, WAD * 100n]);
    const hi = snap(101n, [WAD * 100n, WAD * 100n, WAD * 100n]);
    const state = fold(c, [lo, hi]);
    const p0 = spotOf(lo, 0, 1);
    const p1 = spotOf(hi, 0, 1);
    const got = ema(state, c, 111n, 0, 1);
    expect(got.down).toBe((p0.down + p1.down) / 2n);
    expect(got.up).toBe((p0.up + p1.up + 1n) / 2n);
  });

  it("caps each price before it enters", () => {
    const cap = WAD + 1n;
    const c = config({ emaPriceCap: cap });
    const state = fold(c, [snap(10n, [WAD * 100n, WAD * 400n, WAD * 100n]), snap(20n, [WAD * 100n, WAD * 400n, WAD * 100n])]);
    expect(ema(state, c, 40n, 0, 1)).toEqual({ down: cap, up: cap });
  });

  it("needs a completed block", () => {
    const c = config();
    const state = fold(c, [snap(10n, [WAD, WAD, WAD])]);
    expectCode(() => ema(state, c, 10n, 0, 1), "NO_DATA");
    expect(ema(state, c, 11n, 0, 1)).toEqual({ down: WAD, up: WAD });
  });
});
