import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { KeeperRateOracle, PriceObserver, ReferencePool, dBounds, xpOf, type PoolEvent, type PoolSnapshot } from "../src/index.js";
import { A, RUNS, SYMBOLS, T0, WAD, config, expectPoolCode, feedRates, omerWorth, policyFor, rig } from "./helpers.js";

/** D per share of the pool as the observer would see it, as an exact fraction ⌊D⌋/supply. */
function dPerShare(pool: ReferencePool): { d: bigint; supply: bigint } {
  const xp = xpOf(pool.balances, pool.oracle.state.rates!);
  return { d: dBounds(xp, pool.config.A).down, supply: pool.supply };
}

/** OMER value of native amounts at the current rates. */
function omerValue(pool: ReferencePool, amounts: readonly bigint[]): bigint {
  return xpOf(amounts, pool.oracle.state.rates!).reduce((a, b) => a + b, 0n);
}

const op = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("swap" as const), i: fc.nat(3), j: fc.nat(3), omer: fc.bigInt({ min: 1n, max: 200_000n }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("add" as const), omer: fc.array(fc.bigInt({ min: 0n, max: 100_000n }), { minLength: 3, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const), permille: fc.bigInt({ min: 1n, max: 300n }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("push" as const), moves: fc.array(fc.integer({ min: -400, max: 400 }), { minLength: 3, maxLength: 3 }) }) },
);

describe("ReferencePool: OMER-normalized StableSwap with internal shares", () => {
  it("rejects bad configs and unpriced actions", () => {
    const rates = feedRates(2);
    const oracle = new KeeperRateOracle(policyFor(rates));
    expectPoolCode(() => new ReferencePool({ symbols: ["tFLOP"], A, baseFee: 0n }, oracle), "INVALID_CONFIG");
    expectPoolCode(() => new ReferencePool({ symbols: SYMBOLS.slice(0, 3), A, baseFee: 0n }, oracle), "INVALID_CONFIG");
    expectPoolCode(() => new ReferencePool({ symbols: SYMBOLS.slice(0, 2), A: 0n, baseFee: 0n }, oracle), "INVALID_CONFIG");
    expectPoolCode(() => new ReferencePool({ symbols: SYMBOLS.slice(0, 2), A, baseFee: WAD }, oracle), "INVALID_CONFIG");
    const pool = new ReferencePool({ symbols: SYMBOLS.slice(0, 2), A, baseFee: 0n }, oracle);
    expectPoolCode(() => pool.addLiquidity("lp", [omerWorth(0, 1n), omerWorth(1, 1n)], T0), "NO_RATE");
    oracle.push({ at: T0, fromKeeper: true, rates });
    expectPoolCode(() => pool.swap("t", 0, 1, 1n, T0), "EMPTY_POOL");
    expectPoolCode(() => pool.addLiquidity("lp", [omerWorth(0, 1n), 0n], T0), "INVALID_AMOUNT");
    expect(pool.addLiquidity("lp", [omerWorth(0, 100n), omerWorth(1, 100n)], T0) > 0n).toBe(true);
    expectPoolCode(() => pool.swap("t", 0, 0, 1n, T0), "INVALID_AMOUNT");
    expectPoolCode(() => pool.swap("t", 0, 2, 1n, T0), "INVALID_AMOUNT");
    expectPoolCode(() => pool.swap("t", 0, 1, 0n, T0), "INVALID_AMOUNT");
    expectPoolCode(() => pool.swap("t", 0, 1, 1n, T0 - 1n), "TIME_REGRESSION");
    expectPoolCode(() => pool.removeLiquidity("stranger", 1n, T0), "INSUFFICIENT_SHARES");
    expectPoolCode(() => pool.swap("t", 0, 1, omerWorth(0, 10n), T0, omerWorth(1, 10n)), "SLIPPAGE");
  });

  it("shares are internal and non-transferable: they move only by add and remove", () => {
    const { pool } = rig(2);
    expect("transfer" in pool).toBe(false);
    expect(Object.getOwnPropertyNames(ReferencePool.prototype).filter((k) => /transfer|approve/i.test(k))).toEqual([]);
    const minted = pool.addLiquidity("alice", [omerWorth(0, 10n), omerWorth(1, 10n)], T0 + 1n);
    expect(pool.sharesOf("alice")).toBe(minted);
    pool.removeLiquidity("alice", minted, T0 + 2n);
    expect(pool.sharesOf("alice")).toBe(0n);
  });

  it("first deposit mints ⌊D⌋; a balanced deposit at parity mints in proportion", () => {
    const { pool, rates } = rig(3, 1_000n);
    const xp = xpOf(pool.balances, rates);
    expect(pool.supply).toBe(dBounds(xp, A).down);
    const before = pool.supply;
    const minted = pool.addLiquidity("bob", pool.balances.map((b) => b / 10n), T0 + 1n);
    // A proportional deposit pays no imbalance fee: within rounding of supply/10.
    const gap = before / 10n - minted;
    expect(gap <= 2n && gap >= -2n).toBe(true);
  });

  it("priced actions revert when rates are stale; proportional exits never do", () => {
    const { pool, oracle } = rig(3);
    const stale = T0 + oracle.policy.maxAge + 1n;
    expectPoolCode(() => pool.swap("t", 0, 1, omerWorth(0, 1n), stale), "STALE_RATE");
    expectPoolCode(() => pool.addLiquidity("lp", [omerWorth(0, 1n), 0n, 0n], stale), "STALE_RATE");
    const out = pool.removeLiquidity("lp", pool.sharesOf("lp") / 2n, stale);
    expect(out.every((x) => x > 0n)).toBe(true);
    oracle.push({ at: stale, fromKeeper: true, rates: oracle.state.rates! });
    expect(pool.swap("t", 0, 1, omerWorth(0, 1n), stale) > 0n).toBe(true);
  });

  it("at parity a small swap pays the input's OMER value less the fee, rounded against the trader", () => {
    const { pool, rates } = rig(3, 1_000_000n);
    const dx = omerWorth(0, 100n);
    const q = pool.quote(0, 1, dx, T0);
    const inOmer = (dx * rates[0]!) / WAD;
    const outOmer = ((q.dy + q.fee) * rates[1]!) / WAD;
    expect(outOmer <= inOmer).toBe(true);
    expect(Number(inOmer - outOmer) / Number(inOmer)).toBeLessThan(1e-5);
    expect(q.fee * WAD >= (q.dy + q.fee) * q.feeRate).toBe(true);
  });

  it("random operations: ⌊D⌋ per share never falls, and no round trip is free", () => {
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 25 }), (ops) => {
        const { pool, oracle } = rig(3, 1_000_000n);
        let t = T0;
        let prev = dPerShare(pool);
        for (const o of ops) {
          t += 60n;
          try {
            if (o.kind === "swap") {
              if (o.i === o.j) continue;
              const dx = omerWorth(o.i, o.omer);
              const dy = pool.swap("t", o.i, o.j, dx, t);
              const back = pool.quote(o.j, o.i, dy, t);
              expect(back.dy <= dx).toBe(true);
            } else if (o.kind === "add") {
              const amounts = o.omer.map((w, k) => omerWorth(k, w));
              if (amounts.every((x) => x === 0n)) continue;
              const minted = pool.addLiquidity("lp2", amounts, t);
              const out = pool.removeLiquidity("lp2", minted, t);
              expect(omerValue(pool, out) <= omerValue(pool, amounts)).toBe(true);
            } else if (o.kind === "remove") {
              const s = (pool.sharesOf("lp") * o.permille) / 1_000n;
              if (s > 0n) pool.removeLiquidity("lp", s, t);
            } else {
              const cur = oracle.state.rates!;
              const r = oracle.push({ at: t, fromKeeper: true, rates: cur.map((c, k) => c + (c * BigInt(o.moves[k]!)) / 10_000n) });
              if (r.accepted) {
                prev = dPerShare(pool);
                continue;
              }
            }
          } catch (error) {
            if (!(error instanceof Error && error.name === "PoolError")) throw error;
          }
          const now = dPerShare(pool);
          expect(now.d * prev.supply >= prev.d * now.supply).toBe(true);
          prev = now;
        }
      }),
      { numRuns: Math.max(20, RUNS / 4) },
    );
  });

  it("publishes a snapshot after every action and every accepted keeper push; write-offs ride along", () => {
    const { pool, oracle, rates } = rig(3);
    const seen: [PoolEvent["type"], PoolSnapshot][] = [];
    pool.subscribe((e, s) => seen.push([e.type, s]));
    pool.swap("t", 0, 1, omerWorth(0, 5n), T0 + 1n);
    const moved = rates.map((r, k) => (k === 0 ? r + r / 100n : r));
    oracle.push({ at: T0 + 60n, fromKeeper: true, rates: moved });
    oracle.push({ at: T0 + 61n, fromKeeper: true, rates: moved });
    pool.writeOff(2, pool.balances[2]! / 100n, T0 + 70n);
    expect(seen.map(([t]) => t)).toEqual(["Swap", "RateSync", "WriteOff"]);
    expect(seen[1]![1]).toMatchObject({ height: T0 + 60n, rates: moved });
    expect(seen[2]![1].writeOff).toEqual([0n, 0n, seen[2]![1].writeOff![2]]);
    expectPoolCode(() => pool.writeOff(2, pool.balances[2]!, T0 + 71n), "INVALID_AMOUNT");
  });

  it("an observer attached to the pool sees honest activity, rate pushes and write-offs without a share-price incident", () => {
    const { pool, oracle, rates } = rig(3);
    const o = new PriceObserver(config({ twapWindow: 600n, emaHalfLife: 300n, maxStale: 3_600n }));
    o.attach(pool);
    let t = T0;
    for (let k = 0; k < 30; k++) {
      t += 37n;
      pool.swap("t", k % 3, (k + 1) % 3, omerWorth(k % 3, BigInt(1_000 + k * 97)), t);
      if (k % 7 === 6) oracle.push({ at: t, fromKeeper: true, rates: rates.map((r, m) => r + (r * BigInt(((k + m) % 5) - 2)) / 1_000n) });
    }
    pool.writeOff(1, pool.balances[1]! / 50n, t + 1n);
    pool.removeLiquidity("lp", pool.sharesOf("lp") / 3n, t + 2n);
    expect(o.fault).toBeNull();
    expect(o.state.incidents.heights).toEqual([]);
    expect(o.state.writeOffs.heights).toEqual([t + 1n]);
    expect(o.state.rateChanges.heights.length).toBe(4);
    expect(o.readShare(t + 3n, 0).flags).toMatchObject({ writeOff: true, sharePriceIncident: false, rateChanged: true });
  });

  it("the fee hook sets the swap fee; out-of-range fees are refused", () => {
    const { pool } = rig(2);
    const dx = omerWorth(0, 100n);
    const base = pool.quote(0, 1, dx, T0);
    pool.setFeeHook(({ i }) => (i === 0 ? 10n ** 16n : 0n));
    const high = pool.quote(0, 1, dx, T0);
    expect(high.feeRate).toBe(10n ** 16n);
    expect(high.dy < base.dy).toBe(true);
    expect(pool.quote(1, 0, dx, T0).fee).toBe(0n);
    pool.setFeeHook(() => WAD);
    expectPoolCode(() => pool.quote(0, 1, dx, T0), "INVALID_CONFIG");
    pool.setFeeHook(null);
    expect(pool.quote(0, 1, dx, T0)).toEqual(base);
  });
});
