import { BPS, WAD } from "./constants.js";
import { OracleError } from "./errors.js";
import { divUp, max, min } from "./fixed.js";
import { maxReachable, minReachable, pricedCheck, pushRates, type PricedRejection, type RatePolicy, type RateState } from "./rate-policy.js";
import { peek } from "./reads.js";
import { pairIndex, toNativePrice, type PriceBounds } from "./spot.js";
import type { Height, OracleConfig, OracleState } from "./types.js";

// Read-only monitor over a PriceObserver's state. It never changes pool or
// oracle state; it reports how far the pool's smoothed price sits from the
// keeper's rates, the fee a dynamic-fee pool would charge, and when a pending
// keeper push is worth front-running.

/** Where the pool's smoothed price of coin i (in j) sits relative to the keeper rates. */
export type Lean = "above" | "below" | "parity";

/** Whether a swap moves the pool toward the keeper rates, away from them, or neither is provable. */
export type Direction = "toward" | "away" | "flat";

export interface DeviationReport {
  readonly height: Height;
  readonly i: number;
  readonly j: number;
  /** Normalized TWAP and EMA of the marginal price of i in j: 1e18 means the pool agrees with the keeper rates. */
  readonly twap: PriceBounds;
  readonly ema: PriceBounds;
  /** Keeper rates the comparison uses (rate_i, rate_j). */
  readonly rateI: bigint;
  readonly rateJ: bigint;
  /** rate_i·1e18/rate_j: the keeper's price of one native unit of i in native units of j. */
  readonly keeperPrice: PriceBounds;
  /** The pool's implied native prices: normalized price · rate_i/rate_j. */
  readonly impliedTwap: PriceBounds;
  readonly impliedEma: PriceBounds;
  /** Upper bound of |p − 1| over the TWAP and EMA brackets, 1e18 precision. */
  readonly deviation: bigint;
  readonly lean: Lean;
  /** Observer guards that failed (STALE, LOW_LIQUIDITY, DEVIATION). */
  readonly failed: readonly string[];
}

function devUp(b: PriceBounds): bigint {
  return max(max(b.up - WAD, WAD - b.down), 0n);
}

function leanOf(b: PriceBounds): Lean | null {
  if (b.down > WAD) return "above";
  if (b.up < WAD) return "below";
  return null;
}

/**
 * Compares the pool's TWAP and EMA (normalized, so each interval is measured
 * against the rates in effect during it) with parity. `rates` defaults to
 * the rates of the latest snapshot. The lean comes from the EMA when its
 * bracket excludes parity, else from the TWAP, else it is parity.
 */
export function deviationReport(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, rates?: readonly bigint[]): DeviationReport {
  pairIndex(config.coins, i, j);
  const r = peek(state, config, h, i, j);
  const live = rates ?? state.head?.rates;
  const rateI = live?.[i];
  const rateJ = live?.[j];
  if (rateI === undefined || rateJ === undefined || rateI < 1n || rateJ < 1n) throw new OracleError("INVALID_QUERY", "keeper rates must cover both coins");
  return Object.freeze({
    height: h,
    i,
    j,
    twap: r.twap,
    ema: r.ema,
    rateI,
    rateJ,
    keeperPrice: { down: (rateI * WAD) / rateJ, up: divUp(rateI * WAD, rateJ) },
    impliedTwap: toNativePrice(r.twap, rateI, rateJ),
    impliedEma: toNativePrice(r.ema, rateI, rateJ),
    deviation: max(devUp(r.twap), devUp(r.ema)),
    lean: leanOf(r.ema) ?? leanOf(r.twap) ?? "parity",
    failed: r.failed,
  });
}

/**
 * Direction of selling coin `sell` into the pool, for a report on pair (i, j).
 * Selling i lowers the price of i in j, so it is toward the keeper rates when
 * the pool prices i above them.
 */
export function directionOf(report: DeviationReport, sell: number): Direction {
  if (sell !== report.i && sell !== report.j) throw new OracleError("INVALID_QUERY", "sell must be one of the report's coins");
  if (report.lean === "parity") return "flat";
  const sellingI = sell === report.i;
  return (report.lean === "above") === sellingI ? "toward" : "away";
}

export interface FeeParams {
  /** Fee when the swap moves toward the keeper rates or the direction is flat, 1e18 = 100%. */
  readonly base: bigint;
  /** Extra fee per unit of deviation when moving away: base + slope·deviation. */
  readonly slope: bigint;
  /** Hard cap, and the fee charged when the monitor cannot vouch for the price. */
  readonly maxFee: bigint;
}

export function validateFeeParams(p: FeeParams): void {
  const ok = typeof p.base === "bigint" && typeof p.slope === "bigint" && typeof p.maxFee === "bigint";
  if (!ok || p.base < 0n || p.slope < 0n || p.maxFee < p.base || p.maxFee >= WAD) {
    throw new OracleError("INVALID_CONFIG", "fee params need 0 <= base <= maxFee < 1e18 and slope >= 0");
  }
}

/** base when toward or flat; min(maxFee, base + ⌈slope·deviation/1e18⌉) when away. */
export function dynamicFee(params: FeeParams, deviation: bigint, direction: Direction): bigint {
  validateFeeParams(params);
  if (direction !== "away") return params.base;
  return min(params.maxFee, params.base + divUp(params.slope * deviation, WAD));
}

export interface FeeQuote {
  readonly fee: bigint;
  readonly direction: Direction | "unknown";
  readonly deviation: bigint | null;
  /** Why the fee fell back to maxFee, or null. */
  readonly fallback: string | null;
}

/**
 * Fee for selling i for j at H. Falls back to maxFee when the observer cannot
 * produce a guarded TWAP/EMA (no data, unpriceable, or a failed guard), so a
 * stale or manipulated reading never earns the base fee.
 */
export function feeQuote(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, params: FeeParams): FeeQuote {
  validateFeeParams(params);
  let report: DeviationReport;
  try {
    report = deviationReport(state, config, h, i, j);
  } catch (error) {
    if (!(error instanceof OracleError)) throw error;
    return { fee: params.maxFee, direction: "unknown", deviation: null, fallback: error.code };
  }
  if (report.failed.length > 0) return { fee: params.maxFee, direction: "unknown", deviation: report.deviation, fallback: report.failed.join(",") };
  const direction = directionOf(report, i);
  return { fee: dynamicFee(params, report.deviation, direction), direction, deviation: report.deviation, fallback: null };
}

/** A pool fee hook driven by an observer: plug into `ReferencePool.setFeeHook`. */
export function monitorFeeHook(observer: { readonly state: OracleState; readonly config: OracleConfig }, params: FeeParams): (ctx: { i: number; j: number; now: Height }) => bigint {
  validateFeeParams(params);
  return ({ i, j, now }) => feeQuote(observer.state, observer.config, now, i, j, params).fee;
}

// ---------------------------------------------------------------- front-running

export type Blocker = "MIN_GAP" | "MAX_STEP" | "OUT_OF_BOUNDS" | "STALE";

export interface PairWindow {
  readonly i: number;
  readonly j: number;
  /** Upper bound of the relative move in the price of i in j the pending push makes, either way, in bps (rounded up). */
  readonly jumpBps: bigint;
  /** Round-trip fee (i→j plus j→i) in bps, rounded down. */
  readonly roundTripFeeBps: bigint;
  /** Priced actions are allowed now and the jump exceeds the round-trip fee. */
  readonly open: boolean;
}

export interface FrontRunReport {
  readonly now: Height;
  readonly pricedNow: boolean;
  readonly pricedReason: PricedRejection | null;
  readonly pairs: readonly PairWindow[];
  /** Some pair is open. */
  readonly open: boolean;
  /** Policy rules that keep the keeper from closing the gap with one push now. */
  readonly blockedBy: readonly Blocker[];
  /** Whether a keeper push of the feed rates would be accepted at `now`. */
  readonly pushableNow: boolean;
  /** Accepted pushes needed to reach the feed rates, or null when they lie outside the bounds. */
  readonly pushesNeeded: number | null;
  /** Earliest time the on-chain rates can equal the feed, or null if never under the policy. */
  readonly closesNoEarlierThan: Height | null;
  /** First time priced actions revert STALE with no further push, or null before the first push. */
  readonly stalesAt: Height | null;
}

export interface FrontRunInput {
  readonly policy: RatePolicy;
  readonly state: RateState;
  /** Off-chain feed rates (omerRate of the latest quotes) the keeper is about to push. */
  readonly feed: readonly bigint[];
  readonly now: Height;
  /** Fee for selling i for j, 1e18 = 100% (e.g. from feeQuote). */
  readonly fee: (i: number, j: number) => bigint;
}

const MAX_PLANNED_PUSHES = 10_000;

function pushesToReach(policy: RatePolicy, from: readonly bigint[], target: readonly bigint[]): number | null {
  if (target.some((t, k) => t < (policy.floor[k] as bigint) || t > (policy.ceiling[k] as bigint))) return null;
  let current = from.slice();
  for (let steps = 0; steps <= MAX_PLANNED_PUSHES; steps++) {
    if (current.every((c, k) => c === target[k])) return steps;
    current = current.map((c, k) => {
      const t = target[k] as bigint;
      return t > c ? min(t, maxReachable(policy, c, k)) : max(t, minReachable(policy, c, k));
    });
  }
  return null;
}

/**
 * Flags windows in which a trader who sees the keeper's next push can buy the
 * coin about to be re-rated up before the push and sell it after. Per unit,
 * the gain is bounded by the rate jump and the cost is at least the
 * round-trip fee, so a pair is open when jumpBps > roundTripFeeBps and priced
 * actions are allowed. Price impact is ignored, so this over-reports: an open
 * window is a necessary condition for profit, not a sufficient one.
 */
export function frontRunWindow(input: FrontRunInput): FrontRunReport {
  const { policy, state, feed, now } = input;
  const n = policy.coins;
  if (!Array.isArray(feed) || feed.length !== n || feed.some((f) => typeof f !== "bigint" || f < 1n)) {
    throw new OracleError("INVALID_QUERY", `feed must be ${n} rates >= 1`);
  }
  const priced = pricedCheck(policy, state, now);
  const onchain = state.rates;
  const pairs: PairWindow[] = [];
  if (onchain !== null) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const ri = onchain[i] as bigint;
        const rj = onchain[j] as bigint;
        const fi = feed[i] as bigint;
        const fj = feed[j] as bigint;
        const a = fi * rj;
        const b = ri * fj;
        const jumpBps = divUp((a > b ? a - b : b - a) * BPS, min(a, b));
        const roundTripFeeBps = ((input.fee(i, j) + input.fee(j, i)) * BPS) / WAD;
        pairs.push({ i, j, jumpBps, roundTripFeeBps, open: priced.ok && jumpBps > roundTripFeeBps });
      }
    }
  }
  const pushableNow = pushRates(policy, state, { at: now, fromKeeper: true, rates: feed }).accepted;
  const pushesNeeded = onchain === null ? (pushesToReach(policy, feed, feed) === null ? null : 1) : pushesToReach(policy, onchain, feed);
  const blockedBy: Blocker[] = [];
  const gapEnds = state.lastUpdate === null ? now : state.lastUpdate + policy.minGap;
  if (onchain !== null && now < gapEnds) blockedBy.push("MIN_GAP");
  if (pushesNeeded === null) blockedBy.push("OUT_OF_BOUNDS");
  else if (pushesNeeded > 1) blockedBy.push("MAX_STEP");
  if (!priced.ok && priced.reason === "STALE") blockedBy.push("STALE");
  let closesNoEarlierThan: Height | null = null;
  if (pushesNeeded === 0) closesNoEarlierThan = now;
  else if (pushesNeeded !== null) closesNoEarlierThan = max(now, gapEnds) + BigInt(pushesNeeded - 1) * policy.minGap;
  return Object.freeze({
    now,
    pricedNow: priced.ok,
    pricedReason: priced.ok ? null : priced.reason,
    pairs: Object.freeze(pairs),
    open: pairs.some((p) => p.open),
    blockedBy: Object.freeze(blockedBy),
    pushableNow,
    pushesNeeded,
    closesNoEarlierThan,
    stalesAt: state.lastUpdate === null ? null : state.lastUpdate + policy.maxAge + 1n,
  });
}
