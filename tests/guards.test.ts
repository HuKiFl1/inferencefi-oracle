import { describe, expect, it } from "vitest";
import {
  PriceObserver,
  dBounds,
  ingest,
  initialState,
  peek,
  peekShare,
  read,
  readShare,
  replayObserver,
  unexplainedDecrease,
  type OracleConfig,
  type OracleState,
  type PoolSnapshot,
} from "../src/index.js";
import { A, WAD, config, expectCode, snap } from "./helpers.js";

function fold(c: OracleConfig, snapshots: readonly PoolSnapshot[]): OracleState {
  return replayObserver(c, snapshots.map((snapshot) => ({ type: "Snapshot" as const, snapshot })));
}

const even = (h: bigint, k = 100n) => snap(h, [WAD * k, WAD * k, WAD * k]);
const skew = (h: bigint, a: bigint) => snap(h, [WAD * a, WAD * 100n, WAD * 100n]);

describe("staleness", () => {
  it("passes at exactly maxStale since the last completed interval and reverts one unit later", () => {
    const c = config({ maxStale: 50n, twapWindow: 10n, emaHalfLife: 10n });
    const state = fold(c, [even(10n), even(20n)]);
    expect(read(state, c, 70n, 0, 1).asOf).toBe(20n);
    expectCode(() => read(state, c, 71n, 0, 1), "STALE");
    expect(peek(state, c, 71n, 0, 1).failed).toEqual(["STALE"]);
  });

  it("a snapshot at the current height does not refresh staleness (it is not completed yet)", () => {
    const c = config({ maxStale: 5n, twapWindow: 5n, emaHalfLife: 5n });
    const state = fold(c, [even(10n), even(30n)]);
    expectCode(() => read(state, c, 30n, 0, 1), "STALE");
    expect(read(state, c, 31n, 0, 1).asOf).toBe(30n);
  });
});

describe("minimum liquidity", () => {
  const c = config({ minLiquidity: 250n * WAD, twapWindow: 10n, emaHalfLife: 20n });

  it("requires ⌊D⌋ >= minLiquidity at every interval of the guard window max(window, half-life)", () => {
    // 300 at 10, a 150 dip at 15..16, 300 again from 17.
    const state = fold(c, [even(10n), even(15n, 50n), even(17n)]);
    expectCode(() => read(state, c, 30n, 0, 1), "LOW_LIQUIDITY");
    // The dip leaves the 20-block guard window at 37.
    expectCode(() => read(state, c, 36n, 0, 1), "LOW_LIQUIDITY");
    expect(read(state, c, 37n, 0, 1).failed).toEqual([]);
  });

  it("checks the latest completed interval too", () => {
    const state = fold(c, [even(10n), even(40n, 50n)]);
    expect(read(state, c, 40n, 0, 1).failed).toEqual([]);
    expectCode(() => read(state, c, 41n, 0, 1), "LOW_LIQUIDITY");
  });
});

describe("TWAP–EMA deviation breaker", () => {
  it("reverts when |TWAP − EMA| / min exceeds maxDeviation, and passes at the bound", () => {
    const base = config({ twapWindow: 5n, emaHalfLife: 50n });
    const snaps = [skew(10n, 100n), skew(100n, 300n)];
    const probe = peek(fold(base, snaps), base, 110n, 0, 1);
    expect(probe.deviation > 0n).toBe(true);
    const ok = config({ twapWindow: 5n, emaHalfLife: 50n, maxDeviation: probe.deviation });
    expect(read(fold(ok, snaps), ok, 110n, 0, 1).deviation).toBe(probe.deviation);
    const tight = config({ twapWindow: 5n, emaHalfLife: 50n, maxDeviation: probe.deviation - 1n });
    expectCode(() => read(fold(tight, snaps), tight, 110n, 0, 1), "DEVIATION");
  });

  it("deviation is an upper bound of the relative gap", () => {
    const c = config({ twapWindow: 5n, emaHalfLife: 50n });
    const r = peek(fold(c, [skew(10n, 100n), skew(100n, 300n)]), c, 110n, 0, 1);
    const gap = r.twap.down > r.ema.up ? r.twap.down - r.ema.up : r.ema.down - r.twap.up;
    const lowest = r.twap.down < r.ema.down ? r.twap.down : r.ema.down;
    expect(r.deviation * lowest >= gap * WAD).toBe(true);
  });
});

describe("A changes", () => {
  it("are flagged over the guard window; spot uses the A of the closing snapshot", () => {
    const c = config({ twapWindow: 10n, emaHalfLife: 10n });
    const b = [WAD * 300n, WAD * 100n, WAD * 100n];
    const state = fold(c, [snap(90n, b), snap(150n, b, { A: 2n * A })]);
    const r = read(state, c, 151n, 0, 1);
    expect(r.flags.aChanged).toBe(true);
    expect(read(state, c, 161n, 0, 1).flags.aChanged).toBe(false);
    const before = read(fold(c, [snap(90n, b)]), c, 120n, 0, 1).spot;
    // Larger A flattens the curve: the scarce coin's discount shrinks.
    expect(r.spot.down > before.up).toBe(true);
  });
});

describe("share price monotonicity", () => {
  const c = config({ twapWindow: 10n, emaHalfLife: 10n, quarantine: 20n });
  const pool = (h: bigint, b: bigint[], supply: bigint, extra: Partial<PoolSnapshot> = {}) => snap(h, b, { supply, ...extra });

  it("an unexplained decrease is flagged and quarantines share reads", () => {
    const state = fold(c, [pool(10n, [WAD * 100n, WAD * 100n, WAD * 100n], 300n * WAD), pool(20n, [WAD * 99n, WAD * 100n, WAD * 100n], 300n * WAD)]);
    expect(state.incidents.heights).toEqual([20n]);
    expectCode(() => readShare(state, c, 21n, 0), "SHARE_PRICE_DECREASE");
    expect(peekShare(state, c, 39n, 0).failed).toContain("SHARE_PRICE_DECREASE");
    expect(readShare(state, c, 40n, 0).flags.sharePriceIncident).toBe(false);
    // Pair reads are not quarantined, only flagged.
    expect(read(state, c, 21n, 0, 1).flags.sharePriceIncident).toBe(true);
  });

  it("a recorded write-off (impaired channel-backed credit) explains the decrease", () => {
    const state = fold(c, [
      pool(10n, [WAD * 100n, WAD * 100n, WAD * 100n], 300n * WAD),
      pool(20n, [WAD * 99n, WAD * 100n, WAD * 100n], 300n * WAD, { writeOff: [WAD, 0n, 0n] }),
    ]);
    expect(state.incidents.heights).toEqual([]);
    expect(readShare(state, c, 21n, 0).flags).toMatchObject({ writeOff: true, sharePriceIncident: false });
  });

  it("a write-off smaller than the drop does not explain it", () => {
    const prev = fold(c, [pool(10n, [WAD * 100n, WAD * 100n, WAD * 100n], 300n * WAD)]).head!;
    const next = fold(c, [pool(20n, [WAD * 98n, WAD * 100n, WAD * 100n], 300n * WAD)]).head!;
    expect(unexplainedDecrease(prev, next, [WAD, 0n, 0n])).toBe(true);
    expect(unexplainedDecrease(prev, next, [2n * WAD, 0n, 0n])).toBe(false);
    expect(unexplainedDecrease(prev, next, [101n * WAD, 0n, 0n])).toBe(true);
  });

  it("rate changes and A changes are explained; value-preserving moves never flag", () => {
    const rates = [WAD - WAD / 100n, WAD, WAD];
    const half = A / 2n;
    const xp = (b: bigint[]) => b.map((x, k) => (x * rates[k]!) / WAD);
    const d70 = dBounds(xp([WAD * 300n, WAD * 100n, WAD * 100n]), half);
    const d80 = dBounds(xp([WAD * 400n, WAD * 100n, WAD * 100n]), half);
    const mintedSupply = (500n * WAD * d80.down) / d70.up;
    const state = fold(c, [
      pool(10n, [WAD * 300n, WAD * 100n, WAD * 100n], 500n * WAD),
      pool(60n, [WAD * 300n, WAD * 100n, WAD * 100n], 500n * WAD, { A: half }),
      { ...pool(70n, [WAD * 300n, WAD * 100n, WAD * 100n], 500n * WAD, { A: half }), rates },
      // Deposit: shares minted in proportion to the D increase, rounded down.
      { ...pool(80n, [WAD * 400n, WAD * 100n, WAD * 100n], mintedSupply, { A: half }), rates },
    ]);
    expect(state.incidents.heights).toEqual([]);
    expect(state.rateChanges.heights).toEqual([70n]);
    expect(state.aChanges.heights).toEqual([60n]);
  });
});

describe("finality (only ingest heights that cannot be reorganized)", () => {
  const c = config({ requireFinalized: true });

  it("accepts only snapshots at or below the recorded finalized height", () => {
    const o = new PriceObserver(c);
    expectCode(() => o.ingest(even(10n)), "NOT_FINALIZED");
    o.finalize(10n);
    o.ingest(even(10n));
    expectCode(() => o.ingest(even(11n)), "NOT_FINALIZED");
    o.finalize(12n);
    o.ingest(even(12n));
    expectCode(() => o.finalize(11n), "HEIGHT_REGRESSION");
    expect(o.inputs.map((x) => x.type)).toEqual(["Finalize", "Snapshot", "Finalize", "Snapshot"]);
    expect(replayObserver(c, o.inputs)).toEqual(o.state);
  });

  it("is off by default", () => {
    expect(fold(config(), [even(10n)]).finalized).toBeNull();
  });
});

describe("errors on bad input", () => {
  it("validates the config", () => {
    for (const bad of [
      { coins: 1 },
      { coins: 9 },
      { cardinality: 0 },
      { cardinality: 70_000 },
      { emaHalfLife: 0n },
      { twapWindow: 0n },
      { maxStale: -1n },
      { emaPriceCap: 0n },
      { requireFinalized: "yes" as unknown as boolean },
    ] as Partial<OracleConfig>[]) {
      expectCode(() => initialState(config(bad)), "INVALID_CONFIG");
    }
  });

  it("validates snapshots and their order", () => {
    const c = config();
    const s0 = initialState(c);
    expectCode(() => ingest(s0, c, { ...even(10n), balances: [WAD, WAD] }), "INVALID_SNAPSHOT");
    expectCode(() => ingest(s0, c, { ...even(10n), rates: [0n, WAD, WAD] }), "INVALID_SNAPSHOT");
    expectCode(() => ingest(s0, c, { ...even(10n), A: 0n }), "INVALID_SNAPSHOT");
    expectCode(() => ingest(s0, c, { ...even(10n), writeOff: [1n] }), "INVALID_SNAPSHOT");
    expectCode(() => ingest(s0, c, { ...even(10n), height: -1n }), "INVALID_SNAPSHOT");
    expectCode(() => ingest(s0, c, { ...even(10n), supply: -1n }), "INVALID_SNAPSHOT");
    const s1 = ingest(s0, c, even(10n));
    expectCode(() => ingest(s1, c, even(9n)), "HEIGHT_REGRESSION");
    expectCode(() => read(s1, c, 9n, 0, 1), "HEIGHT_REGRESSION");
    expectCode(() => read(initialState(c), c, 9n, 0, 1), "NO_DATA");
  });

  it("checks a reported D against the exact invariant", () => {
    const c = config();
    const s = snap(10n, [WAD * 300n, WAD * 100n, WAD * 100n]);
    const d = dBounds(s.balances, A);
    expect(ingest(initialState(c), c, { ...s, D: d.down + 64n }).seq).toBe(1);
    expectCode(() => ingest(initialState(c), c, { ...s, D: d.up + 65n }), "SNAPSHOT_MISMATCH");
    expectCode(() => ingest(initialState(c), c, { ...s, D: d.down - 65n }), "SNAPSHOT_MISMATCH");
  });

  it("guard windows that reach below the ring or height 0 revert", () => {
    const c = config({ twapWindow: 10n, emaHalfLife: 30n });
    const state = fold(c, [even(10n), even(20n)]);
    expectCode(() => read(state, c, 25n, 0, 1), "OBSERVATION_TOO_OLD");
    expectCode(() => read(state, c, 25n, 0, 1, { window: 30n }), "OBSERVATION_TOO_OLD");
    expect(read(state, c, 40n, 0, 1).guardWindow).toBe(30n);
  });

  it("an unpriced interval inside the guard window is UNPRICEABLE", () => {
    const c = config({ twapWindow: 5n, emaHalfLife: 5n });
    const state = fold(c, [even(10n), snap(20n, [WAD, 0n, WAD], { supply: 2n * WAD }), even(22n)]);
    expectCode(() => read(state, c, 23n, 0, 1), "UNPRICEABLE");
    expect(read(state, c, 30n, 0, 1).failed).toEqual([]);
  });
});
