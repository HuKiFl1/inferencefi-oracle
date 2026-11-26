import { BPS } from "../constants.js";
import { OracleError } from "../errors.js";
import { divUp } from "../fixed.js";
import type { PriceBounds } from "../spot.js";
import type { Height } from "../types.js";

// RESEARCH APPENDIX (not part of the Inference Finance deliverable; see
// SPEC.md Appendix A). A term tape of settled FLOP Compute Unit (FCU)
// reservations and a forward curve by tenor built from it. The FLOP
// whitepaper (§12) describes each settled reservation as one point of tenor,
// price, quantity and outcome. The FCU module is specified but not
// implemented, and its settlement record is not published, so `FcuSettlement`
// below is an ASSUMPTION pending the FLOP Yellow Paper.

export { BPS };

/** Longest FCU window: "whole days of no more than thirty days' tenor" (whitepaper §12). */
export const MAX_TENOR_DAYS = 30;

/**
 * How a reservation ended (ASSUMPTION). "Served": the miner stood ready for
 * the whole window (take-or-pay: compute the buyer did not draw still counts
 * as served). "Defaulted": miner-caused undelivery, slashed in proportion to
 * the undelivered fraction (whitepaper §12, Enforcement).
 */
export type FcuOutcome = "Served" | "Defaulted";

/** One unit holder at settlement. Informational: weights never depend on holders. */
export interface FcuHolding {
  readonly holder: string;
  readonly units: bigint;
}

/** A settled FCU reservation (ASSUMPTION pending the Yellow Paper). */
export interface FcuSettlement {
  readonly type: "FcuSettled";
  /** Unique reservation id assigned by the FCU module. */
  readonly reservationId: string;
  /** Model/grade the reserved compute is for (one tape per grade). */
  readonly grade: string;
  /** FLOP block at which the reservation was formed and its price fixed. */
  readonly formedAt: Height;
  /** First FLOP block of the delivery window (>= formedAt). */
  readonly windowStart: Height;
  /** Window length in whole days, 1..30. The tenor bucket. */
  readonly tenorDays: number;
  /** Price agreed at formation, in planck (smallest $FLOP unit) per unit-hour of reserved compute rate. */
  readonly pricePerUnitHour: bigint;
  /** Reserved quantity in units of compute rate (>= the tape's dust floor). */
  readonly units: bigint;
  readonly outcome: FcuOutcome;
  /** Units the miner failed to deliver: 0 when Served, in (0, units] when Defaulted. */
  readonly undeliveredUnits: bigint;
  /** FLOP block at which the settlement became final (>= window end when Served). */
  readonly settledAt: Height;
  /** Optional holder breakdown; must sum to `units`. Never used for weighting. */
  readonly holders?: readonly FcuHolding[];
}

/** Anything else the FCU module or a venue might publish. The tape refuses all of it (NOT_SETTLED). */
export interface FcuQuote {
  readonly type: "FcuOffer" | "FcuBid" | "FcuFormed" | "FcuRefunded";
  readonly [key: string]: unknown;
}

export type TermTapeInput = FcuSettlement | FcuQuote | { readonly type: "Finalize"; readonly height: Height };

export interface TermTapeConfig {
  /** Grade this tape prices; settlements for other grades are rejected. */
  readonly grade: string;
  /** FLOP blocks per day (86 400 at the whitepaper's one-second average block time). */
  readonly blocksPerDay: bigint;
  /** A curve read at H uses settlements with settledAt in [H − lookbackBlocks, H). */
  readonly lookbackBlocks: bigint;
  /** Units trimmed from each tail of a bucket, in basis points of its units, 0..4999. 2500 = interquartile mean. */
  readonly trimBps: bigint;
  /** A bucket with fewer served units than this is sparse: reported, but not a curve point. */
  readonly minBucketUnits: bigint;
  /** Dust floor per settlement (the on-chain MIN_CRU_GN analogue). */
  readonly minUnits: bigint;
  /** Bounded storage: entries kept per tenor bucket (one entry per distinct settledAt, price and outcome); the oldest is evicted beyond it. */
  readonly maxPerBucket: number;
  /** Accept only settlements in blocks at or below the recorded finalized height. */
  readonly requireFinalized: boolean;
}

/**
 * Settlements with the same settledAt, price and outcome share one entry with
 * their units summed, so splitting a reservation (across identities or not)
 * takes no more storage than the unsplit reservation.
 */
interface StoredSettlement {
  readonly ids: readonly string[];
  readonly settledAt: Height;
  readonly price: bigint;
  readonly units: bigint;
  readonly undelivered: bigint;
  readonly served: boolean;
}

interface Bucket {
  readonly entries: readonly StoredSettlement[];
  /** settledAt of the newest entry evicted for capacity (not for age), or null. */
  readonly evictedAt: Height | null;
}

export interface TermTapeState {
  readonly seq: number;
  readonly finalized: Height | null;
  /** Highest settledAt ingested. */
  readonly head: Height | null;
  /** Index d − 1 holds tenor d. */
  readonly buckets: readonly Bucket[];
}

const isBigint = (v: unknown): v is bigint => typeof v === "bigint";

export function validateTapeConfig(c: TermTapeConfig): void {
  const bad = (m: string): never => {
    throw new OracleError("INVALID_CONFIG", m);
  };
  if (c === null || typeof c !== "object") bad("config must be an object");
  if (typeof c.grade !== "string" || c.grade.length === 0) bad("grade must be a non-empty string");
  if (!isBigint(c.blocksPerDay) || c.blocksPerDay < 1n) bad("blocksPerDay must be a bigint >= 1");
  if (!isBigint(c.lookbackBlocks) || c.lookbackBlocks < 1n) bad("lookbackBlocks must be a bigint >= 1");
  if (!isBigint(c.trimBps) || c.trimBps < 0n || c.trimBps >= BPS / 2n) bad("trimBps must be a bigint in [0, 5000)");
  if (!isBigint(c.minBucketUnits) || c.minBucketUnits < 1n) bad("minBucketUnits must be a bigint >= 1");
  if (!isBigint(c.minUnits) || c.minUnits < 1n) bad("minUnits must be a bigint >= 1");
  if (!Number.isInteger(c.maxPerBucket) || c.maxPerBucket < 1) bad("maxPerBucket must be an integer >= 1");
  if (typeof c.requireFinalized !== "boolean") bad("requireFinalized must be a boolean");
}

export function initialTape(config: TermTapeConfig): TermTapeState {
  validateTapeConfig(config);
  const empty: Bucket = Object.freeze({ entries: Object.freeze([]), evictedAt: null });
  return Object.freeze({ seq: 0, finalized: null, head: null, buckets: Object.freeze(new Array<Bucket>(MAX_TENOR_DAYS).fill(empty)) });
}

function invalid(message: string): OracleError {
  return new OracleError("INVALID_SETTLEMENT", message);
}

function checkSettlement(s: FcuSettlement, config: TermTapeConfig): void {
  if (typeof s.reservationId !== "string" || s.reservationId.length === 0) throw invalid("reservationId must be a non-empty string");
  if (s.grade !== config.grade) throw invalid(`grade ${String(s.grade)} is not this tape's grade ${config.grade}`);
  for (const key of ["formedAt", "windowStart", "settledAt", "pricePerUnitHour", "units", "undeliveredUnits"] as const) {
    if (!isBigint(s[key]) || s[key] < 0n) throw invalid(`${key} must be a bigint >= 0`);
  }
  if (!Number.isInteger(s.tenorDays) || s.tenorDays < 1 || s.tenorDays > MAX_TENOR_DAYS) throw invalid(`tenorDays must be a whole number of days in 1..${MAX_TENOR_DAYS}`);
  if (s.windowStart < s.formedAt) throw invalid("windowStart must be >= formedAt");
  if (s.settledAt < s.formedAt) throw invalid("settledAt must be >= formedAt");
  if (s.pricePerUnitHour < 1n) throw invalid("pricePerUnitHour must be >= 1");
  if (s.units < config.minUnits) throw invalid(`units below the dust floor ${config.minUnits}`);
  const windowEnd = s.windowStart + BigInt(s.tenorDays) * config.blocksPerDay;
  if (s.outcome === "Served") {
    if (s.undeliveredUnits !== 0n) throw invalid("a Served reservation has undeliveredUnits = 0");
    if (s.settledAt < windowEnd) throw invalid(`a Served reservation settles at or after its window end ${windowEnd}`);
  } else if (s.outcome === "Defaulted") {
    if (s.undeliveredUnits < 1n || s.undeliveredUnits > s.units) throw invalid("a Defaulted reservation has undeliveredUnits in [1, units]");
  } else {
    throw invalid(`unknown outcome ${String(s.outcome)}`);
  }
  if (s.holders !== undefined) {
    if (!Array.isArray(s.holders) || s.holders.length === 0) throw invalid("holders must be a non-empty array when present");
    let sum = 0n;
    for (const h of s.holders) {
      if (typeof h?.holder !== "string" || h.holder.length === 0 || !isBigint(h.units) || h.units < 1n) throw invalid("each holding needs a holder id and units >= 1");
      sum += h.units;
    }
    if (sum !== s.units) throw invalid(`holdings sum to ${sum}, not units ${s.units}`);
  }
}

/** Records that the FLOP chain has finalized every block up to `height`. Monotone. */
export function finalizeTape(tape: TermTapeState, height: Height): TermTapeState {
  if (!isBigint(height) || height < 0n) throw new OracleError("INVALID_QUERY", "finalized height must be a bigint >= 0");
  if (tape.finalized !== null && height < tape.finalized) throw new OracleError("HEIGHT_REGRESSION", `finalized height ${height} is below ${tape.finalized}`);
  return Object.freeze({ ...tape, finalized: height });
}

/**
 * Pure transition: appends one settled reservation, or throws and leaves
 * `tape` untouched. Quotes, offers, bids and unfilled orders are refused
 * (NOT_SETTLED): only settled reservations are transaction-anchored.
 * Settlements arrive in non-decreasing `settledAt` order. Entries older than
 * the lookback are pruned; beyond `maxPerBucket` the oldest is evicted and
 * the bucket remembers it (`truncated` in curve reads).
 */
export function ingestSettlement(tape: TermTapeState, config: TermTapeConfig, input: TermTapeInput): TermTapeState {
  if (input === null || typeof input !== "object") throw new OracleError("NOT_SETTLED", "input must be an object");
  if (input.type === "Finalize") return finalizeTape(tape, (input as { height: Height }).height);
  if (input.type !== "FcuSettled") throw new OracleError("NOT_SETTLED", `${String(input.type)} is not a settled reservation; the tape uses settlements only`);
  const s = input as FcuSettlement;
  checkSettlement(s, config);
  if (tape.head !== null && s.settledAt < tape.head) throw new OracleError("HEIGHT_REGRESSION", `settledAt ${s.settledAt} is below tape head ${tape.head}`);
  if (config.requireFinalized && (tape.finalized === null || s.settledAt > tape.finalized)) {
    throw new OracleError("NOT_FINALIZED", `block ${s.settledAt} is not finalized`);
  }
  for (const b of tape.buckets) {
    if (b.entries.some((e) => e.ids.includes(s.reservationId))) throw new OracleError("DUPLICATE_RESERVATION", `reservation ${s.reservationId} is already on the tape`);
  }
  const horizon = s.settledAt - config.lookbackBlocks;
  const k = s.tenorDays - 1;
  const served = s.outcome === "Served";
  const buckets = tape.buckets.map((b, idx) => {
    let entries = b.entries.filter((e) => e.settledAt >= horizon);
    let evictedAt = b.evictedAt;
    if (idx === k) {
      const same = entries.findIndex((e) => e.settledAt === s.settledAt && e.price === s.pricePerUnitHour && e.served === served);
      if (same >= 0) {
        const e = entries[same] as StoredSettlement;
        entries = entries.slice();
        entries[same] = Object.freeze({ ...e, ids: Object.freeze([...e.ids, s.reservationId]), units: e.units + s.units, undelivered: e.undelivered + s.undeliveredUnits });
      } else {
        entries = [...entries, Object.freeze({ ids: Object.freeze([s.reservationId]), settledAt: s.settledAt, price: s.pricePerUnitHour, units: s.units, undelivered: s.undeliveredUnits, served })];
      }
      while (entries.length > config.maxPerBucket) evictedAt = (entries.shift() as StoredSettlement).settledAt;
    }
    if (entries.length === b.entries.length && evictedAt === b.evictedAt && idx !== k) return b;
    return Object.freeze({ entries: Object.freeze(entries), evictedAt });
  });
  return Object.freeze({ seq: tape.seq + 1, finalized: tape.finalized, head: s.settledAt, buckets: Object.freeze(buckets) });
}

export function replayTape(config: TermTapeConfig, inputs: readonly TermTapeInput[]): TermTapeState {
  let tape = initialTape(config);
  for (const input of inputs) tape = ingestSettlement(tape, config, input);
  return tape;
}

// ---------------------------------------------------------------- aggregation

/** A price level with its weight. Weights are units, never holders or reservation counts. */
export interface WeightedPrice {
  readonly price: bigint;
  readonly units: bigint;
}

function sorted(points: readonly WeightedPrice[]): WeightedPrice[] {
  return points.filter((p) => p.units > 0n).sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : 0));
}

/**
 * Unit-weighted trimmed mean: sort by price, lay the units end to end on
 * [0, W), drop trimBps/10000 of W from each end (cutting a reservation
 * fractionally at the boundary) and average the price over what remains,
 * weighted by units. Exact rational, returned as floor/ceil.
 *
 * It depends only on how many units sit at each price, so splitting a
 * reservation into pieces at the same price, across any number of
 * identities, leaves it unchanged. An adversary holding A < trim·W units can
 * only move it within the honest units' quantiles at mass (trim·W − A) from
 * each end.
 */
export function trimmedMean(points: readonly WeightedPrice[], trimBps: bigint): PriceBounds | null {
  if (trimBps < 0n || trimBps >= BPS / 2n) throw new OracleError("INVALID_QUERY", "trimBps must be in [0, 5000)");
  const ps = sorted(points);
  const w = ps.reduce((a, p) => a + p.units, 0n);
  if (w === 0n) return null;
  // Masses scaled by BPS so the trim boundaries are integers.
  const lo = w * trimBps;
  const hi = w * (BPS - trimBps);
  let at = 0n;
  let num = 0n;
  for (const p of ps) {
    const start = at;
    const end = at + p.units * BPS;
    at = end;
    const overlap = (end < hi ? end : hi) - (start > lo ? start : lo);
    if (overlap > 0n) num += p.price * overlap;
  }
  const den = hi - lo;
  return { down: num / den, up: divUp(num, den) };
}

/** Lower unit-weighted median: the smallest price with at least half the units at or below it. */
export function weightedMedian(points: readonly WeightedPrice[]): bigint | null {
  const ps = sorted(points);
  const w = ps.reduce((a, p) => a + p.units, 0n);
  if (w === 0n) return null;
  let cum = 0n;
  for (const p of ps) {
    cum += p.units;
    if (2n * cum >= w) return p.price;
  }
  return null;
}

// ---------------------------------------------------------------- curve

export type TenorStatus = "observed" | "interpolated" | "none";

export interface TenorPoint {
  readonly tenorDays: number;
  readonly status: TenorStatus;
  /** Trimmed mean of served settlements (observed), linear in tenor between observed neighbours (interpolated), or null. */
  readonly price: PriceBounds | null;
  /** Unit-weighted median of served settlements in this bucket, or null. */
  readonly median: bigint | null;
  /** Served units in the lookback. */
  readonly servedUnits: bigint;
  /** Units of Defaulted reservations in the lookback: excluded from the price. */
  readonly defaultedUnits: bigint;
  /** Undelivered units of those reservations. */
  readonly undeliveredUnits: bigint;
  /** defaultedUnits / (servedUnits + defaultedUnits), basis points, rounded up. */
  readonly defaultRateBps: bigint;
  /** 0 < servedUnits < minBucketUnits: too thin to be a curve point. */
  readonly sparse: boolean;
}

export interface ForwardCurve {
  /** Query height H: the curve uses settlements with settledAt in [from, H). */
  readonly height: Height;
  readonly from: Height;
  /** Tenors 1..30, index d − 1. */
  readonly points: readonly TenorPoint[];
  /** Some bucket evicted a settlement inside the lookback for capacity: the curve saw only the newest `maxPerBucket`. */
  readonly truncated: boolean;
}

function interpolate(a: TenorPoint, b: TenorPoint, d: number): PriceBounds {
  const pa = a.price as PriceBounds;
  const pb = b.price as PriceBounds;
  const span = BigInt(b.tenorDays - a.tenorDays);
  const wa = BigInt(b.tenorDays - d);
  const wb = BigInt(d - a.tenorDays);
  return { down: (pa.down * wa + pb.down * wb) / span, up: divUp(pa.up * wa + pb.up * wb, span) };
}

/**
 * Forward curve at H, a pure function of settlements with settledAt < H.
 * Observed tenors need at least `minBucketUnits` served units. Gaps between
 * two observed tenors are filled linearly in tenor; tenors outside the
 * observed range have no price (no extrapolation).
 */
export function forwardCurve(tape: TermTapeState, config: TermTapeConfig, h: Height): ForwardCurve {
  if (!isBigint(h) || h < 0n) throw new OracleError("INVALID_QUERY", "height must be a bigint >= 0");
  if (tape.head !== null && h < tape.head) throw new OracleError("HEIGHT_REGRESSION", `query height ${h} is below tape head ${tape.head}`);
  const from = h > config.lookbackBlocks ? h - config.lookbackBlocks : 0n;
  let truncated = false;
  const raw: TenorPoint[] = tape.buckets.map((b, idx) => {
    if (b.evictedAt !== null && b.evictedAt >= from) truncated = true;
    const live = b.entries.filter((e) => e.settledAt >= from && e.settledAt < h);
    const served = live.filter((e) => e.served).map((e) => ({ price: e.price, units: e.units }));
    const servedUnits = served.reduce((a, p) => a + p.units, 0n);
    const defaulted = live.filter((e) => !e.served);
    const defaultedUnits = defaulted.reduce((a, e) => a + e.units, 0n);
    const total = servedUnits + defaultedUnits;
    const observed = servedUnits >= config.minBucketUnits;
    return {
      tenorDays: idx + 1,
      status: observed ? "observed" : "none",
      price: observed ? trimmedMean(served, config.trimBps) : null,
      median: weightedMedian(served),
      servedUnits,
      defaultedUnits,
      undeliveredUnits: defaulted.reduce((a, e) => a + e.undelivered, 0n),
      defaultRateBps: total === 0n ? 0n : divUp(defaultedUnits * BPS, total),
      sparse: servedUnits > 0n && !observed,
    };
  });
  const observedIdx = raw.flatMap((p, k) => (p.status === "observed" ? [k] : []));
  const points = raw.map((p, k) => {
    if (p.status === "observed") return Object.freeze(p);
    const left = observedIdx.filter((x) => x < k).pop();
    const right = observedIdx.find((x) => x > k);
    if (left === undefined || right === undefined) return Object.freeze(p);
    return Object.freeze({ ...p, status: "interpolated" as const, price: interpolate(raw[left] as TenorPoint, raw[right] as TenorPoint, k + 1) });
  });
  return Object.freeze({ height: h, from, points: Object.freeze(points), truncated });
}

/** Forward price for one tenor at H, or NO_FORWARD if the curve has none there. */
export function forwardPrice(tape: TermTapeState, config: TermTapeConfig, h: Height, tenorDays: number): TenorPoint & { price: PriceBounds } {
  if (!Number.isInteger(tenorDays) || tenorDays < 1 || tenorDays > MAX_TENOR_DAYS) throw new OracleError("INVALID_QUERY", `tenorDays must be in 1..${MAX_TENOR_DAYS}`);
  const p = forwardCurve(tape, config, h).points[tenorDays - 1] as TenorPoint;
  if (p.price === null) throw new OracleError("NO_FORWARD", `no forward price for tenor ${tenorDays}d at height ${h}`);
  return p as TenorPoint & { price: PriceBounds };
}
