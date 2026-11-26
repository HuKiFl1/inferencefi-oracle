import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BPS,
  EMPTY_RATE_STATE,
  KeeperRateOracle,
  PUSH_REJECTIONS,
  TEST_COINS,
  maxReachable,
  minReachable,
  omerRate,
  pricedCheck,
  pushRates,
  staleAt,
  validatePolicy,
  xpOf,
  type PushRejection,
  type RatePolicy,
  type RateState,
} from "../src/index.js";
import { RUNS, T0, WAD, expectCode, feedRates, policyFor } from "./helpers.js";

describe("omerRate: 1 OMER = 750 000 input + 250 000 output tokens", () => {
  it("matches the closed form 4e36 / (3·in + out) on the TEST coins", () => {
    expect(feedRates(4).map(String)).toEqual([
      "1428571428571428571",
      "166666666666666666666666666666",
      "228571428571428571",
      "57142857142857142857142857142857",
    ]);
    for (const c of TEST_COINS) {
      expect(omerRate(c.quote)).toBe((4n * WAD * WAD) / (3n * c.quote.inputPerMTok + c.quote.outputPerMTok));
    }
  });

  it("is the floor of 1e42 / cost, so the cost of one OMER normalizes to 1e18 less the rounding of the rate", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.bigInt({ min: 0n, max: 10n ** 30n }), (i, o) => {
        fc.pre(i + o > 0n);
        const cost = 750_000n * i + 250_000n * o;
        const r = omerRate({ inputPerMTok: i, outputPerMTok: o });
        expect(r * cost <= 10n ** 42n && (r + 1n) * cost > 10n ** 42n).toBe(true);
        if (cost % 1_000_000n === 0n) {
          const oneOmer = cost / 1_000_000n;
          const [x] = xpOf([oneOmer], [r]);
          // r loses < 1, which costs < oneOmer/1e18 OMER-wei, plus one wei of floor.
          expect(x! <= WAD && WAD - x! <= 1n + oneOmer / WAD).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("falls as either price rises", () => {
    const q = TEST_COINS[1].quote;
    expect(omerRate({ ...q, inputPerMTok: q.inputPerMTok + 1_000n }) < omerRate(q)).toBe(true);
    expect(omerRate({ ...q, outputPerMTok: q.outputPerMTok + 1_000n }) < omerRate(q)).toBe(true);
  });

  it("rejects free or negative quotes", () => {
    expectCode(() => omerRate({ inputPerMTok: 0n, outputPerMTok: 0n }), "INVALID_QUERY");
    expectCode(() => omerRate({ inputPerMTok: -1n, outputPerMTok: 5n }), "INVALID_QUERY");
  });
});

/**
 * Independent statement of the policy: collect every rule a push breaks,
 * then report the first in the documented order.
 */
function expected(policy: RatePolicy, state: RateState, at: bigint, keeper: boolean, rates: readonly bigint[]): { reason: PushRejection | null; coin: number | null } {
  const broken = new Map<PushRejection, number | null>();
  const n = policy.coins;
  if (!keeper) broken.set("NOT_KEEPER", null);
  if (rates.length !== n) broken.set("BAD_LENGTH", null);
  else {
    const first = (pred: (r: bigint, k: number) => boolean) => {
      const k = rates.findIndex(pred);
      return k < 0 ? null : k;
    };
    const zero = first((r) => r <= 0n);
    if (zero !== null) broken.set("ZERO_RATE", zero);
    const oob = first((r, k) => r < policy.floor[k]! || r > policy.ceiling[k]!);
    if (oob !== null) broken.set("OUT_OF_BOUNDS", oob);
    if (state.rates !== null) {
      const step = first((r, k) => {
        const old = state.rates![k]!;
        return (r > old ? r - old : old - r) * BPS > policy.maxStepBps * old;
      });
      if (step !== null) broken.set("STEP_TOO_LARGE", step);
    }
  }
  if (state.lastUpdate !== null && at < state.lastUpdate + policy.minGap) broken.set("TOO_SOON", null);
  for (const r of PUSH_REJECTIONS) if (broken.has(r)) return { reason: r, coin: broken.get(r)! };
  return { reason: null, coin: null };
}

const policyArb = fc
  .record({
    n: fc.integer({ min: 2, max: 4 }),
    base: fc.bigInt({ min: 10n ** 6n, max: 10n ** 30n }),
    width: fc.bigInt({ min: 0n, max: 9_000n }),
    step: fc.bigInt({ min: 0n, max: 3_000n }),
    gap: fc.bigInt({ min: 0n, max: 600n }),
    age: fc.bigInt({ min: 0n, max: 7_200n }),
  })
  .map(({ n, base, width, step, gap, age }): RatePolicy => {
    const mid = Array.from({ length: n }, (_, k) => base * BigInt(k + 1));
    return { coins: n, floor: mid.map((m) => m - (m * width) / BPS), ceiling: mid.map((m) => m + (m * width) / BPS), maxStepBps: step, minGap: gap, maxAge: age };
  });

describe("pushRates: keeper push policy", () => {
  it("accepts exactly the pushes that break no rule and reports the first broken rule in order", () => {
    fc.assert(
      fc.property(
        policyArb,
        fc.array(
          fc.record({
            dt: fc.bigInt({ min: 0n, max: 900n }),
            keeper: fc.boolean(),
            len: fc.integer({ min: -1, max: 1 }),
            moves: fc.array(fc.integer({ min: -4_000, max: 4_000 }), { minLength: 5, maxLength: 5 }),
            zero: fc.integer({ min: -1, max: 5 }),
          }),
          { minLength: 1, maxLength: 30 },
        ),
        (policy, pushes) => {
          let state: RateState = EMPTY_RATE_STATE;
          let t = T0;
          for (const p of pushes) {
            t += p.dt;
            const ref = state.rates ?? policy.floor.map((f, k) => (f + policy.ceiling[k]!) / 2n);
            let rates = ref.map((r, k) => r + (r * BigInt(p.moves[k]!)) / BPS);
            if (p.zero >= 0 && p.zero < rates.length) rates[p.zero] = 0n;
            if (p.len < 0) rates = rates.slice(1);
            if (p.len > 0) rates = [...rates, 1n];
            const want = expected(policy, state, t, p.keeper, rates);
            const got = pushRates(policy, state, { at: t, fromKeeper: p.keeper, rates });
            expect({ reason: got.reason, coin: got.coin }).toEqual(want);
            if (got.accepted) {
              expect(got.state).toEqual({ rates, lastUpdate: t });
            } else {
              expect(got.state).toBe(state);
            }
            state = got.state;
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("the reachable range is exactly the accepted step: one wei beyond is rejected", () => {
    fc.assert(
      fc.property(policyArb, fc.nat(), (policy, kk) => {
        const k = kk % policy.coins;
        const start = policy.floor.map((f, m) => (f + policy.ceiling[m]!) / 2n);
        const state = pushRates(policy, EMPTY_RATE_STATE, { at: T0, fromKeeper: true, rates: start }).state;
        const at = T0 + policy.minGap;
        const set = (v: bigint) => start.map((r, m) => (m === k ? v : r));
        const hi = maxReachable(policy, start[k]!, k);
        const lo = minReachable(policy, start[k]!, k);
        expect(pushRates(policy, state, { at, fromKeeper: true, rates: set(hi) }).accepted).toBe(true);
        expect(pushRates(policy, state, { at, fromKeeper: true, rates: set(lo) }).accepted).toBe(true);
        expect(pushRates(policy, state, { at, fromKeeper: true, rates: set(hi + 1n) }).accepted).toBe(false);
        if (lo > 1n) expect(pushRates(policy, state, { at, fromKeeper: true, rates: set(lo - 1n) }).accepted).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it("the first push is exempt from the gap and step rules but not from bounds", () => {
    const rates = feedRates(2);
    const policy = policyFor(rates, { maxStepBps: 0n, minGap: 10_000n });
    expect(pushRates(policy, EMPTY_RATE_STATE, { at: 0n, fromKeeper: true, rates: policy.ceiling }).accepted).toBe(true);
    expect(pushRates(policy, EMPTY_RATE_STATE, { at: 0n, fromKeeper: true, rates: policy.ceiling.map((c) => c + 1n) }).reason).toBe("OUT_OF_BOUNDS");
  });

  it("time cannot run backwards", () => {
    const rates = feedRates(2);
    const policy = policyFor(rates);
    const state = pushRates(policy, EMPTY_RATE_STATE, { at: T0, fromKeeper: true, rates }).state;
    expectCode(() => pushRates(policy, state, { at: T0 - 1n, fromKeeper: true, rates }), "HEIGHT_REGRESSION");
    expectCode(() => pushRates(policy, state, { at: -1n, fromKeeper: true, rates }), "INVALID_QUERY");
  });
});

describe("pricedCheck: when priced actions revert", () => {
  const rates = feedRates(3);
  const policy = policyFor(rates, { maxAge: 900n });
  const state = pushRates(policy, EMPTY_RATE_STATE, { at: T0, fromKeeper: true, rates }).state;

  it("NO_RATE before any push; fresh through exactly maxAge; STALE one second later", () => {
    expect(pricedCheck(policy, EMPTY_RATE_STATE, T0)).toEqual({ ok: false, reason: "NO_RATE" });
    expect(pricedCheck(policy, state, T0)).toEqual({ ok: true, reason: null });
    expect(pricedCheck(policy, state, T0 + 900n)).toEqual({ ok: true, reason: null });
    expect(pricedCheck(policy, state, T0 + 901n)).toEqual({ ok: false, reason: "STALE" });
    expect(staleAt(policy, state)).toBe(T0 + 901n);
    expect(staleAt(policy, EMPTY_RATE_STATE)).toBeNull();
  });

  it("a rejected push does not refresh freshness; an accepted unchanged push does", () => {
    const late = T0 + 800n;
    const rejected = pushRates(policy, state, { at: late, fromKeeper: false, rates });
    expect(pricedCheck(policy, rejected.state, T0 + 901n).ok).toBe(false);
    const same = pushRates(policy, state, { at: late, fromKeeper: true, rates });
    expect(pricedCheck(policy, same.state, T0 + 901n).ok).toBe(true);
  });
});

describe("KeeperRateOracle and policy validation", () => {
  it("notifies listeners on accepted pushes only, and unsubscribes", () => {
    const rates = feedRates(2);
    const oracle = new KeeperRateOracle(policyFor(rates));
    const seen: bigint[] = [];
    const stop = oracle.subscribe((s) => seen.push(s.lastUpdate!));
    oracle.push({ at: T0, fromKeeper: true, rates });
    oracle.push({ at: T0 + 1n, fromKeeper: true, rates });
    oracle.push({ at: T0 + 60n, fromKeeper: false, rates });
    oracle.push({ at: T0 + 60n, fromKeeper: true, rates });
    stop();
    oracle.push({ at: T0 + 120n, fromKeeper: true, rates });
    expect(seen).toEqual([T0, T0 + 60n]);
    expect(oracle.state.lastUpdate).toBe(T0 + 120n);
    expect(oracle.priced(T0 + 120n).ok).toBe(true);
  });

  it("rejects malformed policies", () => {
    const good = policyFor(feedRates(2));
    for (const bad of [
      { coins: 1 },
      { coins: 5 },
      { floor: [1n] },
      { ceiling: [1n] },
      { floor: [0n, 1n] },
      { floor: [10n, 10n], ceiling: [5n, 20n] },
      { maxStepBps: -1n },
      { minGap: -1n },
      { maxAge: 1 as unknown as bigint },
    ] as Partial<RatePolicy>[]) {
      expectCode(() => validatePolicy({ ...good, ...bad }), "INVALID_CONFIG");
    }
  });
});
