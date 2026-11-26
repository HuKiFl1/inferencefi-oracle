import { D_TOLERANCE, EXP_SCALE, MARK_HISTORY, MAX_CARDINALITY, MAX_COINS, MIN_COINS } from "./constants.js";
import { OracleError } from "./errors.js";
import { at, decayBracket, divUp, max, min, type Bracket } from "./fixed.js";
import { dBounds, sharePriceBounds, xpOf } from "./invariant.js";
import { allSpotBounds, pairCount, type PriceBounds } from "./spot.js";
import type { BlockState, EmaState, Height, Marks, Observation, OracleConfig, OracleInput, OracleState, PoolSnapshot, PricedState } from "./types.js";

const isBigint = (v: unknown): v is bigint => typeof v === "bigint";

function badConfig(message: string): OracleError {
  return new OracleError("INVALID_CONFIG", message);
}

export function validateConfig(config: OracleConfig): void {
  if (config === null || typeof config !== "object") throw badConfig("config must be an object");
  const { coins, cardinality } = config;
  if (!Number.isInteger(coins) || coins < MIN_COINS || coins > MAX_COINS) throw badConfig(`coins must be ${MIN_COINS}..${MAX_COINS}`);
  if (!Number.isInteger(cardinality) || cardinality < 1 || cardinality > MAX_CARDINALITY) {
    throw badConfig(`cardinality must be an integer in 1..${MAX_CARDINALITY}`);
  }
  const atLeast = (name: keyof OracleConfig, floor: bigint): void => {
    const v = config[name];
    if (!isBigint(v) || v < floor) throw badConfig(`${name} must be a bigint >= ${floor}`);
  };
  atLeast("emaHalfLife", 1n);
  atLeast("twapWindow", 1n);
  atLeast("maxStale", 0n);
  atLeast("minLiquidity", 0n);
  atLeast("maxDeviation", 0n);
  atLeast("quarantine", 0n);
  if (config.emaPriceCap !== null && (!isBigint(config.emaPriceCap) || config.emaPriceCap < 1n)) {
    throw badConfig("emaPriceCap must be null or a bigint >= 1");
  }
  if (typeof config.requireFinalized !== "boolean") throw badConfig("requireFinalized must be a boolean");
}

/** Records that every height up to `height` is final (cannot be reorganized). Monotone. */
export function finalize(state: OracleState, height: Height): OracleState {
  if (!isBigint(height) || height < 0n) throw new OracleError("INVALID_QUERY", "finalized height must be a bigint >= 0");
  if (state.finalized !== null && height < state.finalized) {
    throw new OracleError("HEIGHT_REGRESSION", `finalized height ${height} is below ${state.finalized}`);
  }
  return Object.freeze({ ...state, finalized: height });
}

const NO_MARKS: Marks = Object.freeze({ heights: Object.freeze([]), evicted: null });

export function initialState(config: OracleConfig): OracleState {
  validateConfig(config);
  return Object.freeze({
    seq: 0,
    finalized: null,
    head: null,
    prevClose: null,
    ring: Object.freeze([]),
    index: 0,
    cardinality: 0,
    cardinalityNext: config.cardinality,
    ema: null,
    rateChanges: NO_MARKS,
    aChanges: NO_MARKS,
    writeOffs: NO_MARKS,
    incidents: NO_MARKS,
  });
}

function mark(marks: Marks, h: Height): Marks {
  const last = marks.heights[marks.heights.length - 1];
  if (last !== undefined && last >= h) return marks;
  const heights = [...marks.heights, h];
  let evicted = marks.evicted;
  while (heights.length > MARK_HISTORY) evicted = heights.shift() as Height;
  return Object.freeze({ heights: Object.freeze(heights), evicted });
}

/** Latest marked height strictly below H, counting the evicted bound. */
export function latestMarkBefore(marks: Marks, h: Height): Height | null {
  let best: Height | null = marks.evicted !== null && marks.evicted < h ? marks.evicted : null;
  for (const m of marks.heights) if (m < h && (best === null || m > best)) best = m;
  return best;
}

/** Whether some mark lies in [from, to). True as well when evicted history may hold one. */
export function markedIn(marks: Marks, from: Height, to: Height): boolean {
  if (marks.evicted !== null && marks.evicted >= from) return true;
  return marks.heights.some((m) => m >= from && m < to);
}

// ---------------------------------------------------------------- snapshots

function badSnapshot(message: string): OracleError {
  return new OracleError("INVALID_SNAPSHOT", message);
}

function bigints(v: unknown, n: number, name: string, floor: bigint): readonly bigint[] {
  if (!Array.isArray(v) || v.length !== n) throw badSnapshot(`${name} must be an array of ${n} bigints`);
  v.forEach((x, k) => {
    if (!isBigint(x) || x < floor) throw badSnapshot(`${name}[${k}] must be a bigint >= ${floor}`);
  });
  return Object.freeze([...(v as bigint[])]);
}

interface CheckedSnapshot {
  readonly height: Height;
  readonly balances: readonly bigint[];
  readonly rates: readonly bigint[];
  readonly supply: bigint;
  readonly A: bigint;
  readonly D: bigint | undefined;
  readonly writeOff: readonly bigint[] | undefined;
}

function checkSnapshot(s: PoolSnapshot, n: number): CheckedSnapshot {
  if (s === null || typeof s !== "object") throw badSnapshot("snapshot must be an object");
  if (!isBigint(s.height) || s.height < 0n) throw badSnapshot("height must be a bigint >= 0");
  const balances = bigints(s.balances, n, "balances", 0n);
  const rates = bigints(s.rates, n, "rates", 1n);
  if (!isBigint(s.supply) || s.supply < 0n) throw badSnapshot("supply must be a bigint >= 0");
  if (!isBigint(s.A) || s.A < 1n) throw badSnapshot("A must be a bigint >= 1");
  if (s.D !== undefined && (!isBigint(s.D) || s.D < 0n)) throw badSnapshot("D must be a bigint >= 0");
  const writeOff = s.writeOff === undefined ? undefined : bigints(s.writeOff, n, "writeOff", 0n);
  return { height: s.height, balances, rates, supply: s.supply, A: s.A, D: s.D, writeOff };
}

function priceState(xp: readonly bigint[], a: bigint, supply: bigint): PricedState | null {
  if (supply <= 0n || xp.some((x) => x <= 0n)) return null;
  const d = dBounds(xp, a);
  return Object.freeze({
    xp: Object.freeze(xp.slice()),
    d: Object.freeze(d),
    spot: Object.freeze(allSpotBounds(xp, a, d).map((b) => Object.freeze(b))),
    sharePrice: Object.freeze(sharePriceBounds(d, supply)),
  });
}

function evaluate(s: CheckedSnapshot): BlockState {
  const priced = priceState(xpOf(s.balances, s.rates), s.A, s.supply);
  if (s.D !== undefined) {
    const ok = priced === null ? s.D === 0n : s.D + D_TOLERANCE >= priced.d.down && s.D <= priced.d.up + D_TOLERANCE;
    if (!ok) throw new OracleError("SNAPSHOT_MISMATCH", `reported D ${s.D} is not the invariant of the balances`);
  }
  return Object.freeze({ height: s.height, balances: s.balances, rates: s.rates, supply: s.supply, A: s.A, priced });
}

// ---------------------------------------------------------------- EMA

export function capPrice(p: PriceBounds, cap: bigint | null): PriceBounds {
  return cap === null ? p : { down: min(p.down, cap), up: min(p.up, cap) };
}

/**
 * One EMA step: ema' = ema·α + s·(1 − α), bracketed. The map is increasing in
 * ema and s and linear in α, so the lower bound takes the down inputs and the
 * worse α endpoint, rounded down; the upper bound mirrors it.
 */
export function emaStep(emaDown: bigint, emaUp: bigint, s: PriceBounds, alpha: Bracket): PriceBounds {
  const lo = (a: bigint): bigint => (emaDown * a + s.down * (EXP_SCALE - a)) / EXP_SCALE;
  const hi = (a: bigint): bigint => divUp(emaUp * a + s.up * (EXP_SCALE - a), EXP_SCALE);
  return { down: min(lo(alpha.lo), lo(alpha.hi)), up: max(hi(alpha.lo), hi(alpha.hi)) };
}

/**
 * EMA as of the start of `to`, given the EMA as of the start of close.height
 * and that interval's closing state, which held over [close.height, to).
 * Only the last price of each completed interval enters, once.
 */
export function advanceEma(ema: EmaState | null, close: BlockState, to: Height, config: OracleConfig): EmaState | null {
  if (close.priced === null) return ema === null ? null : { ...ema, height: to };
  const spot = close.priced.spot.map((p) => capPrice(p, config.emaPriceCap));
  if (ema === null) return { height: to, down: spot.map((p) => p.down), up: spot.map((p) => p.up) };
  const alpha = decayBracket(to - close.height, config.emaHalfLife);
  const next = spot.map((p, k) => emaStep(at(ema.down, k), at(ema.up, k), p, alpha));
  return { height: to, down: next.map((p) => p.down), up: next.map((p) => p.up) };
}

// ---------------------------------------------------------------- ring buffer

export function newestObservation(state: OracleState): Observation {
  const o = state.ring[state.index];
  if (o === undefined) throw new OracleError("NO_DATA", "no observation recorded");
  return o;
}

/** Populated observations, oldest first: the oldest is the slot after the newest, or slot 0 while the ring is filling. */
export function chronological(state: OracleState): Observation[] {
  const card = state.cardinality;
  if (card === 0) return [];
  const next = state.ring[(state.index + 1) % card];
  const start = next === undefined ? 0 : (state.index + 1) % card;
  const count = next === undefined ? state.index + 1 : card;
  const out: Observation[] = [];
  for (let m = 0; m < count; m++) out.push(state.ring[(start + m) % card] as Observation);
  return out;
}

/**
 * At most one observation per height. When the newest slot is the last of
 * the populated range and a larger cardinalityNext is pending, the populated
 * range grows first, so growing never reorders existing observations.
 */
function writeObservation(state: OracleState, obs: Observation): Pick<OracleState, "ring" | "index" | "cardinality"> {
  if (state.cardinality === 0) return { ring: Object.freeze([obs]), index: 0, cardinality: 1 };
  const grows = state.cardinalityNext > state.cardinality && state.index === state.cardinality - 1;
  const cardinality = grows ? state.cardinalityNext : state.cardinality;
  const index = (state.index + 1) % cardinality;
  const ring = state.ring.slice();
  ring.length = cardinality;
  ring[index] = obs;
  return { ring: Object.freeze(ring), index, cardinality };
}

/** Raises the target ring size; never shrinks it. */
export function grow(state: OracleState, cardinalityNext: number): OracleState {
  if (!Number.isInteger(cardinalityNext) || cardinalityNext < 1 || cardinalityNext > MAX_CARDINALITY) {
    throw new OracleError("INVALID_QUERY", `cardinalityNext must be an integer in 1..${MAX_CARDINALITY}`);
  }
  if (cardinalityNext <= state.cardinalityNext) return state;
  return Object.freeze({ ...state, cardinalityNext });
}

// ---------------------------------------------------------------- ingest

const same = (a: readonly bigint[], b: readonly bigint[]): boolean => a.every((r, k) => r === b[k]);

/**
 * True when `next` shows a provable share-price decrease from `prev`
 * (⌈D⌉_next·supply_prev < ⌊D⌋_prev·supply_next) that the recorded write-off,
 * a keeper rate change or an A change does not explain. The explanation is
 * the baseline: the previous balances minus the write-off, at the new rates
 * and A, with the previous supply. Swaps with fees, deposits and proportional
 * exits never lower D per share.
 */
export function unexplainedDecrease(prev: BlockState, next: BlockState, writeOff: readonly bigint[] | undefined): boolean {
  if (prev.priced === null || next.priced === null) return false;
  if (next.priced.d.up * prev.supply >= prev.priced.d.down * next.supply) return false;
  const remaining = prev.balances.map((b, k) => b - (writeOff?.[k] ?? 0n));
  if (remaining.some((b) => b < 0n)) return true;
  const xp = xpOf(remaining, next.rates);
  if (xp.some((x) => x <= 0n)) return true;
  const baseline = dBounds(xp, next.A);
  return next.priced.d.up * prev.supply < baseline.down * next.supply;
}

/**
 * Pure transition: folds one pool snapshot into the observer state, or throws
 * an OracleError and leaves `state` untouched.
 *
 * At the first snapshot of a new height h, the closing state of the previous
 * active height (the current head) is written into the ring buffer for the
 * interval [head.height, h) and blended into the EMA. Later snapshots at the
 * same height only replace the head, so they change nothing a read at a
 * height ≤ h sees.
 */
export function ingest(state: OracleState, config: OracleConfig, snapshot: PoolSnapshot): OracleState {
  const n = config.coins;
  const s = checkSnapshot(snapshot, n);
  const head = state.head;
  if (head !== null && s.height < head.height) {
    throw new OracleError("HEIGHT_REGRESSION", `snapshot height ${s.height} is below head ${head.height}`);
  }
  if (config.requireFinalized && (state.finalized === null || s.height > state.finalized)) {
    throw new OracleError("NOT_FINALIZED", `height ${s.height} is not finalized (finalized: ${state.finalized ?? "none"})`);
  }
  const block = evaluate(s);

  let ringPart: Pick<OracleState, "ring" | "index" | "cardinality"> = state;
  let prevClose = state.prevClose;
  let ema = state.ema;
  if (head === null) {
    const zeros = Object.freeze(new Array<bigint>(pairCount(n)).fill(0n));
    ringPart = writeObservation(state, Object.freeze({ height: s.height, from: s.height, cumDown: zeros, cumUp: zeros, unpriced: 0n, liquidity: 0n }));
  } else if (s.height > head.height) {
    const newest = newestObservation(state);
    const dt = s.height - head.height;
    const p = head.priced;
    ringPart = writeObservation(
      state,
      Object.freeze({
        height: s.height,
        from: head.height,
        cumDown: Object.freeze(p === null ? newest.cumDown : newest.cumDown.map((c, k) => c + at(p.spot, k).down * dt)),
        cumUp: Object.freeze(p === null ? newest.cumUp : newest.cumUp.map((c, k) => c + at(p.spot, k).up * dt)),
        unpriced: newest.unpriced + (p === null ? dt : 0n),
        liquidity: p === null ? 0n : p.d.down,
      }),
    );
    ema = advanceEma(state.ema, head, s.height, config);
    prevClose = head;
  }

  let { rateChanges, aChanges, writeOffs, incidents } = state;
  if (head !== null && !same(head.rates, block.rates)) rateChanges = mark(rateChanges, s.height);
  if (head !== null && head.A !== block.A) aChanges = mark(aChanges, s.height);
  if (s.writeOff?.some((w) => w > 0n) === true) writeOffs = mark(writeOffs, s.height);
  if (head !== null && unexplainedDecrease(head, block, s.writeOff)) incidents = mark(incidents, s.height);

  return Object.freeze({
    seq: state.seq + 1,
    finalized: state.finalized,
    head: block,
    prevClose,
    ring: ringPart.ring,
    index: ringPart.index,
    cardinality: ringPart.cardinality,
    cardinalityNext: state.cardinalityNext,
    ema: ema === null ? null : Object.freeze({ height: ema.height, down: Object.freeze(ema.down.slice()), up: Object.freeze(ema.up.slice()) }),
    rateChanges,
    aChanges,
    writeOffs,
    incidents,
  });
}

export function applyInput(state: OracleState, config: OracleConfig, input: OracleInput): OracleState {
  if (input === null || typeof input !== "object") throw badSnapshot("input must be an object");
  switch (input.type) {
    case "Snapshot":
      return ingest(state, config, input.snapshot);
    case "Grow":
      return grow(state, input.cardinalityNext);
    case "Finalize":
      return finalize(state, input.height);
    default:
      throw badSnapshot(`unknown input type ${String((input as { type?: unknown }).type)}`);
  }
}

/** Rebuilds the observer state from scratch. Throws on the first rejected input. */
export function replayObserver(config: OracleConfig, inputs: readonly OracleInput[]): OracleState {
  let state = initialState(config);
  for (const input of inputs) state = applyInput(state, config, input);
  return state;
}
