import fc from "fast-check";
import { expect } from "vitest";
import {
  KeeperRateOracle,
  OracleError,
  PoolError,
  ReferencePool,
  TEST_COINS,
  dBounds,
  omerRate,
  spotPriceBounds,
  xpOf,
  type OracleConfig,
  type OracleErrorCode,
  type PoolErrorCode,
  type PoolSnapshot,
  type PriceBounds,
  type RatePolicy,
} from "../src/index.js";

export const RUNS = Number(process.env.PROPERTY_RUNS ?? 200);

export const E18 = 10n ** 18n;
export const WAD = E18;
export const A = 200n;
export const T0 = 1_750_000_000n;

/** Defaults for tests: 3 coins, half-life 10, 20-unit TWAP, guards permissive unless a test tightens them. */
export function config(overrides: Partial<OracleConfig> = {}): OracleConfig {
  return {
    coins: 3,
    cardinality: 64,
    emaHalfLife: 10n,
    emaPriceCap: null,
    twapWindow: 20n,
    maxStale: 1_000n,
    minLiquidity: 0n,
    maxDeviation: WAD,
    quarantine: 100n,
    requireFinalized: false,
    ...overrides,
  };
}

/** A snapshot with every rate 1e18, so balances are normalized amounts. */
export function snap(height: bigint, balances: readonly bigint[], extra: Partial<PoolSnapshot> = {}): PoolSnapshot {
  const rates = balances.map(() => E18);
  return { height, balances, rates, supply: balances.reduce((a, b) => a + b, 0n), A, ...extra };
}

/** Exact spot bracket of a snapshot (i in j). */
export function spotOf(s: PoolSnapshot, i: number, j: number): PriceBounds {
  const xp = xpOf(s.balances, s.rates);
  return spotPriceBounds(xp, s.A, dBounds(xp, s.A), i, j);
}

export function expectCode(fn: () => unknown, code: OracleErrorCode): OracleError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected OracleError ${code}`).toBeInstanceOf(OracleError);
  expect((caught as OracleError).code, (caught as Error).message).toBe(code);
  return caught as OracleError;
}

export function expectPoolCode(fn: () => unknown, code: PoolErrorCode): PoolError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected PoolError ${code}`).toBeInstanceOf(PoolError);
  expect((caught as PoolError).code, (caught as Error).message).toBe(code);
  return caught as PoolError;
}

export function within(p: PriceBounds, v: bigint): boolean {
  return p.down <= v && v <= p.up;
}

// ---------------------------------------------------------------- random snapshot sequences

/** Snapshot steps: `dh` clock units after the previous one (0 = same height), 3 balances. */
export const steps = (min = 2, max = 40) =>
  fc.array(
    fc.record({
      dh: fc.integer({ min: 0, max: 4 }),
      balances: fc.array(fc.bigInt({ min: 10n ** 20n, max: 10n ** 24n }), { minLength: 3, maxLength: 3 }),
    }),
    { minLength: min, maxLength: max },
  );

export function toSnapshots(xs: readonly { dh: number; balances: bigint[] }[], start = 10n): PoolSnapshot[] {
  let h = start;
  return xs.map((x, k) => {
    if (k > 0) h += BigInt(x.dh);
    return snap(h, x.balances);
  });
}

/** Reference model: the last snapshot of every active height. */
export function closes(snapshots: readonly PoolSnapshot[]): Map<bigint, PoolSnapshot> {
  const m = new Map<bigint, PoolSnapshot>();
  for (const s of snapshots) m.set(s.height, s);
  return m;
}

/** Reference model: the closing snapshot governing time t (latest active height <= t), or undefined. */
export function governing(c: Map<bigint, PoolSnapshot>, t: bigint): PoolSnapshot | undefined {
  let best: PoolSnapshot | undefined;
  for (const [h, s] of c) if (h <= t && (best === undefined || h > best.height)) best = s;
  return best;
}

// ---------------------------------------------------------------- reference pool rigs

export const SYMBOLS = TEST_COINS.map((c) => c.symbol);

/** Feed rates of the first n TEST coins. */
export function feedRates(n: number): bigint[] {
  return TEST_COINS.slice(0, n).map((c) => omerRate(c.quote));
}

/** Native amount of TEST coin k worth `omer` whole OMER at its feed rate. */
export function omerWorth(k: number, omer: bigint): bigint {
  return (omer * E18 * E18) / (feedRates(k + 1)[k] as bigint);
}

export function policyFor(rates: readonly bigint[], overrides: Partial<RatePolicy> = {}): RatePolicy {
  return {
    coins: rates.length,
    floor: rates.map((r) => r / 2n),
    ceiling: rates.map((r) => r * 2n),
    maxStepBps: 500n,
    minGap: 60n,
    maxAge: 3_600n,
    ...overrides,
  };
}

export interface Rig {
  readonly oracle: KeeperRateOracle;
  readonly pool: ReferencePool;
  readonly rates: readonly bigint[];
}

/**
 * n TEST coins at their feed rates, rates pushed at T0, and `depth` whole
 * OMER of each coin deposited by "lp" at T0.
 */
export function rig(n = 3, depth = 1_000_000n, opts: { A?: bigint; baseFee?: bigint; policy?: Partial<RatePolicy> } = {}): Rig {
  const rates = feedRates(n);
  const oracle = new KeeperRateOracle(policyFor(rates, opts.policy));
  oracle.push({ at: T0, fromKeeper: true, rates });
  const pool = new ReferencePool({ symbols: SYMBOLS.slice(0, n), A: opts.A ?? A, baseFee: opts.baseFee ?? 4n * 10n ** 14n }, oracle);
  pool.addLiquidity("lp", rates.map((_, k) => omerWorth(k, depth)), T0);
  return { oracle, pool, rates };
}
