import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EXP_SCALE,
  LN2,
  dBounds,
  decayBracket,
  emaUpdate,
  expBracket,
  invariantResidual,
  isqrt,
  marginalPriceRational,
  sharePriceBounds,
  solveY,
  spotPriceBounds,
} from "../src/index.js";
import { RUNS, WAD, expectCode } from "./helpers.js";

const balance = fc.bigInt({ min: 10n ** 6n, max: 10n ** 30n });
const pool = fc.record({
  xp: fc.integer({ min: 2, max: 4 }).chain((n) => fc.array(balance, { minLength: n, maxLength: n })),
  a: fc.bigInt({ min: 1n, max: 10_000n }),
});

/** Imbalance up to 1:50, the range a working pool lives in. */
const realistic = fc.record({
  xp: fc
    .tuple(fc.integer({ min: 2, max: 4 }), fc.bigInt({ min: 10n ** 18n, max: 10n ** 27n }))
    .chain(([n, base]) => fc.array(fc.bigInt({ min: 2n, max: 100n }).map((m) => (base * m) / 2n), { minLength: n, maxLength: n })),
  a: fc.bigInt({ min: 1n, max: 5_000n }),
});

describe("dBounds: exact integer bracket of the invariant", () => {
  it("brackets the real root by the sign of the exact residual, within one unit, at most Σx", () => {
    fc.assert(
      fc.property(pool, ({ xp, a }) => {
        const d = dBounds(xp, a);
        expect(d.up - d.down <= 1n).toBe(true);
        expect(invariantResidual(xp, d.down, a) >= 0n).toBe(true);
        expect(invariantResidual(xp, d.up, a) <= 0n).toBe(true);
        if (d.up !== d.down) {
          expect(invariantResidual(xp, d.down, a) > 0n).toBe(true);
          expect(invariantResidual(xp, d.up, a) < 0n).toBe(true);
        }
        expect(d.up <= xp.reduce((s, x) => s + x, 0n)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("survives extreme imbalance (1 : 1e24) and A = 1", () => {
    for (const xp of [
      [1n, 10n ** 24n],
      [10n ** 30n, 7n, 10n ** 12n],
      [1n, 1n, 1n, 10n ** 30n],
    ]) {
      for (const a of [1n, 2n, 10_000n]) {
        const d = dBounds(xp, a);
        expect(invariantResidual(xp, d.down, a) >= 0n && invariantResidual(xp, d.up, a) <= 0n).toBe(true);
      }
    }
  });

  it("is exact for balanced pools (D = Σx) and rejects empty coins, A < 1 and bad coin counts", () => {
    expect(dBounds([5n * WAD, 5n * WAD, 5n * WAD], 200n)).toEqual({ down: 15n * WAD, up: 15n * WAD });
    expectCode(() => dBounds([1n, 0n], 200n), "INVALID_SNAPSHOT");
    expectCode(() => dBounds([1n, 1n], 0n), "INVALID_SNAPSHOT");
    expectCode(() => dBounds([1n], 200n), "INVALID_SNAPSHOT");
    expectCode(() => dBounds([1n, 1n, 1n, 1n, 1n], 200n), "INVALID_SNAPSHOT");
  });

  it("D is increasing in every balance", () => {
    fc.assert(
      fc.property(pool, fc.nat(), fc.bigInt({ min: 1n, max: 10n ** 24n }), ({ xp, a }, k, dx) => {
        const i = k % xp.length;
        const more = xp.map((x, m) => (m === i ? x + dx : x));
        expect(dBounds(more, a).down >= dBounds(xp, a).down).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});

describe("solveY: the output reserve of a swap", () => {
  it("is the smallest y >= 1 that keeps the residual non-negative", () => {
    fc.assert(
      fc.property(realistic, fc.nat(), ({ xp, a }, k) => {
        const j = k % xp.length;
        const d = dBounds(xp, a).up;
        const y = solveY(xp, a, d, j);
        const at = (v: bigint) => invariantResidual(xp.map((x, m) => (m === j ? v : x)), d, a);
        expect(at(y) >= 0n).toBe(true);
        if (y > 1n) expect(at(y - 1n) < 0n).toBe(true);
        // ⌈D⌉ >= D*, so the unchanged reserve is never below what keeping ⌈D⌉ needs.
        expect(y >= (xp[j] as bigint)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});

describe("spotPriceBounds: marginal price from the paper's invariant", () => {
  it("brackets p_ij at both integer neighbours of D*, and p_ij · p_ji = 1", () => {
    fc.assert(
      fc.property(pool, fc.nat(), fc.nat(), ({ xp, a }, u, v) => {
        const n = xp.length;
        const i = u % n;
        const j = (i + 1 + (v % (n - 1))) % n;
        const d = dBounds(xp, a);
        const p = spotPriceBounds(xp, a, d, i, j);
        const q = spotPriceBounds(xp, a, d, j, i);
        for (const dd of [d.down, d.up]) {
          const r = marginalPriceRational(xp, a, dd, i, j);
          expect(p.down * r.den <= r.num * WAD).toBe(true);
          expect(r.num * WAD <= p.up * r.den).toBe(true);
        }
        expect(p.down * q.down <= WAD * WAD).toBe(true);
        expect(p.up * q.up >= WAD * WAD).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("the coin with the larger balance is the cheaper one", () => {
    fc.assert(
      fc.property(realistic, ({ xp, a }) => {
        const d = dBounds(xp, a);
        const p = spotPriceBounds(xp, a, d, 0, 1);
        if ((xp[0] as bigint) > (xp[1] as bigint)) expect(p.down <= WAD).toBe(true);
        if ((xp[0] as bigint) < (xp[1] as bigint)) expect(p.up >= WAD).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("along the level set (a swap), selling coin i in lowers its price", () => {
    fc.assert(
      fc.property(realistic, fc.bigInt({ min: 1n, max: 10n ** 24n }), ({ xp, a }, dx) => {
        const d = dBounds(xp, a);
        const before = spotPriceBounds(xp, a, d, 0, 1);
        const moved = [(xp[0] as bigint) + dx, ...xp.slice(1)];
        const post = moved.map((x, k) => (k === 1 ? solveY(moved, a, d.up, 1) : x));
        const after = spotPriceBounds(post, a, dBounds(post, a), 0, 1);
        expect(after.down <= before.up).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("is exactly 1 for balanced pools and tends to the constant-sum price as A grows", () => {
    const xp = [7n * WAD, 7n * WAD, 7n * WAD];
    expect(spotPriceBounds(xp, 200n, dBounds(xp, 200n), 2, 0)).toEqual({ down: WAD, up: WAD });
    const skew = [3n * WAD, 1n * WAD];
    const gap = (a: bigint) => {
      const p = spotPriceBounds(skew, a, dBounds(skew, a), 0, 1);
      return WAD - p.down;
    };
    expect(gap(10n) > gap(100n) && gap(100n) > gap(10_000n)).toBe(true);
  });
});

describe("fixed point: isqrt, ln 2, exp and the EMA decay factor", () => {
  it("isqrt is the floor square root", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 512n }), (a) => {
        const r = isqrt(a);
        expect(r * r <= a && (r + 1n) * (r + 1n) > a).toBe(true);
      }),
      { numRuns: RUNS },
    );
    expectCode(() => isqrt(-1n), "INVALID_QUERY");
  });

  // ln 2 to 60 digits.
  const LN2_60 = 693147180559945309417232121458176568075500134360255254120680n;
  it("ln 2 bracket contains the true value at 1e36", () => {
    const scaled = LN2_60 / 10n ** 24n;
    expect(LN2.lo <= scaled + 1n && scaled <= LN2.hi).toBe(true);
    expect(LN2.hi - LN2.lo <= 2n).toBe(true);
  });

  it("exp bracket is tight and ordered", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: EXP_SCALE - 1n }), (y) => {
        const e = expBracket(y);
        expect(e.lo <= e.hi && e.hi - e.lo < 10n ** 4n).toBe(true);
        const f = Math.exp(Number(y) / 1e36);
        expect(Math.abs(Number(e.lo) / 1e36 - f) < 1e-12).toBe(true);
      }),
      { numRuns: RUNS },
    );
    expectCode(() => expBracket(EXP_SCALE), "INVALID_QUERY");
  });

  it("decay factor brackets 2^(−Δ/h), is exact on whole half-lives and decreasing in Δ", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2_000n }), fc.bigInt({ min: 1n, max: 500n }), (delta, h) => {
        const a = decayBracket(delta, h);
        expect(a.lo <= a.hi && a.hi - a.lo < 10n ** 4n).toBe(true);
        const f = 2 ** (-Number(delta) / Number(h));
        expect(Math.abs(Number(a.lo) / 1e36 - f) < 1e-12).toBe(true);
        const b = decayBracket(delta + 1n, h);
        expect(b.hi <= a.hi && b.lo <= a.lo).toBe(true);
        if (delta % h === 0n) expect(a.lo).toBe(EXP_SCALE >> (delta / h));
      }),
      { numRuns: RUNS },
    );
    expect(decayBracket(10n, 10n)).toEqual({ lo: EXP_SCALE / 2n, hi: EXP_SCALE / 2n });
    expectCode(() => decayBracket(-1n, 10n), "INVALID_QUERY");
  });

  it("one EMA step brackets ema·α + s·(1 − α) and stays between the two inputs", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        fc.bigInt({ min: 1n, max: 100n }),
        fc.bigInt({ min: 1n, max: 100n }),
        (e, s, dt, h) => {
          const out = emaUpdate({ down: e, up: e }, { down: s, up: s }, dt, h);
          const lo = e < s ? e : s;
          const hi = e < s ? s : e;
          expect(out.down >= lo && out.up <= hi).toBe(true);
          const f = Number(e) * 2 ** (-Number(dt) / Number(h)) + Number(s) * (1 - 2 ** (-Number(dt) / Number(h)));
          expect(Number(out.down) <= f * (1 + 1e-12) + 1 && f * (1 - 1e-12) - 1 <= Number(out.up)).toBe(true);
          expect(out.up - out.down <= 2n + (hi - lo) / 10n ** 30n).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("share price rounds ⌊D⌋ down and ⌈D⌉ up", () => {
    expect(sharePriceBounds({ down: 10n, up: 11n }, 3n)).toEqual({ down: (10n * WAD) / 3n, up: (11n * WAD) / 3n + 1n });
    expectCode(() => sharePriceBounds({ down: 1n, up: 1n }, 0n), "UNPRICEABLE");
  });
});
