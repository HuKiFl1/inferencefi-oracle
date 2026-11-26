import { PriceObserver, monitorFeeHook, xpOf, type FeeParams, type OracleConfig } from "../src/index.js";
import { T0, WAD, config, omerWorth, rig } from "./helpers.js";

// Manipulation scenarios on the reference pool: three TEST coins, 1 000 000
// OMER of each, A = 200, 4 bps base fee, observer TWAP 300 s and EMA
// half-life 120 s. Costs are the attacker's net loss in OMER at the keeper
// rates; price moves are on pair (0, 1).

export const DEPTH = 1_000_000n;
export const BASE_FEE = 4n * 10n ** 14n;
export const FEES: FeeParams = { base: BASE_FEE, slope: WAD / 2n, maxFee: 10n ** 16n };
export const OBSERVER: OracleConfig = config({
  twapWindow: 300n,
  emaHalfLife: 120n,
  maxStale: 3_600n,
  maxDeviation: 5n * 10n ** 15n,
  minLiquidity: 0n,
});
/** Seconds between consecutive actions in the scenarios. */
export const STEP = 12n;

interface Setup {
  readonly pool: ReturnType<typeof rig>["pool"];
  readonly rates: readonly bigint[];
  readonly observer: PriceObserver;
  t: bigint;
}

function setup(dynamic: boolean): Setup {
  const { pool, rates } = rig(3, DEPTH, { baseFee: BASE_FEE });
  const observer = new PriceObserver(OBSERVER);
  observer.attach(pool);
  let t = T0;
  // Ten minutes of balanced two-way flow so TWAP and EMA are seeded at parity.
  for (let k = 0; k < 50; k++) {
    t += STEP;
    pool.swap("flow", 0, 1, omerWorth(0, 50n), t);
    pool.swap("flow", 1, 0, omerWorth(1, 50n), t);
  }
  if (dynamic) pool.setFeeHook(monitorFeeHook(observer, FEES));
  return { pool, rates, observer, t };
}

/** Float marginal price of coin 0 in coin 1 (the formula of spot.ts, at a float root of D); only used to size trades. */
function price01(xp: readonly bigint[], a: bigint): number {
  const n = xp.length;
  const x = xp.map(Number);
  const S = x.reduce((u, v) => u + v, 0);
  const P = x.reduce((u, v) => u * v, 1);
  const nn = n ** n;
  const A = Number(a);
  let d = S;
  for (let k = 0; k < 64; k++) {
    const g = (A * nn * S + d - A * nn * d) * nn * P - d ** (n + 1);
    const dg = (1 - A * nn) * nn * P - (n + 1) * d ** n;
    d -= g / dg;
  }
  const c = A * nn * nn * P;
  const e = d ** (n + 1);
  return ((c * x[0]! + e) * x[1]!) / ((c * x[1]! + e) * x[0]!);
}

/** Size of a 0→1 sale that moves the marginal price of 0 in 1 down by `bps` relative to now. */
function sizeFor(s: Setup, bps: bigint): bigint {
  const a = s.pool.config.A;
  const start = price01(xpOf(s.pool.balances, s.rates), a);
  const target = start * (1 - Number(bps) / 10_000);
  let lo = 1n;
  let hi = omerWorth(0, DEPTH * 2n);
  while (hi - lo > lo / 1_000n + 1n) {
    const mid = (lo + hi) / 2n;
    const dy = s.pool.quote(0, 1, mid, s.t).dy;
    const post = s.pool.balances.map((b, k) => (k === 0 ? b + mid : k === 1 ? b - dy : b));
    if (price01(xpOf(post, s.rates), a) > target) lo = mid;
    else hi = mid;
  }
  return hi;
}

class Wallet {
  readonly held = [0n, 0n, 0n];
  swap(s: Setup, i: number, j: number, dx: bigint): bigint {
    const dy = s.pool.swap("attacker", i, j, dx, s.t);
    this.held[i] = this.held[i]! - dx;
    this.held[j] = this.held[j]! + dy;
    return dy;
  }
  /** Net position in OMER-wei at the keeper rates (negative = loss). */
  value(rates: readonly bigint[]): bigint {
    return this.held.reduce((acc, b, k) => acc + (b * rates[k]!) / WAD, 0n);
  }
}

const shiftBps = (before: bigint, after: bigint) => (Number(before) - Number(after)) / 1e14;
const omer = (wei: bigint) => Number(wei) / 1e18;

export interface SpikeResult {
  readonly moveBps: number;
  readonly holdSeconds: number;
  readonly notionalOmer: number;
  readonly costOmer: number;
  /** How far the TWAP and EMA of (0 in 1) fell, read right after the buy-back, bps. */
  readonly twapShiftBps: number;
  readonly emaShiftBps: number;
  readonly failed: readonly string[];
}

/**
 * One manipulator, no arbitrage: sell coin 0 to push its price down by
 * `moveBps`, hold for `hold` seconds, buy back. The price is path
 * independent, so the round trip costs only fees; what the attacker buys is
 * a temporary dent in TWAP and EMA.
 */
export function spike(moveBps: bigint, hold: bigint, dynamic = false): SpikeResult {
  const s = setup(dynamic);
  const before = s.observer.peek(s.t + 1n, 0, 1);
  const w = new Wallet();
  s.t += STEP;
  const dx = sizeFor(s, moveBps);
  const got = w.swap(s, 0, 1, dx);
  s.t += hold;
  w.swap(s, 1, 0, got);
  const after = s.observer.peek(s.t + 1n, 0, 1);
  return {
    moveBps: Number(moveBps),
    holdSeconds: Number(hold),
    notionalOmer: omer((dx * s.rates[0]!) / WAD),
    costOmer: -omer(w.value(s.rates)),
    twapShiftBps: shiftBps(before.twap.down, after.twap.down),
    emaShiftBps: shiftBps(before.ema.down, after.ema.down),
    failed: after.failed,
  };
}

export interface SustainResult {
  readonly moveBps: number;
  readonly seconds: number;
  readonly dynamic: boolean;
  readonly costOmer: number;
  readonly attackerFeesOmer: number;
  readonly twapShiftBps: number;
  readonly emaShiftBps: number;
  readonly failed: readonly string[];
}

/**
 * The manipulator keeps pushing the price `moveBps` low for `seconds`
 * against an arbitrageur who restores it STEP seconds after each push. Each
 * round the attacker sells coin 0 (away from the keeper rates) and the
 * arbitrageur buys it back (toward), capturing the dislocation. With the
 * dynamic fee, the away leg pays base + slope·deviation once TWAP/EMA lean.
 */
export function sustained(moveBps: bigint, seconds: bigint, dynamic: boolean): SustainResult {
  const s = setup(dynamic);
  const before = s.observer.peek(s.t + 1n, 0, 1);
  const w = new Wallet();
  let fees = 0n;
  const end = s.t + seconds;
  while (s.t < end) {
    s.t += STEP;
    const dx = sizeFor(s, moveBps);
    const q = s.pool.quote(0, 1, dx, s.t);
    fees += (q.fee * s.rates[1]!) / WAD;
    w.swap(s, 0, 1, dx);
    s.t += STEP;
    s.pool.swap("arb", 1, 0, q.dy, s.t);
  }
  const after = s.observer.peek(s.t + 1n, 0, 1);
  return {
    moveBps: Number(moveBps),
    seconds: Number(seconds),
    dynamic,
    costOmer: -omer(w.value(s.rates)),
    attackerFeesOmer: omer(fees),
    twapShiftBps: shiftBps(before.twap.down, after.twap.down),
    emaShiftBps: shiftBps(before.ema.down, after.ema.down),
    failed: after.failed,
  };
}
