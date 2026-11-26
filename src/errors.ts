export type OracleErrorCode =
  /** The configuration is malformed. */
  | "INVALID_CONFIG"
  /** A pool snapshot is malformed. */
  | "INVALID_SNAPSHOT"
  /** A read was called with bad arguments. */
  | "INVALID_QUERY"
  /** A snapshot or query height is below the observer's head. */
  | "HEIGHT_REGRESSION"
  /** A snapshot's reported D is not the invariant of its balances. */
  | "SNAPSHOT_MISMATCH"
  /** Nothing has been observed yet (or no interval has completed before the query height). */
  | "NO_DATA"
  /** The last completed interval is older than maxStale. */
  | "STALE"
  /** Some interval in the guard window had less than minLiquidity. */
  | "LOW_LIQUIDITY"
  /** Some interval in the window had no price (a coin at zero, or no shares). */
  | "UNPRICEABLE"
  /** The window starts before the oldest observation in the ring buffer. */
  | "OBSERVATION_TOO_OLD"
  /** TWAP and EMA differ by more than maxDeviation. */
  | "DEVIATION"
  /** Share-price read during the quarantine after an unexplained share-price decrease. */
  | "SHARE_PRICE_DECREASE"
  /** The observer rejected a snapshot pushed by an attached pool and refuses to report until rebuilt. */
  | "FAULTED"
  /** `requireFinalized` is set and the input is above the recorded finalized height. */
  | "NOT_FINALIZED"
  /** Research term tape: input that is not a settled reservation. */
  | "NOT_SETTLED"
  /** Research term tape: a malformed settled reservation. */
  | "INVALID_SETTLEMENT"
  /** Research term tape: a reservation id already on the tape. */
  | "DUPLICATE_RESERVATION"
  /** Research term tape: no forward price at that tenor. */
  | "NO_FORWARD";

export class OracleError extends Error {
  override readonly name = "OracleError";
  readonly code: OracleErrorCode;

  constructor(code: OracleErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function isOracleError(value: unknown): value is OracleError {
  return value instanceof OracleError;
}

/** Codes a guarded read can fail with that `peek` collects instead of throwing. */
export const GUARD_CODES: readonly OracleErrorCode[] = Object.freeze(["STALE", "LOW_LIQUIDITY", "DEVIATION", "SHARE_PRICE_DECREASE"]);
