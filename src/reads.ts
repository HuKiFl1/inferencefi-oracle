import { WAD } from "./constants.js";
import { OracleError, type OracleErrorCode } from "./errors.js";
import { at, decayBracket, divUp, max, min } from "./fixed.js";
import { advanceEma, capPrice, chronological, emaStep, latestMarkBefore, markedIn, newestObservation } from "./observer.js";
import { pairIndex, type PriceBounds } from "./spot.js";
import type { BlockState, Height, OracleConfig, OracleState, PairReport, PricedState, ReadOptions, ReportFlags, ShareReport } from "./types.js";

// Every read takes a query height H >= head.height and is a pure function of
// the snapshots with height < H: the head is used only once H is past it, so
// nothing that happens at height H can move a read at H.

type Priced = BlockState & { readonly priced: PricedState };

function requireHeight(state: OracleState, h: Height): BlockState {
  if (typeof h !== "bigint" || h < 0n) throw new OracleError("INVALID_QUERY", "height must be a bigint >= 0");
  const head = state.head;
  if (head === null) throw new OracleError("NO_DATA", "no snapshot ingested");
  if (h < head.height) throw new OracleError("HEIGHT_REGRESSION", `query height ${h} is below head ${head.height}`);
  return head;
}

/** Closing state of the latest height strictly below H, or NO_DATA. */
export function completedClose(state: OracleState, h: Height): BlockState {
  const head = requireHeight(state, h);
  const close = head.height < h ? head : state.prevClose;
  if (close === null) throw new OracleError("NO_DATA", `no interval completed before height ${h}`);
  return close;
}

interface Cum {
  readonly down: bigint;
  readonly up: bigint;
  readonly unpriced: bigint;
}

/**
 * Cumulative values for pair `k` at time t ≤ H. Beyond the newest observation
 * the head's closing price extends; between two observations the price was
 * constant, so linear interpolation is exact.
 */
function cumAt(state: OracleState, h: Height, t: Height, k: number): Cum {
  const head = requireHeight(state, h);
  if (t > h) throw new OracleError("INVALID_QUERY", `height ${t} is after the query height ${h}`);
  const newest = newestObservation(state);
  if (t >= newest.height) {
    const dt = t - newest.height;
    const base = { down: at(newest.cumDown, k), up: at(newest.cumUp, k), unpriced: newest.unpriced };
    if (dt === 0n) return base;
    const p = head.priced;
    if (p === null) return { ...base, unpriced: base.unpriced + dt };
    const s = at(p.spot, k);
    return { down: base.down + s.down * dt, up: base.up + s.up * dt, unpriced: base.unpriced };
  }
  const obs = chronological(state);
  const oldest = obs[0] as (typeof obs)[number];
  if (t < oldest.height) {
    throw new OracleError("OBSERVATION_TOO_OLD", `height ${t} is before the oldest observation ${oldest.height}`);
  }
  // Largest m with obs[m].height <= t; obs[m + 1] exists because t < newest.height.
  let lo = 0;
  let hi = obs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((obs[mid] as (typeof obs)[number]).height <= t) lo = mid;
    else hi = mid - 1;
  }
  const x = obs[lo] as (typeof obs)[number];
  if (x.height === t) return { down: at(x.cumDown, k), up: at(x.cumUp, k), unpriced: x.unpriced };
  const y = obs[lo + 1] as (typeof obs)[number];
  const span = y.height - x.height;
  const part = t - x.height;
  const lerp = (a: bigint, b: bigint): bigint => a + ((b - a) * part) / span;
  return {
    down: lerp(at(x.cumDown, k), at(y.cumDown, k)),
    up: lerp(at(x.cumUp, k), at(y.cumUp, k)),
    unpriced: lerp(x.unpriced, y.unpriced),
  };
}

function requireWindow(from: Height, to: Height, h: Height): void {
  if (typeof from !== "bigint" || typeof to !== "bigint") throw new OracleError("INVALID_QUERY", "window bounds must be bigints");
  if (from < 0n || to <= from || to > h) throw new OracleError("INVALID_QUERY", `window [${from}, ${to}) must satisfy 0 <= from < to <= ${h}`);
}

/**
 * Time-weighted mean of the closing marginal price over [from, to), read at
 * H ≥ to: down = ⌊Σ⌊p⌋·Δt/(to − from)⌋ and up = ⌈Σ⌈p⌉·Δt/(to − from)⌉, so
 * down ≤ mean of the exact prices ≤ up. Unguarded except for coverage
 * (OBSERVATION_TOO_OLD) and priceability (UNPRICEABLE).
 */
export function twapRange(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, from: Height, to: Height): PriceBounds {
  const k = pairIndex(config.coins, i, j);
  requireHeight(state, h);
  requireWindow(from, to, h);
  const a = cumAt(state, h, from, k);
  const b = cumAt(state, h, to, k);
  if (b.unpriced > a.unpriced) throw new OracleError("UNPRICEABLE", `the window [${from}, ${to}) contains intervals without a price`);
  const w = to - from;
  return { down: (b.down - a.down) / w, up: divUp(b.up - a.up, w) };
}

/** TWAP over [H − window, H). */
export function twap(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, window: Height = config.twapWindow): PriceBounds {
  if (typeof window !== "bigint" || window < 1n || window > h) throw new OracleError("INVALID_QUERY", `window must be in [1, ${h}]`);
  return twapRange(state, config, h, i, j, h - window, h);
}

/** EMA at H (unguarded). Includes every completed interval below H; seeded with the first closing price. */
export function ema(state: OracleState, config: OracleConfig, h: Height, i: number, j: number): PriceBounds {
  const k = pairIndex(config.coins, i, j);
  const head = requireHeight(state, h);
  if (head.height < h) {
    const next = advanceEma(state.ema, head, h, config);
    if (next === null) throw new OracleError("UNPRICEABLE", "no priced interval has entered the EMA");
    return { down: at(next.down, k), up: at(next.up, k) };
  }
  if (state.ema === null) throw new OracleError("NO_DATA", `no interval completed before height ${h}`);
  return { down: at(state.ema.down, k), up: at(state.ema.up, k) };
}

/** One EMA step from given bounds; exported for tests and consumers that keep their own EMA. */
export function emaUpdate(prev: PriceBounds, price: PriceBounds, elapsed: bigint, halfLife: bigint, cap: bigint | null = null): PriceBounds {
  return emaStep(prev.down, prev.up, capPrice(price, cap), decayBracket(elapsed, halfLife));
}

function pricedClose(state: OracleState, h: Height): Priced {
  const close = completedClose(state, h);
  if (close.priced === null) throw new OracleError("UNPRICEABLE", `interval ${close.height} closed without a price`);
  return close as Priced;
}

/** Closing marginal price of the last completed interval (unguarded). */
export function spot(state: OracleState, config: OracleConfig, h: Height, i: number, j: number): PriceBounds {
  const k = pairIndex(config.coins, i, j);
  return at(pricedClose(state, h).priced.spot, k);
}

/** Share price D·1e18/supply of the last completed interval (unguarded). */
export function sharePrice(state: OracleState, h: Height): PriceBounds {
  return pricedClose(state, h).priced.sharePrice;
}

// ---------------------------------------------------------------- guards

/** Smallest ⌊D⌋ over every interval that overlaps [from, to). `from` must be covered (checked by cumAt). */
function minLiquidityOver(state: OracleState, h: Height, from: Height, to: Height): bigint {
  const head = requireHeight(state, h);
  let lowest: bigint | null = null;
  for (const o of chronological(state)) {
    if (o.height > o.from && o.from < to && o.height > from) lowest = lowest === null ? o.liquidity : min(lowest, o.liquidity);
  }
  if (head.height < to) {
    const liq = head.priced === null ? 0n : head.priced.d.down;
    lowest = lowest === null ? liq : min(lowest, liq);
  }
  return lowest ?? 0n;
}

type Mode = "enforce" | "report";

class Guards {
  readonly failed: OracleErrorCode[] = [];
  constructor(private readonly mode: Mode) {}
  fail(code: OracleErrorCode, message: string): void {
    if (this.mode === "enforce") throw new OracleError(code, message);
    if (!this.failed.includes(code)) this.failed.push(code);
  }
}

/** Upper bound of |a − b| / min(a, b) for two brackets, 1e18 precision, rounded up. */
export function deviationOf(a: PriceBounds, b: PriceBounds): bigint {
  const diff = max(a.up - b.down, b.up - a.down);
  const lowest = min(a.down, b.down);
  return divUp(max(diff, 0n) * WAD, lowest > 0n ? lowest : 1n);
}

interface GuardContext {
  readonly close: Priced;
  readonly guardWindow: bigint;
  readonly flags: ReportFlags;
}

/**
 * Checks shared by every guarded read, over [H − guardWindow, H) where
 * guardWindow = max(window, emaHalfLife): coverage, priceability, staleness
 * and minimum liquidity.
 */
function commonGuards(state: OracleState, config: OracleConfig, h: Height, window: bigint, g: Guards): GuardContext {
  const close = completedClose(state, h);
  if (h - close.height > config.maxStale) {
    g.fail("STALE", `last completed interval ${close.height} is ${h - close.height} old (max ${config.maxStale})`);
  }
  if (close.priced === null) throw new OracleError("UNPRICEABLE", `interval ${close.height} closed without a price`);
  const guardWindow = max(window, config.emaHalfLife);
  if (guardWindow > h) throw new OracleError("OBSERVATION_TOO_OLD", `guard window of ${guardWindow} reaches below height 0`);
  const from = h - guardWindow;
  const a = cumAt(state, h, from, 0);
  const b = cumAt(state, h, h, 0);
  if (b.unpriced > a.unpriced) throw new OracleError("UNPRICEABLE", `intervals in [${from}, ${h}) closed without a price`);
  const liquidity = minLiquidityOver(state, h, from, h);
  if (liquidity < config.minLiquidity) {
    g.fail("LOW_LIQUIDITY", `liquidity ${liquidity} below ${config.minLiquidity} within [${from}, ${h})`);
  }
  const flags: ReportFlags = {
    rateChanged: markedIn(state.rateChanges, from, h),
    aChanged: markedIn(state.aChanges, from, h),
    writeOff: markedIn(state.writeOffs, from, h),
    sharePriceIncident: markedIn(state.incidents, from, h),
  };
  return { close: close as Priced, guardWindow, flags };
}

function readWindow(config: OracleConfig, h: Height, options: ReadOptions | undefined): bigint {
  const window = options?.window ?? config.twapWindow;
  if (typeof window !== "bigint" || window < 1n) throw new OracleError("INVALID_QUERY", "window must be a bigint >= 1");
  if (window > h) throw new OracleError("OBSERVATION_TOO_OLD", `window of ${window} reaches below height 0`);
  return window;
}

function pairReport(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, options: ReadOptions | undefined, mode: Mode): PairReport {
  pairIndex(config.coins, i, j);
  requireHeight(state, h);
  const window = readWindow(config, h, options);
  const g = new Guards(mode);
  const ctx = commonGuards(state, config, h, window, g);
  const t = twap(state, config, h, i, j, window);
  const e = ema(state, config, h, i, j);
  const s = spot(state, config, h, i, j);
  const deviation = deviationOf(t, e);
  if (deviation > config.maxDeviation) g.fail("DEVIATION", `TWAP and EMA differ by up to ${deviation} (max ${config.maxDeviation})`);
  return Object.freeze({
    height: h,
    i,
    j,
    asOf: ctx.close.height,
    spot: s,
    twap: t,
    window,
    ema: e,
    low: min(t.down, e.down),
    high: max(t.up, e.up),
    deviation,
    guardWindow: ctx.guardWindow,
    flags: ctx.flags,
    failed: Object.freeze(g.failed.slice()),
  });
}

/**
 * Guarded pair read: normalized price of coin i in coin j at H. Throws an
 * OracleError on any failed guard (STALE, LOW_LIQUIDITY, DEVIATION) as well as
 * on NO_DATA, HEIGHT_REGRESSION, OBSERVATION_TOO_OLD and UNPRICEABLE.
 */
export function read(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, options?: ReadOptions): PairReport {
  return pairReport(state, config, h, i, j, options, "enforce");
}

/** Like `read`, but failed guards are listed in `failed` instead of thrown. For monitoring, never for pricing. */
export function peek(state: OracleState, config: OracleConfig, h: Height, i: number, j: number, options?: ReadOptions): PairReport {
  return pairReport(state, config, h, i, j, options, "report");
}

function shareReport(state: OracleState, config: OracleConfig, h: Height, quote: number, options: ReadOptions | undefined, mode: Mode): ShareReport {
  if (!Number.isInteger(quote) || quote < 0 || quote >= config.coins) throw new OracleError("INVALID_QUERY", "quote must be a coin index");
  requireHeight(state, h);
  const window = readWindow(config, h, options);
  const g = new Guards(mode);
  const ctx = commonGuards(state, config, h, window, g);
  const incident = latestMarkBefore(state.incidents, h);
  if (incident !== null && h - incident < config.quarantine) {
    g.fail("SHARE_PRICE_DECREASE", `unexplained share-price decrease at height ${incident}`);
  }
  const share = sharePrice(state, h);
  const close = ctx.close;
  let lowest = WAD;
  let highest = WAD;
  for (let k = 0; k < config.coins; k++) {
    if (k === quote) continue;
    const r = pairReport(state, config, h, k, quote, options, mode);
    for (const code of r.failed) g.fail(code as OracleErrorCode, `pair (${k}, ${quote})`);
    lowest = min(lowest, r.low);
    highest = max(highest, r.high);
  }
  const sum = close.priced.xp.reduce((a, b) => a + b, 0n);
  return Object.freeze({
    height: h,
    asOf: close.height,
    sharePrice: share,
    quote,
    low: (share.down * lowest) / WAD,
    high: divUp(divUp(sum * WAD, close.supply) * highest, WAD),
    flags: ctx.flags,
    failed: Object.freeze(g.failed.slice()),
  });
}

/**
 * Guarded share read in normalized units of coin `quote`. `low` is the
 * conservative value sharePrice·min_k price(k in quote) (D ≤ Σx, so it is a
 * lower bound of the proportional redemption value); `high` bounds it from
 * above with Σx/supply·max_k price. Also throws SHARE_PRICE_DECREASE during
 * the quarantine after an unexplained decrease.
 */
export function readShare(state: OracleState, config: OracleConfig, h: Height, quote: number, options?: ReadOptions): ShareReport {
  return shareReport(state, config, h, quote, options, "enforce");
}

export function peekShare(state: OracleState, config: OracleConfig, h: Height, quote: number, options?: ReadOptions): ShareReport {
  return shareReport(state, config, h, quote, options, "report");
}
