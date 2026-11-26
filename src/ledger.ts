import { OracleError } from "./errors.js";
import { applyInput, initialState, validateConfig } from "./observer.js";
import { ema, peek, peekShare, read, readShare, sharePrice, spot, twap, twapRange } from "./reads.js";
import type { PriceBounds } from "./spot.js";
import type { Height, OracleConfig, OracleInput, OracleState, PairReport, PoolSnapshot, ReadOptions, ShareReport } from "./types.js";

/** Anything that publishes a snapshot after each committed pool transaction (ReferencePool, or an indexer over StablePool events). */
export interface SnapshotSource {
  subscribe(listener: (event: unknown, snapshot: PoolSnapshot) => void): () => void;
}

function freezeInput(input: OracleInput): OracleInput {
  if (input.type !== "Snapshot") return Object.freeze({ ...input });
  const s = input.snapshot;
  const snapshot: PoolSnapshot = Object.freeze({
    ...s,
    balances: Object.freeze([...s.balances]),
    rates: Object.freeze([...s.rates]),
    ...(s.writeOff === undefined ? {} : { writeOff: Object.freeze([...s.writeOff]) }),
  });
  return Object.freeze({ type: "Snapshot", snapshot });
}

/**
 * Append-only, read-only price observer for one StablePool. The input list is
 * the only source of truth; the state is a cache that
 * `replayObserver(config, inputs)` rebuilds exactly. Appends are atomic: a
 * rejected input changes nothing.
 */
export class PriceObserver {
  readonly config: OracleConfig;
  #inputs: OracleInput[] = [];
  #state: OracleState;
  #fault: OracleError | null = null;

  constructor(config: OracleConfig) {
    validateConfig(config);
    this.config = Object.freeze({ ...config });
    this.#state = initialState(this.config);
  }

  static fromInputs(config: OracleConfig, inputs: readonly OracleInput[]): PriceObserver {
    const o = new PriceObserver(config);
    for (const input of inputs) o.apply(input);
    return o;
  }

  apply(input: OracleInput): void {
    const frozen = freezeInput(input);
    this.#state = applyInput(this.#state, this.config, frozen);
    this.#inputs.push(frozen);
  }

  ingest(snapshot: PoolSnapshot): void {
    this.apply({ type: "Snapshot", snapshot });
  }

  grow(cardinalityNext: number): void {
    this.apply({ type: "Grow", cardinalityNext });
  }

  /** Records the highest final height. Needed before ingesting when `requireFinalized` is set. */
  finalize(height: Height): void {
    this.apply({ type: "Finalize", height });
  }

  /**
   * Feeds every snapshot a source publishes into the observer. A snapshot the
   * observer rejects does not revert the pool transaction: the observer
   * records the fault and every read throws FAULTED until it is rebuilt.
   */
  attach(source: SnapshotSource): () => void {
    return source.subscribe((_event, snapshot) => {
      if (this.#fault !== null) return;
      try {
        if (this.config.requireFinalized) this.finalize(snapshot.height);
        this.ingest(snapshot);
      } catch (error) {
        this.#fault = error instanceof OracleError ? error : new OracleError("FAULTED", String(error));
      }
    });
  }

  get fault(): OracleError | null {
    return this.#fault;
  }

  get state(): OracleState {
    return this.#state;
  }

  get inputs(): readonly OracleInput[] {
    return this.#inputs.slice();
  }

  #live(): OracleState {
    if (this.#fault !== null) throw new OracleError("FAULTED", `observer faulted: ${this.#fault.message}`);
    return this.#state;
  }

  read(h: Height, i: number, j: number, options?: ReadOptions): PairReport {
    return read(this.#live(), this.config, h, i, j, options);
  }

  peek(h: Height, i: number, j: number, options?: ReadOptions): PairReport {
    return peek(this.#live(), this.config, h, i, j, options);
  }

  readShare(h: Height, quote: number, options?: ReadOptions): ShareReport {
    return readShare(this.#live(), this.config, h, quote, options);
  }

  peekShare(h: Height, quote: number, options?: ReadOptions): ShareReport {
    return peekShare(this.#live(), this.config, h, quote, options);
  }

  spot(h: Height, i: number, j: number): PriceBounds {
    return spot(this.#live(), this.config, h, i, j);
  }

  twap(h: Height, i: number, j: number, window?: bigint): PriceBounds {
    return twap(this.#live(), this.config, h, i, j, window);
  }

  twapRange(h: Height, i: number, j: number, from: Height, to: Height): PriceBounds {
    return twapRange(this.#live(), this.config, h, i, j, from, to);
  }

  ema(h: Height, i: number, j: number): PriceBounds {
    return ema(this.#live(), this.config, h, i, j);
  }

  sharePrice(h: Height): PriceBounds {
    return sharePrice(this.#live(), h);
  }
}
