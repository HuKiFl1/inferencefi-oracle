import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BPS,
  EMPTY_RATE_STATE,
  PriceObserver,
  deviationReport,
  directionOf,
  dynamicFee,
  feeQuote,
  frontRunWindow,
  monitorFeeHook,
  pushRates,
  validateFeeParams,
  type FeeParams,
  type RatePolicy,
  type RateState,
} from "../src/index.js";
import { RUNS, T0, WAD, config, expectCode, feedRates, omerWorth, policyFor, rig } from "./helpers.js";

const fees: FeeParams = { base: 4n * 10n ** 14n, slope: WAD / 2n, maxFee: 10n ** 17n / 10n };
const obsConfig = config({ twapWindow: 300n, emaHalfLife: 120n, maxStale: 3_600n, maxDeviation: WAD });

/** A 3-coin rig with an observer attached and `intervals` quiet minutes of history. */
function watched(intervals = 10) {
  const r = rig(3, 1_000_000n);
  const observer = new PriceObserver(obsConfig);
  observer.attach(r.pool);
  let t = T0;
  for (let k = 0; k < intervals; k++) {
    t += 60n;
    r.pool.swap("noise", k % 3, (k + 1) % 3, omerWorth(k % 3, 10n), t);
    r.pool.swap("noise", (k + 1) % 3, k % 3, omerWorth((k + 1) % 3, 10n), t);
  }
  return { ...r, observer, t };
}

describe("deviation monitor", () => {
  it("a balanced pool sits next to the keeper rates, so direction barely moves the fee", () => {
    const { observer, t, rates } = watched();
    const r = deviationReport(observer.state, observer.config, t + 1n, 0, 1);
    // Fees left in the pool tilt it by a hair; the fee is continuous in the deviation, so a
    // decisive but tiny lean costs at most slope·deviation extra.
    expect(r.deviation < 10n ** 13n).toBe(true);
    expect(dynamicFee(fees, r.deviation, "away") - fees.base <= 5n * 10n ** 12n).toBe(true);
    expect(r.keeperPrice.down).toBe((rates[0]! * WAD) / rates[1]!);
    // Implied native price ≈ keeper price.
    expect(Number(r.impliedTwap.down) / Number(r.keeperPrice.down)).toBeCloseTo(1, 4);
    const [d0, d1] = [directionOf(r, 0), directionOf(r, 1)];
    expect(d0 === "flat" ? d1 === "flat" : d0 !== d1).toBe(true);
  });

  it("a sustained excess of coin 0 makes it cheap: selling 0 is away, selling 1 is toward", () => {
    const { pool, observer, t } = watched();
    pool.swap("whale", 0, 1, omerWorth(0, 400_000n), t + 60n);
    const h = t + 600n;
    const r = deviationReport(observer.state, observer.config, h, 0, 1);
    expect(r.lean).toBe("below");
    expect(r.twap.up < WAD && r.ema.up < WAD).toBe(true);
    expect(directionOf(r, 0)).toBe("away");
    expect(directionOf(r, 1)).toBe("toward");
    expect(r.deviation >= WAD - r.twap.down && r.deviation >= WAD - r.ema.down).toBe(true);
    const mirrored = deviationReport(observer.state, observer.config, h, 1, 0);
    expect(mirrored.lean).toBe("above");
    expect(directionOf(mirrored, 0)).toBe("away");
    expectCode(() => directionOf(r, 2), "INVALID_QUERY");
  });

  it("a keeper push re-rates the pool: the coin re-rated up becomes cheap in the pool until arbitrage", () => {
    const { pool, oracle, observer, t, rates } = watched();
    const up = rates.map((x, k) => (k === 0 ? x + (x * 400n) / BPS : x));
    expect(oracle.push({ at: t + 60n, fromKeeper: true, rates: up }).accepted).toBe(true);
    pool.swap("noise", 2, 1, omerWorth(2, 1n), t + 61n);
    const r = deviationReport(observer.state, observer.config, t + 900n, 0, 1);
    expect(r.lean).toBe("below");
    expect(r.rateI).toBe(up[0]);
    // The implied native price lags the new keeper price.
    expect(r.impliedEma.up < r.keeperPrice.down).toBe(true);
  });
});

describe("dynamic fee", () => {
  it("base toward or flat; base + ⌈slope·deviation⌉ away; capped", () => {
    expect(dynamicFee(fees, 5n * 10n ** 16n, "toward")).toBe(fees.base);
    expect(dynamicFee(fees, 5n * 10n ** 16n, "flat")).toBe(fees.base);
    expect(dynamicFee(fees, 10n ** 16n, "away")).toBe(fees.base + 5n * 10n ** 15n);
    expect(dynamicFee(fees, 1n, "away")).toBe(fees.base + 1n);
    expect(dynamicFee(fees, WAD, "away")).toBe(fees.maxFee);
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: WAD }), fc.bigInt({ min: 0n, max: WAD }), (d1, d2) => {
        const lo = d1 < d2 ? d1 : d2;
        const hi = d1 < d2 ? d2 : d1;
        expect(dynamicFee(fees, lo, "away") <= dynamicFee(fees, hi, "away")).toBe(true);
        expect(dynamicFee(fees, hi, "away") >= dynamicFee(fees, hi, "toward")).toBe(true);
      }),
      { numRuns: RUNS },
    );
    for (const bad of [{ base: -1n }, { slope: -1n }, { maxFee: 0n }, { maxFee: WAD }]) {
      expectCode(() => validateFeeParams({ ...fees, ...bad }), "INVALID_CONFIG");
    }
  });

  it("feeQuote falls back to maxFee when the observer cannot vouch for the price", () => {
    const { observer, t } = watched();
    expect(feeQuote(observer.state, observer.config, t + 1n, 0, 1, fees)).toMatchObject({ fee: fees.base, fallback: null });
    expect(feeQuote(observer.state, observer.config, t + 3_601n + 60n, 0, 1, fees)).toMatchObject({ fee: fees.maxFee, direction: "unknown", fallback: "STALE" });
    const empty = new PriceObserver(obsConfig);
    expect(feeQuote(empty.state, empty.config, T0, 0, 1, fees)).toMatchObject({ fee: fees.maxFee, fallback: "NO_DATA" });
  });

  it("wired into the pool, away-swaps pay more than toward-swaps once the skew registers", () => {
    const { pool, observer, t } = watched();
    pool.setFeeHook(monitorFeeHook(observer, fees));
    pool.swap("whale", 0, 1, omerWorth(0, 300_000n), t + 60n);
    const h = t + 600n;
    const away = pool.quote(0, 1, omerWorth(0, 100n), h);
    const toward = pool.quote(1, 0, omerWorth(1, 100n), h);
    expect(toward.feeRate).toBe(fees.base);
    expect(away.feeRate > fees.base).toBe(true);
    const dev = deviationReport(observer.state, observer.config, h, 0, 1).deviation;
    expect(away.feeRate).toBe(dynamicFee(fees, dev, "away"));
  });
});

describe("front-running windows", () => {
  const rates = feedRates(3);
  const policy: RatePolicy = policyFor(rates, { maxStepBps: 500n, minGap: 60n, maxAge: 3_600n });
  const state: RateState = pushRates(policy, EMPTY_RATE_STATE, { at: T0, fromKeeper: true, rates }).state;
  const flat = () => fees.base;
  const bump = (bps: bigint, k = 0) => rates.map((r, m) => (m === k ? r + (r * bps) / BPS : r));

  it("closed when the feed matches the chain", () => {
    const r = frontRunWindow({ policy, state, feed: rates, now: T0 + 100n, fee: flat });
    expect(r.open).toBe(false);
    expect(r.pairs.every((p) => p.jumpBps === 0n)).toBe(true);
    expect(r.pushesNeeded).toBe(0);
    expect(r.closesNoEarlierThan).toBe(T0 + 100n);
  });

  it("open when the pending jump beats the round-trip fee; only pairs with the re-rated coin", () => {
    const r = frontRunWindow({ policy, state, feed: bump(300n), now: T0 + 100n, fee: flat });
    expect(r.open).toBe(true);
    expect(r.pairs.map((p) => [p.i, p.j, p.open])).toEqual([
      [0, 1, true],
      [0, 2, true],
      [1, 2, false],
    ]);
    expect(r.pairs[0]!.jumpBps).toBe(300n);
    expect(r.pairs[0]!.roundTripFeeBps).toBe(8n);
    expect(r).toMatchObject({ pushableNow: true, blockedBy: [], pushesNeeded: 1, closesNoEarlierThan: T0 + 100n });
    // A jump at or below the round-trip fee is not worth it.
    expect(frontRunWindow({ policy, state, feed: bump(8n), now: T0 + 100n, fee: flat }).open).toBe(false);
    expect(frontRunWindow({ policy, state, feed: bump(9n), now: T0 + 100n, fee: flat }).open).toBe(true);
  });

  it("the minimum gap holds the window open until it ends", () => {
    const r = frontRunWindow({ policy, state, feed: bump(300n), now: T0 + 10n, fee: flat });
    expect(r).toMatchObject({ open: true, pushableNow: false, blockedBy: ["MIN_GAP"], closesNoEarlierThan: T0 + 60n });
  });

  it("the step limit stretches the window over several pushes", () => {
    const r = frontRunWindow({ policy, state, feed: bump(1_200n), now: T0 + 100n, fee: flat });
    // 1.05² = 1.1025 < 1.12 <= 1.05³.
    expect(r).toMatchObject({ open: true, pushableNow: false, blockedBy: ["MAX_STEP"], pushesNeeded: 3, closesNoEarlierThan: T0 + 100n + 2n * 60n });
  });

  it("a feed outside the bounds never closes; staleness closes trading instead", () => {
    const out = frontRunWindow({ policy, state, feed: rates.map((r, k) => (k === 1 ? r * 3n : r)), now: T0 + 100n, fee: flat });
    expect(out).toMatchObject({ open: true, blockedBy: ["OUT_OF_BOUNDS"], pushesNeeded: null, closesNoEarlierThan: null, stalesAt: T0 + 3_601n });
    const stale = frontRunWindow({ policy, state, feed: bump(300n), now: T0 + 3_601n, fee: flat });
    expect(stale).toMatchObject({ open: false, pricedNow: false, pricedReason: "STALE" });
    expect(stale.blockedBy).toContain("STALE");
  });

  it("before the first push nothing is priced and one push opens trading", () => {
    const r = frontRunWindow({ policy, state: EMPTY_RATE_STATE, feed: rates, now: T0, fee: flat });
    expect(r).toMatchObject({ open: false, pricedReason: "NO_RATE", pushesNeeded: 1, pushableNow: true, stalesAt: null, pairs: [] });
  });

  it("jumpBps bounds the relative price move in either direction", () => {
    fc.assert(
      fc.property(fc.integer({ min: -2_000, max: 2_000 }), fc.integer({ min: -2_000, max: 2_000 }), (m0, m1) => {
        const feed = rates.map((r, k) => (k === 0 ? r + (r * BigInt(m0)) / BPS : k === 1 ? r + (r * BigInt(m1)) / BPS : r));
        const p = frontRunWindow({ policy, state, feed, now: T0 + 100n, fee: flat }).pairs[0]!;
        const rho = (Number(feed[0]!) / Number(rates[0]!)) * (Number(rates[1]!) / Number(feed[1]!));
        const move = Math.max(Math.abs(rho - 1), Math.abs(1 / rho - 1)) * 10_000;
        expect(Number(p.jumpBps)).toBeGreaterThanOrEqual(move - 1e-6);
        expect(Number(p.jumpBps)).toBeLessThanOrEqual(move + 1 + 1e-6);
      }),
      { numRuns: RUNS },
    );
    expectCode(() => frontRunWindow({ policy, state, feed: [1n], now: T0, fee: flat }), "INVALID_QUERY");
  });
});
