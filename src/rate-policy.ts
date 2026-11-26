import { BPS, MAX_COINS, MIN_COINS, OMER_INPUT_TOKENS, OMER_OUTPUT_TOKENS, TOKENS_PER_QUOTE, WAD } from "./constants.js";
import { OracleError } from "./errors.js";

// Reference model of a keeper-push RateOracle. ASSUMPTION: the policy below
// (bounds, step limit, minimum gap, maximum age, check order, revert reasons)
// is this library's reading of the product spec, not taken from a
// deployed contract. SPEC.md §3 lists it rule by rule and Open questions
// lists the choices that need confirmation.

/** A provider quote for one coin, in that coin's base units per million tokens. */
export interface OmerQuote {
  readonly inputPerMTok: bigint;
  readonly outputPerMTok: bigint;
}

/**
 * OMER rate of a coin, 1e18 precision: how many OMER-wei one base unit of the
 * coin buys, scaled by 1e18, so that balance·rate/1e18 is the balance in
 * OMER-wei. 1 OMER = 750 000 input + 250 000 output tokens, so one OMER costs
 * c = (750 000·in + 250 000·out)/1 000 000 base units and
 *
 *   rate = ⌊1e18 · 1e18 / c⌋ = ⌊1e36 · 1 000 000 / (750 000·in + 250 000·out)⌋.
 *
 * Rounded down: the pool never credits a coin with more OMER than it buys.
 */
export function omerRate(quote: OmerQuote): bigint {
  const { inputPerMTok, outputPerMTok } = quote;
  if (typeof inputPerMTok !== "bigint" || typeof outputPerMTok !== "bigint" || inputPerMTok < 0n || outputPerMTok < 0n) {
    throw new OracleError("INVALID_QUERY", "quote prices must be bigints >= 0");
  }
  const cost = OMER_INPUT_TOKENS * inputPerMTok + OMER_OUTPUT_TOKENS * outputPerMTok;
  if (cost === 0n) throw new OracleError("INVALID_QUERY", "a quote must price input or output tokens");
  return (WAD * WAD * TOKENS_PER_QUOTE) / cost;
}

export interface RatePolicy {
  /** Number of coins, 2..4. Every push sets all of them at once. */
  readonly coins: number;
  /** Inclusive per-coin bounds on an accepted rate. */
  readonly floor: readonly bigint[];
  readonly ceiling: readonly bigint[];
  /** Largest accepted change per coin, in bps of the current rate: |new − old|·10 000 ≤ maxStepBps·old. */
  readonly maxStepBps: bigint;
  /** Seconds that must pass between accepted pushes: at ≥ lastUpdate + minGap. */
  readonly minGap: bigint;
  /** Priced actions revert STALE when now − lastUpdate > maxAge. */
  readonly maxAge: bigint;
}

export interface RateState {
  /** null until the first accepted push. */
  readonly rates: readonly bigint[] | null;
  readonly lastUpdate: bigint | null;
}

/** Reasons a push is rejected, in the order they are checked. */
export const PUSH_REJECTIONS = ["NOT_KEEPER", "BAD_LENGTH", "TOO_SOON", "ZERO_RATE", "OUT_OF_BOUNDS", "STEP_TOO_LARGE"] as const;
export type PushRejection = (typeof PUSH_REJECTIONS)[number];

/** Reasons a priced action (swap, addLiquidity) reverts on the rate state. */
export const PRICED_REJECTIONS = ["NO_RATE", "STALE"] as const;
export type PricedRejection = (typeof PRICED_REJECTIONS)[number];

export interface KeeperPush {
  /** Block timestamp of the push. */
  readonly at: bigint;
  /** Whether the sender is on the keeper allowlist. */
  readonly fromKeeper: boolean;
  readonly rates: readonly bigint[];
}

export type PushResult =
  | { readonly accepted: true; readonly reason: null; readonly coin: null; readonly state: RateState }
  | { readonly accepted: false; readonly reason: PushRejection; readonly coin: number | null; readonly state: RateState };

export type PricedResult = { readonly ok: true; readonly reason: null } | { readonly ok: false; readonly reason: PricedRejection };

const isBigint = (v: unknown): v is bigint => typeof v === "bigint";

export function validatePolicy(policy: RatePolicy): void {
  const bad = (m: string): never => {
    throw new OracleError("INVALID_CONFIG", m);
  };
  if (policy === null || typeof policy !== "object") bad("policy must be an object");
  const n = policy.coins;
  if (!Number.isInteger(n) || n < MIN_COINS || n > MAX_COINS) bad(`coins must be ${MIN_COINS}..${MAX_COINS}`);
  if (!Array.isArray(policy.floor) || policy.floor.length !== n) bad(`floor must have ${n} entries`);
  if (!Array.isArray(policy.ceiling) || policy.ceiling.length !== n) bad(`ceiling must have ${n} entries`);
  for (let k = 0; k < n; k++) {
    const lo = policy.floor[k];
    const hi = policy.ceiling[k];
    if (!isBigint(lo) || lo < 1n) bad(`floor[${k}] must be a bigint >= 1`);
    if (!isBigint(hi) || hi < (lo as bigint)) bad(`ceiling[${k}] must be a bigint >= floor[${k}]`);
  }
  for (const key of ["maxStepBps", "minGap", "maxAge"] as const) {
    if (!isBigint(policy[key]) || policy[key] < 0n) bad(`${key} must be a bigint >= 0`);
  }
}

export const EMPTY_RATE_STATE: RateState = Object.freeze({ rates: null, lastUpdate: null });

function reject(state: RateState, reason: PushRejection, coin: number | null = null): PushResult {
  return { accepted: false, reason, coin, state };
}

/**
 * Applies one keeper push. A rejected push leaves the state unchanged (the
 * transaction reverts). Checks run in the order of PUSH_REJECTIONS and the
 * first failure is reported; per-coin checks report the lowest failing coin.
 * The first accepted push is exempt from the gap and step rules.
 */
export function pushRates(policy: RatePolicy, state: RateState, push: KeeperPush): PushResult {
  if (!isBigint(push.at) || push.at < 0n) throw new OracleError("INVALID_QUERY", "push time must be a bigint >= 0");
  if (state.lastUpdate !== null && push.at < state.lastUpdate) {
    throw new OracleError("HEIGHT_REGRESSION", `push at ${push.at} is before the last update ${state.lastUpdate}`);
  }
  if (!push.fromKeeper) return reject(state, "NOT_KEEPER");
  const rates = push.rates;
  if (!Array.isArray(rates) || rates.length !== policy.coins || !rates.every(isBigint)) return reject(state, "BAD_LENGTH");
  const prev = state.rates;
  if (prev !== null && state.lastUpdate !== null && push.at < state.lastUpdate + policy.minGap) return reject(state, "TOO_SOON");
  for (let k = 0; k < rates.length; k++) if ((rates[k] as bigint) <= 0n) return reject(state, "ZERO_RATE", k);
  for (let k = 0; k < rates.length; k++) {
    const r = rates[k] as bigint;
    if (r < (policy.floor[k] as bigint) || r > (policy.ceiling[k] as bigint)) return reject(state, "OUT_OF_BOUNDS", k);
  }
  if (prev !== null) {
    for (let k = 0; k < rates.length; k++) {
      const r = rates[k] as bigint;
      const old = prev[k] as bigint;
      const diff = r > old ? r - old : old - r;
      if (diff * BPS > policy.maxStepBps * old) return reject(state, "STEP_TOO_LARGE", k);
    }
  }
  return { accepted: true, reason: null, coin: null, state: Object.freeze({ rates: Object.freeze(rates.slice()), lastUpdate: push.at }) };
}

/**
 * Whether a priced action (swap, addLiquidity) at `now` passes the rate
 * checks. Exactly maxAge after the last update is still fresh. Proportional
 * removeLiquidity is not priced and never consults this.
 */
export function pricedCheck(policy: RatePolicy, state: RateState, now: bigint): PricedResult {
  if (state.rates === null || state.lastUpdate === null) return { ok: false, reason: "NO_RATE" };
  if (now - state.lastUpdate > policy.maxAge) return { ok: false, reason: "STALE" };
  return { ok: true, reason: null };
}

/** First second at which priced actions revert STALE, or null before the first push. */
export function staleAt(policy: RatePolicy, state: RateState): bigint | null {
  return state.lastUpdate === null ? null : state.lastUpdate + policy.maxAge + 1n;
}

/**
 * Stateful wrapper around `pushRates` / `pricedCheck`: the RateOracle a
 * ReferencePool reads. Listeners hear every accepted push.
 */
export class KeeperRateOracle {
  readonly policy: RatePolicy;
  #state: RateState = EMPTY_RATE_STATE;
  #listeners = new Set<(state: RateState) => void>();

  constructor(policy: RatePolicy) {
    validatePolicy(policy);
    this.policy = Object.freeze({ ...policy, floor: Object.freeze([...policy.floor]), ceiling: Object.freeze([...policy.ceiling]) });
  }

  get state(): RateState {
    return this.#state;
  }

  push(push: KeeperPush): PushResult {
    const result = pushRates(this.policy, this.#state, push);
    if (result.accepted) {
      this.#state = result.state;
      for (const l of [...this.#listeners]) l(result.state);
    }
    return result;
  }

  priced(now: bigint): PricedResult {
    return pricedCheck(this.policy, this.#state, now);
  }

  subscribe(listener: (state: RateState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/** Largest rate an accepted push could set for coin k from `current`: min(ceiling, ⌊current·(1 + step)⌋). */
export function maxReachable(policy: RatePolicy, current: bigint, k: number): bigint {
  const up = current + (current * policy.maxStepBps) / BPS;
  const ceiling = policy.ceiling[k] as bigint;
  return up < ceiling ? up : ceiling;
}

/** Smallest rate an accepted push could set for coin k from `current`: max(floor, ⌈current·(1 − step)⌉). */
export function minReachable(policy: RatePolicy, current: bigint, k: number): bigint {
  const step = (current * policy.maxStepBps) / BPS;
  const down = current - step;
  const floor = policy.floor[k] as bigint;
  return down > floor ? down : floor;
}
