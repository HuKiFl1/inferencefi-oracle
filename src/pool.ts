import { MAX_COINS, MIN_COINS, WAD } from "./constants.js";
import { divUp, isqrt } from "./fixed.js";
import { dBounds, invariantResidual, xpOf } from "./invariant.js";
import type { KeeperRateOracle, PricedRejection } from "./rate-policy.js";
import type { Height, PoolSnapshot } from "./types.js";

// Reference StablePool: 2..4 OMER-normalized coins, internal non-transferable
// shares, rates read from a keeper-push RateOracle. It exists so the observer,
// the monitor and the manipulation tests have a pool to run against. It is an
// independent model written from the StableSwap paper, not a mirror of the
// product's Solidity pool; where the two differ, the Solidity pool is
// authoritative and the vectors here should be regenerated against it.

export type PoolErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_AMOUNT"
  | "TIME_REGRESSION"
  | "NO_RATE"
  | "STALE_RATE"
  | "EMPTY_POOL"
  | "INSUFFICIENT_SHARES"
  | "INSUFFICIENT_LIQUIDITY"
  | "SLIPPAGE";

export class PoolError extends Error {
  readonly code: PoolErrorCode;
  constructor(code: PoolErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "PoolError";
    this.code = code;
  }
}

export interface PoolConfig {
  /** TEST mock symbols, e.g. ["tFLOP", "tPEARL"]. */
  readonly symbols: readonly string[];
  /** Amplification A (integer, >= 1). */
  readonly A: bigint;
  /** Base swap fee, 1e18 = 100%. */
  readonly baseFee: bigint;
}

export interface FeeContext {
  readonly i: number;
  readonly j: number;
  readonly now: Height;
}

/** Returns the fee (1e18 = 100%) for a swap; the monitor's dynamic fee plugs in here. */
export type FeeHook = (ctx: FeeContext) => bigint;

export type PoolEvent =
  | { readonly type: "AddLiquidity"; readonly provider: string; readonly amounts: readonly bigint[]; readonly fees: readonly bigint[]; readonly minted: bigint }
  | { readonly type: "RemoveLiquidity"; readonly provider: string; readonly shares: bigint; readonly amounts: readonly bigint[] }
  | { readonly type: "Swap"; readonly trader: string; readonly i: number; readonly j: number; readonly dx: bigint; readonly dy: bigint; readonly fee: bigint; readonly feeRate: bigint }
  | { readonly type: "WriteOff"; readonly coin: number; readonly amount: bigint }
  | { readonly type: "RateSync"; readonly rates: readonly bigint[] };

export type PoolListener = (event: PoolEvent, snapshot: PoolSnapshot) => void;

export interface SwapQuote {
  /** Native units of j paid out, after the fee. */
  readonly dy: bigint;
  /** Fee kept by the pool, native units of j. */
  readonly fee: bigint;
  readonly feeRate: bigint;
}

const isBigint = (v: unknown): v is bigint => typeof v === "bigint";

/**
 * Smallest y >= 1 with G(x with x_j = y, D) >= 0. With the other coins fixed,
 * G is quadratic in y:
 *
 *   G(y) = α·y² + β·y − D^(n+1),
 *   α = A·n²ⁿ·P',  β = (A·nⁿ·S' + D − A·nⁿ·D)·nⁿ·P',
 *
 * where S' and P' are the sum and product of the other coins. α > 0, so the
 * positive root is (−β + √(β² + 4α·D^(n+1)))/(2α); the integer square root
 * puts us within one of it and the exact residual settles the last step.
 */
export function solveY(xp: readonly bigint[], a: bigint, d: bigint, j: number): bigint {
  const n = BigInt(xp.length);
  const nn = n ** n;
  let s = 0n;
  let p = 1n;
  xp.forEach((x, k) => {
    if (k !== j) {
      s += x;
      p *= x;
    }
  });
  const alpha = a * nn * nn * p;
  const beta = (a * nn * s + d - a * nn * d) * nn * p;
  const c = d ** (n + 1n);
  const disc = isqrt(beta * beta + 4n * alpha * c);
  const num = disc - beta;
  let y = num > 0n ? num / (2n * alpha) : 0n;
  if (y < 1n) y = 1n;
  const g = (v: bigint): bigint => invariantResidual(xp.map((x, k) => (k === j ? v : x)), d, a);
  // G(0) = −D^(n+1) < 0 and G is an upward quadratic in y, so its sign on y ≥ 0
  // changes once. Gallop from the estimate to a bracket g(lo) < 0 ≤ g(hi), then
  // bisect: two or three evaluations normally, logarithmic in the worst case.
  let lo: bigint;
  let hi: bigint;
  let step = 1n;
  if (g(y) >= 0n) {
    hi = y;
    lo = hi - step;
    while (lo > 0n && g(lo) >= 0n) {
      hi = lo;
      step *= 2n;
      lo = hi - step;
    }
    if (lo < 0n) lo = 0n;
  } else {
    lo = y;
    hi = lo + step;
    while (g(hi) < 0n) {
      lo = hi;
      step *= 2n;
      hi = lo + step;
    }
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (g(mid) >= 0n) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Rounding: every step rounds against the user. Normalization floors, the
 * invariant a trade must preserve is ⌈D⌉, the output reserve is the smallest
 * integer that keeps the invariant, conversion back to native floors and the
 * fee rounds up. Deposits measure the old invariant at ⌈D⌉ and the new one at
 * ⌊D⌋ and mint rounded down.
 */
export class ReferencePool {
  readonly config: PoolConfig;
  readonly oracle: KeeperRateOracle;
  #balances: bigint[];
  #supply = 0n;
  #shares = new Map<string, bigint>();
  #now: Height = 0n;
  #feeHook: FeeHook;
  #listeners = new Set<PoolListener>();

  constructor(config: PoolConfig, oracle: KeeperRateOracle) {
    const n = config.symbols.length;
    if (n < MIN_COINS || n > MAX_COINS) throw new PoolError("INVALID_CONFIG", `a pool has ${MIN_COINS}..${MAX_COINS} coins`);
    if (oracle.policy.coins !== n) throw new PoolError("INVALID_CONFIG", "the rate oracle must cover every coin");
    if (!isBigint(config.A) || config.A < 1n) throw new PoolError("INVALID_CONFIG", "A must be a bigint >= 1");
    if (!isBigint(config.baseFee) || config.baseFee < 0n || config.baseFee >= WAD) throw new PoolError("INVALID_CONFIG", "baseFee must be in [0, 1e18)");
    this.config = Object.freeze({ ...config, symbols: Object.freeze([...config.symbols]) });
    this.oracle = oracle;
    this.#balances = new Array<bigint>(n).fill(0n);
    const fee = config.baseFee;
    this.#feeHook = () => fee;
    oracle.subscribe((state) => {
      if (state.rates !== null && state.lastUpdate !== null && this.#supply > 0n) {
        if (state.lastUpdate > this.#now) this.#now = state.lastUpdate;
        this.#emit({ type: "RateSync", rates: state.rates });
      }
    });
  }

  get coins(): number {
    return this.config.symbols.length;
  }

  get balances(): readonly bigint[] {
    return this.#balances.slice();
  }

  get supply(): bigint {
    return this.#supply;
  }

  get now(): Height {
    return this.#now;
  }

  /** Internal shares of `holder`. There is no transfer: shares move only by add and remove. */
  sharesOf(holder: string): bigint {
    return this.#shares.get(holder) ?? 0n;
  }

  setFeeHook(hook: FeeHook | null): void {
    const fee = this.config.baseFee;
    this.#feeHook = hook ?? (() => fee);
  }

  subscribe(listener: PoolListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The snapshot an observer sees for the current state, at the current time. */
  snapshot(writeOff?: readonly bigint[]): PoolSnapshot {
    const rates = this.oracle.state.rates ?? new Array<bigint>(this.coins).fill(1n);
    const base = { height: this.#now, balances: this.balances, rates: [...rates], supply: this.#supply, A: this.config.A };
    return writeOff === undefined ? base : { ...base, writeOff };
  }

  #emit(event: PoolEvent, writeOff?: readonly bigint[]): void {
    const snap = this.snapshot(writeOff);
    for (const l of [...this.#listeners]) l(event, snap);
  }

  #checkTime(now: Height): void {
    if (!isBigint(now) || now < this.#now) throw new PoolError("TIME_REGRESSION", `time ${String(now)} is before ${this.#now}`);
  }

  #advance(now: Height): void {
    this.#checkTime(now);
    this.#now = now;
  }

  #pricedRates(now: Height): readonly bigint[] {
    const check = this.oracle.priced(now);
    if (!check.ok) {
      const code: Record<PricedRejection, PoolErrorCode> = { NO_RATE: "NO_RATE", STALE: "STALE_RATE" };
      throw new PoolError(code[check.reason], `rates cannot price an action at ${now}`);
    }
    return this.oracle.state.rates as readonly bigint[];
  }

  #amounts(amounts: readonly bigint[]): void {
    if (!Array.isArray(amounts) || amounts.length !== this.coins || !amounts.every((x) => isBigint(x) && x >= 0n)) {
      throw new PoolError("INVALID_AMOUNT", `amounts must be ${this.coins} bigints >= 0`);
    }
  }

  #coin(k: number): void {
    if (!Number.isInteger(k) || k < 0 || k >= this.coins) throw new PoolError("INVALID_AMOUNT", `coin ${k} out of range`);
  }

  /** Priced. Fee on each coin's deviation from a proportional deposit, kept by the pool. */
  addLiquidity(provider: string, amounts: readonly bigint[], now: Height, minShares = 0n): bigint {
    this.#checkTime(now);
    this.#amounts(amounts);
    if (amounts.every((x) => x === 0n)) throw new PoolError("INVALID_AMOUNT", "deposit nothing");
    const rates = this.#pricedRates(now);
    const a = this.config.A;
    const after = this.#balances.map((b, k) => b + (amounts[k] as bigint));
    const xp1 = xpOf(after, rates);
    let minted: bigint;
    let feesNative = new Array<bigint>(this.coins).fill(0n);
    if (this.#supply === 0n) {
      if (xp1.some((x) => x <= 0n)) throw new PoolError("INVALID_AMOUNT", "the first deposit must fund every coin");
      minted = dBounds(xp1, a).down;
    } else {
      const xp0 = xpOf(this.#balances, rates);
      if (xp0.some((x) => x <= 0n) || xp1.some((x) => x <= 0n)) throw new PoolError("EMPTY_POOL", "a coin has no normalized balance");
      const d0 = dBounds(xp0, a).up;
      const d1 = dBounds(xp1, a).down;
      const fee = this.config.baseFee;
      const feesXp = xp1.map((x, k) => {
        const ideal = ((xp0[k] as bigint) * d1) / d0;
        const diff = x > ideal ? x - ideal : ideal - x;
        return divUp(diff * fee, WAD);
      });
      const xp2 = xp1.map((x, k) => x - (feesXp[k] as bigint));
      if (xp2.some((x) => x <= 0n)) throw new PoolError("INVALID_AMOUNT", "deposit too unbalanced");
      const d2 = dBounds(xp2, a).down;
      minted = d2 > d0 ? (this.#supply * (d2 - d0)) / d0 : 0n;
      feesNative = feesXp.map((f, k) => divUp(f * WAD, rates[k] as bigint));
    }
    if (minted <= 0n) throw new PoolError("INVALID_AMOUNT", "deposit mints no shares");
    if (minted < minShares) throw new PoolError("SLIPPAGE", `mints ${minted} < ${minShares}`);
    this.#advance(now);
    this.#balances = after;
    this.#supply += minted;
    this.#shares.set(provider, this.sharesOf(provider) + minted);
    this.#emit({ type: "AddLiquidity", provider, amounts: [...amounts], fees: feesNative, minted });
    return minted;
  }

  /** Not priced: proportional exit, rounded down, never reverts on rate staleness. */
  removeLiquidity(provider: string, shares: bigint, now: Height): readonly bigint[] {
    this.#checkTime(now);
    if (!isBigint(shares) || shares <= 0n) throw new PoolError("INVALID_AMOUNT", "shares must be a bigint > 0");
    if (shares > this.sharesOf(provider)) throw new PoolError("INSUFFICIENT_SHARES", `${provider} holds ${this.sharesOf(provider)} shares`);
    this.#advance(now);
    const out = this.#balances.map((b) => (b * shares) / this.#supply);
    this.#balances = this.#balances.map((b, k) => b - (out[k] as bigint));
    this.#supply -= shares;
    this.#shares.set(provider, this.sharesOf(provider) - shares);
    this.#emit({ type: "RemoveLiquidity", provider, shares, amounts: out });
    return out;
  }

  /** Output for selling dx of coin i for coin j at the current rates (priced; no state change). */
  quote(i: number, j: number, dx: bigint, now: Height): SwapQuote {
    this.#checkTime(now);
    this.#coin(i);
    this.#coin(j);
    if (i === j) throw new PoolError("INVALID_AMOUNT", "i and j must differ");
    if (!isBigint(dx) || dx <= 0n) throw new PoolError("INVALID_AMOUNT", "dx must be a bigint > 0");
    if (this.#supply === 0n) throw new PoolError("EMPTY_POOL", "pool has no liquidity");
    const rates = this.#pricedRates(now);
    const a = this.config.A;
    const xp = xpOf(this.#balances, rates);
    if (xp.some((x) => x <= 0n)) throw new PoolError("EMPTY_POOL", "a coin has no normalized balance");
    const d = dBounds(xp, a).up;
    const moved = xp.map((x, k) => (k === i ? x + (dx * (rates[i] as bigint)) / WAD : x));
    const y = solveY(moved, a, d, j);
    const xj = xp[j] as bigint;
    if (y >= xj) throw new PoolError("INVALID_AMOUNT", "trade too small to pay out");
    const gross = ((xj - y) * WAD) / (rates[j] as bigint);
    const feeRate = this.#feeHook({ i, j, now });
    if (!isBigint(feeRate) || feeRate < 0n || feeRate >= WAD) throw new PoolError("INVALID_CONFIG", "fee hook must return a fee in [0, 1e18)");
    const fee = divUp(gross * feeRate, WAD);
    const dy = gross - fee;
    if (dy <= 0n) throw new PoolError("INVALID_AMOUNT", "trade too small to pay out");
    if (dy >= (this.#balances[j] as bigint)) throw new PoolError("INSUFFICIENT_LIQUIDITY", "pool cannot pay out");
    return { dy, fee, feeRate };
  }

  /** Priced. Sells dx of coin i for coin j. */
  swap(trader: string, i: number, j: number, dx: bigint, now: Height, minDy = 0n): bigint {
    const q = this.quote(i, j, dx, now);
    if (q.dy < minDy) throw new PoolError("SLIPPAGE", `pays ${q.dy} < ${minDy}`);
    this.#advance(now);
    this.#balances[i] = (this.#balances[i] as bigint) + dx;
    this.#balances[j] = (this.#balances[j] as bigint) - q.dy;
    this.#emit({ type: "Swap", trader, i, j, dx, dy: q.dy, fee: q.fee, feeRate: q.feeRate });
    return q.dy;
  }

  /**
   * Impairment: a channel-backed credit settles short and `amount` of coin k
   * leaves the pool without shares being burned. Every holder bears it pro
   * rata; the snapshot carries it so observers count the share-price drop as
   * explained.
   */
  writeOff(coin: number, amount: bigint, now: Height): void {
    this.#checkTime(now);
    this.#coin(coin);
    if (!isBigint(amount) || amount <= 0n || amount >= (this.#balances[coin] as bigint)) {
      throw new PoolError("INVALID_AMOUNT", "write-off must be positive and below the balance");
    }
    this.#advance(now);
    this.#balances[coin] = (this.#balances[coin] as bigint) - amount;
    const w = new Array<bigint>(this.coins).fill(0n);
    w[coin] = amount;
    this.#emit({ type: "WriteOff", coin, amount }, w);
  }
}
