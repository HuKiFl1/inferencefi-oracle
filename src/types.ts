import type { DBounds } from "./invariant.js";
import type { PriceBounds } from "./spot.js";

/**
 * The observer's clock: a non-decreasing integer supplied by the caller. On
 * HyperEVM use the block timestamp in seconds. Several blocks with the same
 * timestamp then count as one interval, which is strictly more conservative
 * for the same-interval rules. A block number works too; every duration in
 * the config is then in blocks.
 */
export type Height = bigint;

/**
 * The state of a StablePool after one committed transaction (or one per
 * block): OMER rates in effect, balances, share supply and A. The observer
 * consumes snapshots in chain order.
 */
export interface PoolSnapshot {
  readonly height: Height;
  /** Pool balances, native units. */
  readonly balances: readonly bigint[];
  /** OMER rates in effect (keeper-pushed), 1e18 precision: normalized = balance·rate/1e18 OMER. */
  readonly rates: readonly bigint[];
  /** Internal share supply. */
  readonly supply: bigint;
  /** Amplification A (integer, >= 1). */
  readonly A: bigint;
  /** Optional invariant reported by the pool, checked against the exact invariant (± D_TOLERANCE). */
  readonly D?: bigint;
  /**
   * Native amounts per coin written off the pool by this transaction (an
   * impaired channel-backed credit: escrow reclaimed short). It is what lets a
   * share-price decrease count as explained.
   */
  readonly writeOff?: readonly bigint[];
}

export interface OracleConfig {
  /** Number of pool coins, 2..4. */
  readonly coins: number;
  /** Target ring-buffer size (observations), 1..65535. */
  readonly cardinality: number;
  /** EMA half-life, in clock units. */
  readonly emaHalfLife: bigint;
  /** Cap applied to each price before it enters the EMA, or null for none. */
  readonly emaPriceCap: bigint | null;
  /** Default TWAP window, in clock units. */
  readonly twapWindow: bigint;
  /** Reads revert with STALE when the last completed interval started more than this long ago. */
  readonly maxStale: bigint;
  /** Minimum ⌊D⌋ (normalized OMER units) over every interval of a read window, else LOW_LIQUIDITY. */
  readonly minLiquidity: bigint;
  /** Circuit breaker: maximum |TWAP − EMA| / min(TWAP, EMA), 1e18 = 100%. */
  readonly maxDeviation: bigint;
  /** Share-price reads revert for this long after an unexplained share-price decrease. */
  readonly quarantine: bigint;
  /** Accept only snapshots at or below the finalized height recorded with `finalize` (NOT_FINALIZED otherwise). */
  readonly requireFinalized: boolean;
}

/** Everything the observer derives from one snapshot. Reads use the last one of each completed interval. */
export interface BlockState {
  readonly height: Height;
  readonly balances: readonly bigint[];
  readonly rates: readonly bigint[];
  readonly supply: bigint;
  readonly A: bigint;
  /** null when some normalized balance or the supply is zero. */
  readonly priced: PricedState | null;
}

export interface PricedState {
  readonly xp: readonly bigint[];
  readonly d: DBounds;
  /** Marginal price brackets per ordered pair (pairIndex), normalized units. */
  readonly spot: readonly PriceBounds[];
  /** Share price D·1e18/supply, bracketed. */
  readonly sharePrice: PriceBounds;
}

/**
 * One ring-buffer entry, written at the first snapshot with height `height`.
 * It closes the interval [from, height), over which the closing state of
 * `from` (the previous active height) was in effect.
 */
export interface Observation {
  readonly height: Height;
  /** Start of the interval this observation closes (= height for the first observation). */
  readonly from: Height;
  /** Σ ⌊p⌋·Δt per ordered pair over [first observation, height). */
  readonly cumDown: readonly bigint[];
  /** Σ ⌈p⌉·Δt per ordered pair. */
  readonly cumUp: readonly bigint[];
  /** Clock units without a price in [first observation, height). */
  readonly unpriced: bigint;
  /** ⌊D⌋ over [from, height); 0 if unpriced. */
  readonly liquidity: bigint;
}

/** EMA per ordered pair, as of the start of `height` (it includes every interval below `height`). */
export interface EmaState {
  readonly height: Height;
  readonly down: readonly bigint[];
  readonly up: readonly bigint[];
}

/** Recent heights at which something happened, bounded; `evicted` is the newest height dropped. */
export interface Marks {
  readonly heights: readonly Height[];
  readonly evicted: Height | null;
}

export interface OracleState {
  /** Snapshots ingested. */
  readonly seq: number;
  /** Highest height known to be finalized, or null. */
  readonly finalized: Height | null;
  /** Latest snapshot (possibly of the current, incomplete interval). */
  readonly head: BlockState | null;
  /** Closing state of the active height before head.height. */
  readonly prevClose: BlockState | null;
  readonly ring: readonly (Observation | undefined)[];
  /** Slot of the newest observation. */
  readonly index: number;
  /** Populated ring size. */
  readonly cardinality: number;
  /** Target ring size; the ring grows to it when the write index wraps. */
  readonly cardinalityNext: number;
  readonly ema: EmaState | null;
  readonly rateChanges: Marks;
  readonly aChanges: Marks;
  readonly writeOffs: Marks;
  /** Heights with an unexplained, provable share-price decrease. */
  readonly incidents: Marks;
}

export type OracleInput =
  | { readonly type: "Snapshot"; readonly snapshot: PoolSnapshot }
  | { readonly type: "Grow"; readonly cardinalityNext: number }
  | { readonly type: "Finalize"; readonly height: Height };

export interface ReportFlags {
  /** OMER rates changed inside the guard window (a keeper push). */
  readonly rateChanged: boolean;
  /** A changed inside the guard window. */
  readonly aChanged: boolean;
  /** A recorded write-off inside the guard window. */
  readonly writeOff: boolean;
  /** An unexplained share-price decrease inside the guard window. */
  readonly sharePriceIncident: boolean;
}

export interface PairReport {
  readonly height: Height;
  readonly i: number;
  readonly j: number;
  /** Height of the last completed interval the read is based on. */
  readonly asOf: Height;
  /** Closing marginal price of that interval. */
  readonly spot: PriceBounds;
  readonly twap: PriceBounds;
  readonly window: bigint;
  readonly ema: PriceBounds;
  /** min(TWAP.down, EMA.down) and max(TWAP.up, EMA.up). */
  readonly low: bigint;
  readonly high: bigint;
  /** Upper bound of |TWAP − EMA| / min, 1e18 precision. */
  readonly deviation: bigint;
  /** max(window, emaHalfLife): every guard looks back this far. */
  readonly guardWindow: bigint;
  readonly flags: ReportFlags;
  /** Guards that failed (only `peek` returns a non-empty list). */
  readonly failed: readonly string[];
}

export interface ShareReport {
  readonly height: Height;
  readonly asOf: Height;
  readonly sharePrice: PriceBounds;
  /** Coin the value is expressed in (normalized OMER units of that coin). */
  readonly quote: number;
  /** Lower bound of one share's value: sharePrice·min_k price(k in quote). */
  readonly low: bigint;
  /** Upper bound: Σx/supply·max_k price(k in quote). */
  readonly high: bigint;
  readonly flags: ReportFlags;
  readonly failed: readonly string[];
}

export interface ReadOptions {
  /** TWAP window override, in clock units. */
  readonly window?: bigint;
}
