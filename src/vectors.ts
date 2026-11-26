import { BPS, OMER_INPUT_TOKENS, OMER_OUTPUT_TOKENS, TOKENS_PER_QUOTE } from "./constants.js";
import { OracleError } from "./errors.js";
import {
  EMPTY_RATE_STATE,
  PRICED_REJECTIONS,
  PUSH_REJECTIONS,
  maxReachable,
  minReachable,
  omerRate,
  pricedCheck,
  pushRates,
  validatePolicy,
  type OmerQuote,
  type RatePolicy,
  type RateState,
} from "./rate-policy.js";

// RateOracle reference vectors. Every number is a decimal string so Solidity
// (stdJson) and JavaScript read it without precision loss. Generation is
// deterministic: same library version, same bytes.

export const VECTOR_SCHEMA = "inferencefi-oracle/rate-oracle-vectors@1";

/** TEST mock coins. Symbols and decimals are illustrative only. */
export const TEST_COINS = [
  { symbol: "tFLOP", decimals: 18, quote: { inputPerMTok: 400_000_000_000_000_000n, outputPerMTok: 1_600_000_000_000_000_000n } },
  { symbol: "tPEARL", decimals: 6, quote: { inputPerMTok: 3_000_000n, outputPerMTok: 15_000_000n } },
  { symbol: "tONYX", decimals: 18, quote: { inputPerMTok: 2_500_000_000_000_000_000n, outputPerMTok: 10_000_000_000_000_000_000n } },
  { symbol: "tJADE", decimals: 8, quote: { inputPerMTok: 10_000n, outputPerMTok: 40_000n } },
] as const;

/** First block timestamp of every suite. */
export const VECTOR_EPOCH = 1_750_000_000n;

export type StepKind = "push" | "priced";

export interface VectorStep {
  readonly kind: StepKind;
  readonly at: bigint;
  /** push only: sender is on the keeper allowlist (priced steps: true). */
  readonly keeper: boolean;
  /** push only: the rates pushed (priced steps: empty). */
  readonly rates: readonly bigint[];
  /** push from a feed: the quotes the rates were derived from (empty otherwise). */
  readonly quotes: readonly OmerQuote[];
  /** push: accepted; priced: passes the rate checks. */
  readonly ok: boolean;
  /** Rejection reason, or "" when ok. */
  readonly reason: string;
  /** Lowest failing coin for per-coin reasons, else -1. */
  readonly coin: number;
  /** Oracle state after the step; zeros and 0 before the first accepted push. */
  readonly stateRates: readonly bigint[];
  readonly lastUpdate: bigint;
  /** What the step exercises, for humans. */
  readonly note: string;
}

export interface VectorSuite {
  readonly name: string;
  readonly coins: number;
  readonly symbols: readonly string[];
  readonly decimals: readonly number[];
  readonly policy: RatePolicy;
  readonly steps: readonly VectorStep[];
}

export interface VectorFile {
  readonly schema: string;
  readonly suites: readonly VectorSuite[];
}

class Recorder {
  readonly steps: VectorStep[] = [];
  state: RateState = EMPTY_RATE_STATE;
  constructor(readonly policy: RatePolicy) {}

  #post(): Pick<VectorStep, "stateRates" | "lastUpdate"> {
    return {
      stateRates: this.state.rates === null ? new Array<bigint>(this.policy.coins).fill(0n) : this.state.rates.slice(),
      lastUpdate: this.state.lastUpdate ?? 0n,
    };
  }

  push(at: bigint, rates: readonly bigint[], note: string, opts: { keeper?: boolean; quotes?: readonly OmerQuote[]; expect?: string } = {}): boolean {
    const keeper = opts.keeper ?? true;
    const r = pushRates(this.policy, this.state, { at, fromKeeper: keeper, rates });
    const reason = r.reason ?? "";
    if (opts.expect !== undefined && opts.expect !== reason) {
      throw new OracleError("INVALID_QUERY", `vector "${note}" expected "${opts.expect}" but got "${reason}"`);
    }
    this.state = r.state;
    this.steps.push({ kind: "push", at, keeper, rates: rates.slice(), quotes: opts.quotes ?? [], ok: r.accepted, reason, coin: r.coin ?? -1, ...this.#post(), note });
    return r.accepted;
  }

  priced(at: bigint, note: string, expect?: string): boolean {
    const r = pricedCheck(this.policy, this.state, at);
    const reason = r.reason ?? "";
    if (expect !== undefined && expect !== reason) throw new OracleError("INVALID_QUERY", `vector "${note}" expected "${expect}" but got "${reason}"`);
    this.steps.push({ kind: "priced", at, keeper: true, rates: [], quotes: [], ok: r.ok, reason, coin: -1, ...this.#post(), note });
    return r.ok;
  }
}

function policyAround(base: readonly bigint[], widthBps: bigint, maxStepBps: bigint, minGap: bigint, maxAge: bigint): RatePolicy {
  const policy: RatePolicy = {
    coins: base.length,
    floor: base.map((r) => r - (r * widthBps) / BPS),
    ceiling: base.map((r) => r + (r * widthBps) / BPS),
    maxStepBps,
    minGap,
    maxAge,
  };
  validatePolicy(policy);
  return policy;
}

function suite(name: string, n: number, policy: RatePolicy, steps: readonly VectorStep[]): VectorSuite {
  const coins = TEST_COINS.slice(0, n);
  return { name, coins: n, symbols: coins.map((c) => c.symbol), decimals: coins.map((c) => c.decimals), policy, steps };
}

const baseRates = (n: number): bigint[] => TEST_COINS.slice(0, n).map((c) => omerRate(c.quote));

/** Hand-written edge cases: every rejection reason, every inclusive/exclusive boundary, and the check order. */
function boundarySuite(): VectorSuite {
  const base = baseRates(2);
  const policy = policyAround(base, 2_000n, 500n, 60n, 3_600n);
  const rec = new Recorder(policy);
  const [b0, b1] = base as [bigint, bigint];
  const [f0, f1] = policy.floor as [bigint, bigint];
  const [, c1] = policy.ceiling as [bigint, bigint];
  let t = VECTOR_EPOCH;

  rec.priced(t, "priced action before any push reverts", "NO_RATE");
  rec.push(t, base, "non-keeper push", { keeper: false, expect: "NOT_KEEPER" });
  rec.push(t, [b0], "too few rates", { expect: "BAD_LENGTH" });
  rec.push(t, [b0, b1, b1], "too many rates", { expect: "BAD_LENGTH" });
  rec.push(t, [b0, 0n], "zero rate on coin 1", { expect: "ZERO_RATE" });
  rec.push(t, [f0 - 1n, b1], "one below the floor on coin 0", { expect: "OUT_OF_BOUNDS" });
  rec.push(t, [b0, c1 + 1n], "one above the ceiling on coin 1", { expect: "OUT_OF_BOUNDS" });
  rec.push(t, [f0, c1], "first push at floor and ceiling exactly: inclusive, no step rule", { expect: "" });
  rec.push(t, base, "same-second push: too soon", { expect: "TOO_SOON" });
  rec.priced(t, "priced action right after the push", "");
  rec.push(t + 59n, base, "one second before the gap ends", { expect: "TOO_SOON" });
  rec.push(t + 59n, [0n, 0n], "too soon is checked before zero rate", { expect: "TOO_SOON" });
  t += 60n;
  rec.push(t, [b0, c1], "non-keeper is checked before everything", { keeper: false, expect: "NOT_KEEPER" });
  const up0 = maxReachable(policy, f0, 0);
  rec.push(t, [up0 + 1n, c1], "one wei past the maximum step up", { expect: "STEP_TOO_LARGE" });
  rec.push(t, [b0, c1 + 1n], "bounds are checked before the step", { expect: "OUT_OF_BOUNDS" });
  rec.push(t, [up0, c1], "exactly the maximum step up, gap exactly met", { expect: "" });
  t += 60n;
  const down1 = minReachable(policy, c1, 1);
  rec.push(t, [up0, down1 - 1n], "one wei past the maximum step down on coin 1", { expect: "STEP_TOO_LARGE" });
  rec.push(t, [up0, down1], "exactly the maximum step down", { expect: "" });
  rec.priced(t + 3_600n, "exactly maxAge after the update is fresh", "");
  rec.priced(t + 3_601n, "one second past maxAge is stale", "STALE");
  t += 10_000n;
  rec.priced(t, "still stale during an outage", "STALE");
  const cur = rec.state.rates as readonly bigint[];
  const jump = [maxReachable(policy, cur[0] as bigint, 0) + 1n, cur[1] as bigint];
  rec.push(t, jump, "after staleness the step rule still applies", { expect: "STEP_TOO_LARGE" });
  const recover = [maxReachable(policy, cur[0] as bigint, 0), cur[1] as bigint];
  rec.push(t, recover, "recovery push within one step", { expect: "" });
  rec.priced(t, "recovered", "");
  rec.push(t + 60n, rec.state.rates as readonly bigint[], "an unchanged push is accepted and refreshes the age", { expect: "" });
  rec.priced(t + 60n + 3_600n, "fresh again thanks to the unchanged push", "");
  return suite("boundaries-2coin", 2, policy, rec.steps);
}

/** 64-bit LCG (Knuth MMIX constants): deterministic and trivially portable. */
class Lcg {
  #s: bigint;
  constructor(seed: bigint) {
    this.#s = seed & 0xffff_ffff_ffff_ffffn;
  }
  next(): bigint {
    this.#s = (this.#s * 6364136223846793005n + 1442695040888963407n) & 0xffff_ffff_ffff_ffffn;
    return this.#s >> 16n;
  }
  /** Uniform-ish integer in [0, bound). */
  below(bound: bigint): bigint {
    return this.next() % bound;
  }
}

interface FeedPlan {
  readonly name: string;
  readonly coins: number;
  readonly seed: bigint;
  readonly widthBps: bigint;
  readonly maxStepBps: bigint;
  readonly minGap: bigint;
  readonly maxAge: bigint;
  readonly ticks: number;
}

/** Moves a price by a random factor in [1 − maxBps, 1 + maxBps], never below 1. */
function wiggle(rng: Lcg, price: bigint, maxBps: bigint): bigint {
  const bps = rng.below(2n * maxBps + 1n) - maxBps;
  const next = price + (price * bps) / BPS;
  return next < 1n ? 1n : next;
}

/**
 * A keeper replaying a provider price feed. Each tick the clock moves on,
 * quotes drift (occasionally shock), and one of: the keeper pushes the raw
 * feed rate, pushes it clamped to what the policy allows, a stranger pushes,
 * or a priced action probes freshness. Some ticks skip past maxAge.
 */
function feedSuite(plan: FeedPlan): VectorSuite {
  const base = baseRates(plan.coins);
  const policy = policyAround(base, plan.widthBps, plan.maxStepBps, plan.minGap, plan.maxAge);
  const rec = new Recorder(policy);
  const rng = new Lcg(plan.seed);
  let quotes: OmerQuote[] = TEST_COINS.slice(0, plan.coins).map((c) => ({ ...c.quote }));
  let t = VECTOR_EPOCH;
  rec.push(t, quotes.map(omerRate), "initial push from the feed", { quotes, expect: "" });
  for (let tick = 0; tick < plan.ticks; tick++) {
    const roll = rng.below(100n);
    if (roll < 4n) t += plan.maxAge + 1n + rng.below(plan.maxAge + 1n);
    else t += rng.below(2n * plan.minGap + 30n);
    const shock = rng.below(100n) < 6n;
    quotes = quotes.map((q) => ({
      inputPerMTok: wiggle(rng, q.inputPerMTok, shock ? 1_500n : 150n),
      outputPerMTok: wiggle(rng, q.outputPerMTok, shock ? 1_500n : 150n),
    }));
    const feed = quotes.map(omerRate);
    const action = rng.below(100n);
    if (action < 40n) {
      rec.push(t, feed, "keeper pushes the raw feed", { quotes });
    } else if (action < 75n) {
      const cur = rec.state.rates ?? feed;
      const clamped = feed.map((f, k) => {
        const c = cur[k] as bigint;
        const lo = minReachable(policy, c, k);
        const hi = maxReachable(policy, c, k);
        return f < lo ? lo : f > hi ? hi : f;
      });
      rec.push(t, clamped, "keeper pushes the feed clamped to the step and bounds", { quotes });
    } else if (action < 80n) {
      rec.push(t, feed, "stranger pushes", { keeper: false, quotes });
    } else {
      rec.priced(t, "priced action probes freshness");
    }
  }
  return suite(plan.name, plan.coins, policy, rec.steps);
}

export function generateVectors(): VectorFile {
  return {
    schema: VECTOR_SCHEMA,
    suites: [
      boundarySuite(),
      feedSuite({ name: "feed-2coin", coins: 2, seed: 0x2c01n, widthBps: 3_000n, maxStepBps: 500n, minGap: 60n, maxAge: 3_600n, ticks: 160 }),
      feedSuite({ name: "feed-3coin", coins: 3, seed: 0x3c01n, widthBps: 1_200n, maxStepBps: 200n, minGap: 0n, maxAge: 900n, ticks: 160 }),
      feedSuite({ name: "feed-4coin", coins: 4, seed: 0x4c01n, widthBps: 5_000n, maxStepBps: 1_000n, minGap: 300n, maxAge: 86_400n, ticks: 160 }),
    ],
  };
}

const str = (v: bigint): string => v.toString(10);

/**
 * One suite as compact JSON for Solidity replay: only the fields the Foundry
 * template reads, no whitespace. stdJson re-encodes the whole document on
 * every read, so size is gas.
 */
export function suiteJsonCompact(s: VectorSuite): string {
  const out = {
    name: s.name,
    coins: s.coins,
    policy: {
      floor: s.policy.floor.map(str),
      ceiling: s.policy.ceiling.map(str),
      maxStepBps: str(s.policy.maxStepBps),
      minGap: str(s.policy.minGap),
      maxAge: str(s.policy.maxAge),
    },
    stepCount: s.steps.length,
    steps: s.steps.map((x) => ({
      kind: x.kind,
      at: str(x.at),
      keeper: x.keeper,
      rates: x.rates.map(str),
      ok: x.ok,
      reason: x.reason,
      coin: x.coin,
      stateRates: x.stateRates.map(str),
      lastUpdate: str(x.lastUpdate),
    })),
  };
  return `${JSON.stringify(out)}\n`;
}

/** The vector file as stable JSON text (two-space indent, trailing newline). */
export function vectorsJson(file: VectorFile = generateVectors()): string {
  const out = {
    schema: file.schema,
    omer: { inputTokens: str(OMER_INPUT_TOKENS), outputTokens: str(OMER_OUTPUT_TOKENS), tokensPerQuote: str(TOKENS_PER_QUOTE) },
    reasons: { push: PUSH_REJECTIONS, priced: PRICED_REJECTIONS },
    suiteCount: file.suites.length,
    suites: file.suites.map((s) => ({
      name: s.name,
      coins: s.coins,
      symbols: s.symbols,
      decimals: s.decimals,
      policy: {
        floor: s.policy.floor.map(str),
        ceiling: s.policy.ceiling.map(str),
        maxStepBps: str(s.policy.maxStepBps),
        minGap: str(s.policy.minGap),
        maxAge: str(s.policy.maxAge),
      },
      stepCount: s.steps.length,
      steps: s.steps.map((x) => ({
        kind: x.kind,
        at: str(x.at),
        keeper: x.keeper,
        rates: x.rates.map(str),
        quotes: x.quotes.map((q) => ({ inputPerMTok: str(q.inputPerMTok), outputPerMTok: str(q.outputPerMTok) })),
        ok: x.ok,
        reason: x.reason,
        coin: x.coin,
        stateRates: x.stateRates.map(str),
        lastUpdate: str(x.lastUpdate),
        note: x.note,
      })),
    })),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}
