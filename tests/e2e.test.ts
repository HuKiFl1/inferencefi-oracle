import { describe, expect, it } from "vitest";
import {
  PriceObserver,
  TEST_COINS,
  deviationReport,
  feeQuote,
  frontRunWindow,
  maxReachable,
  minReachable,
  monitorFeeHook,
  omerRate,
  pairIndex,
  type FeeParams,
  type OmerQuote,
  type OracleConfig,
} from "../src/index.js";
import { T0, WAD, expectCode, expectPoolCode, omerWorth, rig } from "./helpers.js";

// End to end: a provider feed drives a keeper, the keeper pushes OMER rates
// to the RateOracle, a 3-coin StablePool (tFLOP, tPEARL, tONYX) prices swaps
// off them with the monitor's dynamic fee, and a read-only observer watches
// every committed snapshot.

const observerConfig: OracleConfig = {
  coins: 3,
  cardinality: 2_048,
  emaHalfLife: 120n,
  emaPriceCap: null,
  twapWindow: 300n,
  maxStale: 600n,
  minLiquidity: 1_000_000n * WAD,
  maxDeviation: WAD / 100n,
  quarantine: 900n,
  requireFinalized: false,
};
const fees: FeeParams = { base: 4n * 10n ** 14n, slope: WAD / 2n, maxFee: 10n ** 16n };

class Lcg {
  constructor(private s: bigint) {}
  next(bound: bigint): bigint {
    this.s = (this.s * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    return (this.s >> 11n) % bound;
  }
}

function world(seed = 7n) {
  const r = rig(3, 1_000_000n, { policy: { maxStepBps: 500n, minGap: 60n, maxAge: 900n } });
  const observer = new PriceObserver(observerConfig);
  observer.attach(r.pool);
  r.pool.setFeeHook(monitorFeeHook(observer, fees));
  const rng = new Lcg(seed);
  let quotes: OmerQuote[] = TEST_COINS.slice(0, 3).map((c) => ({ ...c.quote }));
  const feed = () => quotes.map(omerRate);
  const keeperPush = (at: bigint) => {
    const cur = r.oracle.state.rates!;
    const target = feed().map((f, k) => {
      const lo = minReachable(r.oracle.policy, cur[k]!, k);
      const hi = maxReachable(r.oracle.policy, cur[k]!, k);
      return f < lo ? lo : f > hi ? hi : f;
    });
    return r.oracle.push({ at, fromKeeper: true, rates: target });
  };
  /** `seconds` of market: noise swaps every 12 s, quotes drift ±0.1%, keeper every 300 s, arbitrage toward the keeper rates. */
  const run = (from: bigint, seconds: bigint) => {
    for (let t = from; t < from + seconds; t += 12n) {
      if ((t - T0) % 300n === 0n) {
        quotes = quotes.map((q) => ({
          inputPerMTok: q.inputPerMTok + (q.inputPerMTok * (rng.next(21n) - 10n)) / 10_000n,
          outputPerMTok: q.outputPerMTok + (q.outputPerMTok * (rng.next(21n) - 10n)) / 10_000n,
        }));
        keeperPush(t);
      }
      // Flow leans toward selling tFLOP so arbitrage has work to do.
      const i = rng.next(4n) === 0n ? 0 : Number(rng.next(3n));
      const j = (i + 1 + Number(rng.next(2n))) % 3;
      r.pool.swap(`t${rng.next(9n)}`, i, j, omerWorth(i, 100n + rng.next(5_000n)), t);
      arbitrage(t);
    }
  };
  /** Sells whichever coin the pool overprices until the spot of every pair against coin 1 is within 1 bp. */
  const arbitrage = (t: bigint) => {
    for (const k of [0, 2]) {
      for (let n = 0; n < 8; n++) {
        const p = observer.state.head!.priced!.spot[pairIndex(3, k, 1)]!;
        if (p.down > WAD + WAD / 10_000n) r.pool.swap("arb", k, 1, omerWorth(k, 10_000n), t);
        else if (p.up < WAD - WAD / 10_000n) r.pool.swap("arb", 1, k, omerWorth(1, 10_000n), t);
        else break;
      }
    }
  };
  const tape = { swaps: 0, arbs: 0, syncs: 0, maxFeeRate: 0n, failClosed: [] as number[] };
  r.pool.subscribe((e) => {
    if (e.type === "RateSync") tape.syncs++;
    if (e.type !== "Swap") return;
    tape.swaps++;
    if (e.trader === "arb") tape.arbs++;
    if (e.feeRate > tape.maxFeeRate) tape.maxFeeRate = e.feeRate;
    if (e.feeRate === fees.maxFee) tape.failClosed.push(tape.swaps);
  });
  return { ...r, observer, tape, run, feed, keeperPush, setQuotes: (q: OmerQuote[]) => (quotes = q), quotes: () => quotes };
}

describe("end to end: feed → keeper → RateOracle → StablePool ← observer → dynamic fee", () => {
  it("two hours of ordinary trading: guarded reads pass, pool tracks the keeper, fees stay near base", () => {
    const w = world();
    w.run(T0 + 12n, 7_200n);
    expect(w.tape.swaps).toBeGreaterThan(600);
    expect(w.tape.arbs).toBeGreaterThan(0);
    expect(w.tape.syncs).toBeGreaterThanOrEqual(20);
    expect(w.tape.maxFeeRate > fees.base).toBe(true);
    // Fail closed at maxFee only until the observer holds one full TWAP window.
    const warmUpSwaps = Number(observerConfig.twapWindow / 12n);
    expect(w.tape.failClosed).toEqual(Array.from({ length: warmUpSwaps }, (_, k) => k + 1));
    const h = w.observer.state.head!.height + 1n;
    expect(w.observer.fault).toBeNull();
    const r = w.observer.read(h, 0, 1);
    expect(r.failed).toEqual([]);
    expect(r.flags.sharePriceIncident).toBe(false);
    expect(r.flags.rateChanged).toBe(true);
    const dev = deviationReport(w.observer.state, w.observer.config, h, 0, 1);
    expect(dev.deviation < WAD / 500n).toBe(true);
    const q = feeQuote(w.observer.state, w.observer.config, h, 0, 1, fees);
    expect(q.fee < fees.base + 10n ** 15n).toBe(true);
    const share = w.observer.readShare(h, 1);
    expect(share.low <= share.sharePrice.up && share.sharePrice.down <= share.high).toBe(true);
    expect(w.observer.state.incidents.heights).toEqual([]);
  });

  it("same-timestamp sandwich: reads at that timestamp are unchanged; later reads move only by the victim's trade", () => {
    const honest = world();
    const attacked = world();
    for (const w of [honest, attacked]) w.run(T0 + 12n, 1_200n);
    const t = honest.observer.state.head!.height + 12n;
    const front = attacked.pool.swap("atk", 1, 0, omerWorth(1, 400_000n), t);
    for (const w of [honest, attacked]) w.pool.swap("victim", 1, 0, omerWorth(1, 10_000n), t);
    attacked.pool.swap("atk", 0, 1, front, t);
    expect(attacked.observer.read(t, 0, 1)).toEqual(honest.observer.read(t, 0, 1));
    const later = t + 300n;
    const a = attacked.observer.read(later, 0, 1);
    const b = honest.observer.read(later, 0, 1);
    expect(Math.abs(Number(a.twap.down - b.twap.down)) / 1e18).toBeLessThan(1e-4);
  });

  it("feed shock: the monitor flags a front-running window, the keeper walks the rate in steps, the window closes", () => {
    const w = world();
    w.run(T0 + 12n, 1_200n);
    let t = w.observer.state.head!.height + 12n;
    const q = w.quotes();
    // tFLOP inference gets 11% cheaper: its OMER rate jumps ~12%.
    w.setQuotes(q.map((x, k) => (k === 0 ? { inputPerMTok: (x.inputPerMTok * 89n) / 100n, outputPerMTok: (x.outputPerMTok * 89n) / 100n } : x)));
    const fee = (i: number, j: number) => feeQuote(w.observer.state, w.observer.config, t, i, j, fees).fee;
    const open = frontRunWindow({ policy: w.oracle.policy, state: w.oracle.state, feed: w.feed(), now: t, fee });
    expect(open.open).toBe(true);
    expect(open.blockedBy).toContain("MAX_STEP");
    expect(open.pushesNeeded).toBe(3);
    expect(open.pairs.find((p) => p.i === 0 && p.j === 1)!.jumpBps > 1_000n).toBe(true);
    for (let k = 0; k < 3; k++) {
      t += 60n;
      expect(w.keeperPush(t).accepted).toBe(true);
    }
    t += 1n;
    const closed = frontRunWindow({ policy: w.oracle.policy, state: w.oracle.state, feed: w.feed(), now: t, fee });
    expect(closed.open).toBe(false);
    expect(closed.pushesNeeded).toBe(0);
    expect(closed.closesNoEarlierThan! <= open.closesNoEarlierThan! + 60n).toBe(true);
  });

  it("keeper outage: priced actions revert once rates are stale, exits still work, the fee falls back to maxFee", () => {
    const w = world();
    w.run(T0 + 12n, 600n);
    const last = w.oracle.state.lastUpdate!;
    const stale = last + w.oracle.policy.maxAge + 1n;
    expectPoolCode(() => w.pool.swap("t", 0, 1, omerWorth(0, 10n), stale), "STALE_RATE");
    expect(w.pool.removeLiquidity("lp", w.pool.sharesOf("lp") / 10n, stale).every((x) => x > 0n)).toBe(true);
    const late = stale + observerConfig.maxStale + 1n;
    expectCode(() => w.observer.read(late, 0, 1), "STALE");
    expect(feeQuote(w.observer.state, w.observer.config, late, 0, 1, fees)).toMatchObject({ fee: fees.maxFee, fallback: "STALE" });
    const fr = frontRunWindow({ policy: w.oracle.policy, state: w.oracle.state, feed: w.feed(), now: late, fee: () => fees.maxFee });
    expect(fr).toMatchObject({ open: false, pricedReason: "STALE" });
    expect(w.keeperPush(late).accepted).toBe(true);
    expect(w.pool.swap("t", 0, 1, omerWorth(0, 10n), late) > 0n).toBe(true);
  });

  it("impairment of a channel-backed credit: share price falls, the observer flags writeOff without quarantine", () => {
    const w = world();
    w.run(T0 + 12n, 600n);
    const t = w.observer.state.head!.height + 12n;
    const before = w.observer.sharePrice(t);
    w.pool.writeOff(2, w.pool.balances[2]! / 20n, t);
    const after = w.observer.sharePrice(t + 1n);
    expect(after.up < before.down).toBe(true);
    expect(w.observer.readShare(t + 1n, 1).flags).toMatchObject({ writeOff: true, sharePriceIncident: false });
  });

  it("replay: the observer rebuilt from its inputs is identical", () => {
    const w = world(99n);
    w.run(T0 + 12n, 1_800n);
    const rebuilt = PriceObserver.fromInputs(observerConfig, w.observer.inputs);
    expect(rebuilt.state).toEqual(w.observer.state);
    const h = w.observer.state.head!.height + 1n;
    expect(rebuilt.read(h, 2, 1)).toEqual(w.observer.read(h, 2, 1));
  });
});
