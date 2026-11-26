/** 1e18 fixed point. Prices, rates, fees and deviations use it (1e18 = 1.0 = 100%). */
export const WAD = 10n ** 18n;
/** Precision of the EMA decay factor. */
export const EXP_SCALE = 10n ** 36n;
/** Basis-point denominator. */
export const BPS = 10_000n;

/** Pools hold 2 to 4 OMER-normalized coins. */
export const MIN_COINS = 2;
export const MAX_COINS = 4;

/** Largest ring buffer (observations). */
export const MAX_CARDINALITY = 65_535;
/** Slack allowed between a pool-reported D and the exact invariant, in normalized units. */
export const D_TOLERANCE = 64n;
/** Marks (rate changes, write-offs, share-price incidents) remembered per kind. */
export const MARK_HISTORY = 64;

/** 1 OMER = 750,000 input tokens + 250,000 output tokens of inference. */
export const OMER_INPUT_TOKENS = 750_000n;
export const OMER_OUTPUT_TOKENS = 250_000n;
/** Feed prices are quoted per million tokens. */
export const TOKENS_PER_QUOTE = 1_000_000n;
