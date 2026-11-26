import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chronological,
  grow,
  initialState,
  ingest,
  marginalPriceRational,
  dBounds,
  replayObserver,
  twap,
  twapRange,
  xpOf,
  type OracleState,
  type PoolSnapshot,
} from "../src/index.js";
import { RUNS, WAD, closes, config, expectCode, governing, snap, spotOf, steps, toSnapshots } from "./helpers.js";

const cfg = config({ cardinality: 1_000 });

function fold(snapshots: readonly PoolSnapshot[], c = cfg): OracleState {
  return replayObserver(c, snapshots.map((snapshot) => ({ type: "Snapshot" as const, snapshot })));
}

describe("cumulative price accumulator", () => {
  it("TWAP over any window is the block-weighted mean of the closing spot price", () => {
    fc.assert(
      fc.property(steps(), fc.nat(), fc.nat(), fc.integer({ min: 0, max: 5 }), fc.nat(), (xs, a, b, extra, pair) => {
        const snaps = toSnapshots(xs);
        const state = fold(snaps);
        const first = snaps[0]!.height;
        const h = snaps.at(-1)!.height + BigInt(extra);
        if (h <= first) return;
        const span = Number(h - first);
        const from = first + BigInt(a % span);
        const to = from + 1n + BigInt(b % Number(h - from));
        const i = pair % 3;
        const j = (i + 1 + (pair % 2)) % 3;
        const c = closes(snaps.filter((s) => s.height < h));
        // Reference: per block t in [from, to), the bracket of the governing close, and the exact rational mean.
        let sumDown = 0n;
        let sumUp = 0n;
        let num = 0n;
        let den = 1n;
        for (let t = from; t < to; t++) {
          const g = governing(c, t)!;
          const p = spotOf(g, i, j);
          sumDown += p.down;
          sumUp += p.up;
          const xp = xpOf(g.balances, g.rates);
          const r = marginalPriceRational(xp, g.A, dBounds(xp, g.A).down, i, j);
          num = num * r.den + r.num * den;
          den *= r.den;
        }
        const w = to - from;
        const got = twapRange(state, cfg, h, i, j, from, to);
        expect(got.down).toBe(sumDown / w);
        expect(got.up).toBe(sumUp === 0n ? 0n : (sumUp - 1n) / w + 1n);
        // The exact mean of the prices at ⌊D*⌋ lies inside the bracket.
        expect(got.down * den * w <= num * WAD && num * WAD <= got.up * den * w).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("is additive: a window's sum equals the sum of its parts", () => {
    fc.assert(
      fc.property(steps(5), fc.integer({ min: 1, max: 30 }), (xs, cut) => {
        const snaps = toSnapshots(xs);
        const state = fold(snaps);
        const first = snaps[0]!.height;
        const h = snaps.at(-1)!.height + 1n;
        const mid = first + BigInt(cut % Number(h - first));
        if (mid === first) return;
        const whole = twapRange(state, cfg, h, 0, 1, first, h);
        const left = twapRange(state, cfg, h, 0, 1, first, mid);
        const right = twapRange(state, cfg, h, 0, 1, mid, h);
        const w = h - first;
        // Floors of the parts can lose at most one unit each against the floor of the whole.
        const lw = mid - first;
        const rw = h - mid;
        expect(left.down * lw + right.down * rw <= whole.down * w + w).toBe(true);
        expect(left.up * lw + right.up * rw + w >= whole.up * w - w).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("a constant pool gives TWAP = spot for every window", () => {
    const s = (h: bigint) => snap(h, [3n * 10n ** 24n, 10n ** 24n, 2n * 10n ** 24n]);
    const state = fold([s(10n), s(13n), s(14n), s(30n)]);
    const p = spotOf(s(10n), 0, 1);
    for (const [from, to] of [[10n, 11n], [10n, 40n], [12n, 29n], [14n, 31n]] as const) {
      expect(twapRange(state, cfg, 40n, 0, 1, from, to)).toEqual(p);
    }
  });

  it("validates windows and coverage", () => {
    const state = fold([snap(10n, [WAD, WAD, WAD]), snap(12n, [WAD, 2n * WAD, WAD])]);
    expectCode(() => twapRange(state, cfg, 20n, 0, 1, 9n, 12n), "OBSERVATION_TOO_OLD");
    expectCode(() => twapRange(state, cfg, 20n, 0, 1, 12n, 12n), "INVALID_QUERY");
    expectCode(() => twapRange(state, cfg, 20n, 0, 1, 12n, 21n), "INVALID_QUERY");
    expectCode(() => twapRange(state, cfg, 11n, 0, 1, 10n, 11n), "HEIGHT_REGRESSION");
    expectCode(() => twap(state, cfg, 20n, 0, 1, 0n), "INVALID_QUERY");
    expectCode(() => twap(state, cfg, 20n, 0, 0), "INVALID_QUERY");
    expectCode(() => twap(initialState(cfg), cfg, 20n, 0, 1), "NO_DATA");
  });

  it("blocks without a price (a coin at zero) make covering windows UNPRICEABLE, and only those", () => {
    const state = fold([snap(10n, [WAD, WAD, WAD]), snap(15n, [WAD, 0n, WAD], { supply: 2n * WAD }), snap(18n, [WAD, WAD, WAD])]);
    expectCode(() => twapRange(state, cfg, 20n, 0, 1, 14n, 16n), "UNPRICEABLE");
    expect(twapRange(state, cfg, 20n, 0, 1, 10n, 15n)).toEqual({ down: WAD, up: WAD });
    expect(twapRange(state, cfg, 20n, 0, 1, 18n, 20n)).toEqual({ down: WAD, up: WAD });
  });
});

describe("ring buffer (Uniswap v3 Oracle.sol semantics)", () => {
  const s = (h: bigint, k: bigint) => snap(h, [WAD * (10n + k), WAD * 10n, WAD * 10n]);

  it("keeps the newest `cardinality` observations and wraps around, oldest first", () => {
    const c = config({ cardinality: 4 });
    let state = initialState(c);
    for (let k = 0n; k < 10n; k++) state = ingest(state, c, s(100n + k * 3n, k));
    expect(state.cardinality).toBe(4);
    expect(chronological(state).map((o) => o.height)).toEqual([118n, 121n, 124n, 127n]);
    expectCode(() => twapRange(state, c, 128n, 0, 1, 117n, 128n), "OBSERVATION_TOO_OLD");
    // Still exact for windows inside the ring, including interpolation between observations.
    const big = fold(Array.from({ length: 10 }, (_, k) => s(100n + BigInt(k) * 3n, BigInt(k))));
    for (const [from, to] of [[118n, 128n], [119n, 126n], [120n, 121n]] as const) {
      expect(twapRange(state, c, 128n, 0, 1, from, to)).toEqual(twapRange(big, cfg, 128n, 0, 1, from, to));
    }
  });

  it("writes at most one observation per block", () => {
    const c = config({ cardinality: 8 });
    let state = initialState(c);
    for (let k = 0n; k < 5n; k++) state = ingest(state, c, s(100n, k));
    expect(state.cardinality).toBe(1);
    state = ingest(state, c, s(101n, 0n));
    expect(chronological(state).map((o) => [o.from, o.height])).toEqual([[100n, 100n], [100n, 101n]]);
  });

  it("grow raises the target, and the populated range grows only when the write index reaches its end", () => {
    const c = config({ cardinality: 3 });
    let state = initialState(c);
    const sizes: number[] = [];
    for (let k = 0n; k < 12n; k++) {
      if (k === 4n) state = grow(state, 6);
      state = ingest(state, c, s(100n + k, k));
      sizes.push(state.cardinality);
    }
    // The first write populates 1 slot with cardinalityNext = 3 pending, so the
    // second write grows the range at once (v3 `write`, Oracle.sol 93-96). Slots
    // fill and wrap at k = 3; after grow at k = 4 the write index must reach
    // slot 2 again (k = 6) before the range grows to 6.
    expect(sizes).toEqual([1, 3, 3, 3, 3, 3, 6, 6, 6, 6, 6, 6]);
    expect(chronological(state).map((o) => o.height)).toEqual([106n, 107n, 108n, 109n, 110n, 111n]);
    expect(grow(state, 2)).toBe(state);
    expectCode(() => grow(state, 0), "INVALID_QUERY");
    expectCode(() => grow(state, 65_536), "INVALID_QUERY");
  });

  it("ring contents never depend on cardinality for windows that fit", () => {
    fc.assert(
      fc.property(steps(10, 60), fc.integer({ min: 2, max: 16 }), (xs, card) => {
        const snaps = toSnapshots(xs);
        const small = config({ cardinality: card });
        const a = fold(snaps, small);
        const b = fold(snaps);
        const obs = chronological(a);
        const h = snaps.at(-1)!.height + 2n;
        const from = obs[0]!.height;
        if (from >= h) return;
        expect(twapRange(a, small, h, 1, 2, from, h)).toEqual(twapRange(b, cfg, h, 1, 2, from, h));
      }),
      { numRuns: RUNS },
    );
  });
});
