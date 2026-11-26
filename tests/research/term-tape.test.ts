import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BPS,
  forwardCurve,
  forwardPrice,
  ingestSettlement,
  initialTape,
  replayTape,
  trimmedMean,
  weightedMedian,
  type FcuSettlement,
  type TermTapeConfig,
  type TermTapeInput,
  type WeightedPrice,
} from "../../src/research/index.js";
import { RUNS, WAD, expectCode } from "../helpers.js";

const BPD = 100n; // blocks per day, small so tests stay readable
const T0 = 1_000_000n;

function tapeConfig(overrides: Partial<TermTapeConfig> = {}): TermTapeConfig {
  return {
    grade: "grade-a",
    blocksPerDay: BPD,
    lookbackBlocks: 100_000n,
    trimBps: 2_500n,
    minBucketUnits: 10n,
    minUnits: 1n,
    maxPerBucket: 4_096,
    requireFinalized: false,
    ...overrides,
  };
}

let seq = 0;
function settle(o: { tenor?: number; price: bigint; units: bigint; at?: bigint; outcome?: "Served" | "Defaulted"; undelivered?: bigint; id?: string; holders?: FcuSettlement["holders"] }): FcuSettlement {
  const tenor = o.tenor ?? 7;
  const at = o.at ?? T0;
  const windowStart = at - BigInt(tenor) * BPD;
  const outcome = o.outcome ?? "Served";
  return {
    type: "FcuSettled",
    reservationId: o.id ?? `r${seq++}`,
    grade: "grade-a",
    formedAt: windowStart - 10n,
    windowStart,
    tenorDays: tenor,
    pricePerUnitHour: o.price,
    units: o.units,
    outcome,
    undeliveredUnits: o.undelivered ?? (outcome === "Served" ? 0n : o.units),
    settledAt: at,
    ...(o.holders === undefined ? {} : { holders: o.holders }),
  };
}

const settlementArb = fc.record({
  tenor: fc.integer({ min: 1, max: 30 }),
  price: fc.bigInt({ min: 1n, max: 10n ** 12n }),
  units: fc.bigInt({ min: 1n, max: 10n ** 6n }),
  dt: fc.integer({ min: 0, max: 50 }),
  defaulted: fc.boolean(),
});

function tapeOf(xs: readonly { tenor: number; price: bigint; units: bigint; dt: number; defaulted: boolean }[]): FcuSettlement[] {
  let at = T0;
  return xs.map((x, k) => {
    at += BigInt(x.dt);
    return settle({ id: `s${k}`, tenor: x.tenor, price: x.price, units: x.units, at, outcome: x.defaulted ? "Defaulted" : "Served" });
  });
}

const cfg = tapeConfig();

describe("aggregation primitives", () => {
  it("trimmed mean: whole and fractional trims, weights in units", () => {
    const pts: WeightedPrice[] = [{ price: 100n, units: 1n }, { price: 200n, units: 2n }, { price: 1_000n, units: 1n }];
    expect(trimmedMean(pts, 2_500n)).toEqual({ down: 200n, up: 200n });
    // 0.4 units off each side: (100·0.6 + 200·2 + 1000·0.6) / 3.2 = 331.25
    expect(trimmedMean(pts, 1_000n)).toEqual({ down: 331n, up: 332n });
    expect(trimmedMean(pts, 0n)).toEqual({ down: 375n, up: 375n });
    expect(trimmedMean([], 0n)).toBeNull();
    expectCode(() => trimmedMean(pts, 5_000n), "INVALID_QUERY");
    expect(weightedMedian(pts)).toBe(200n);
    expect(weightedMedian([{ price: 5n, units: 3n }, { price: 9n, units: 1n }])).toBe(5n);
  });

  it(`outlier bound: an adversary with less than the trimmed mass moves the price only within honest quantiles`, () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ price: fc.bigInt({ min: 1n, max: 10n ** 9n }), units: fc.bigInt({ min: 1n, max: 10n ** 4n }) }), { minLength: 1, maxLength: 30 }),
        fc.array(fc.record({ price: fc.bigInt({ min: 1n, max: 10n ** 15n }), units: fc.bigInt({ min: 1n, max: 10n ** 4n }) }), { maxLength: 10 }),
        fc.bigInt({ min: 1n, max: 4_999n }),
        (honest, adversary, trim) => {
          const h = honest.reduce((a, p) => a + p.units, 0n);
          const a = adversary.reduce((s, p) => s + p.units, 0n);
          const w = h + a;
          // Only meaningful when the adversary holds less than the trimmed mass: a·BPS < trim·w.
          if (a * BPS >= trim * w) return;
          const got = trimmedMean([...honest, ...adversary], trim)!;
          // Honest units at mass m = trim·w − a·BPS (scaled by BPS) from each end bound the result.
          const m = trim * w - a * BPS;
          const asc = [...honest].sort((x, y) => (x.price < y.price ? -1 : x.price > y.price ? 1 : 0));
          const covering = (list: WeightedPrice[]) => {
            let cum = 0n;
            for (const p of list) {
              cum += p.units * BPS;
              if (cum > m) return p.price;
            }
            return list.at(-1)!.price;
          };
          const lo = covering(asc);
          const hi = covering([...asc].reverse());
          expect(got.down >= lo).toBe(true);
          expect(got.up <= hi).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("without trimming a single outlier moves the mean arbitrarily (why the default trims 25% per side)", () => {
    const honest = [{ price: 100n, units: 90n }];
    const outlier = [{ price: 10n ** 9n, units: 10n }];
    expect(trimmedMean([...honest, ...outlier], 0n)!.down > 10n ** 7n).toBe(true);
    expect(trimmedMean([...honest, ...outlier], 2_500n)).toEqual({ down: 100n, up: 100n });
  });
});

describe("term tape: forward curve", () => {
  it("is deterministic: replay equals incremental ingest, and reads are pure", () => {
    fc.assert(
      fc.property(fc.array(settlementArb, { minLength: 1, maxLength: 60 }), fc.integer({ min: 1, max: 200 }), (xs, extra) => {
        const inputs = tapeOf(xs);
        let tape = initialTape(cfg);
        for (const s of inputs) tape = ingestSettlement(tape, cfg, s);
        expect(replayTape(cfg, inputs)).toEqual(tape);
        const h = inputs.at(-1)!.settledAt + BigInt(extra);
        const a = forwardCurve(tape, cfg, h);
        expect(forwardCurve(replayTape(cfg, inputs), cfg, h)).toEqual(a);
        expect(Object.isFrozen(a.points)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("a read at H uses only settlements with settledAt < H", () => {
    const base = [settle({ price: 100n, units: 50n, at: T0 }), settle({ price: 120n, units: 50n, at: T0 + 5n })];
    const tape = replayTape(cfg, base);
    const late = ingestSettlement(tape, cfg, settle({ price: 10_000n, units: 10_000n, at: T0 + 9n }));
    expect(forwardCurve(late, cfg, T0 + 9n)).toEqual(forwardCurve(tape, cfg, T0 + 9n));
    expect(forwardCurve(late, cfg, T0 + 10n).points[6]!.price!.down > 120n).toBe(true);
  });

  it("splitting reservations across identities changes nothing", () => {
    fc.assert(
      fc.property(fc.array(settlementArb, { minLength: 1, maxLength: 30 }), fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 30, maxLength: 30 }), (xs, ways) => {
        const whole = tapeOf(xs);
        const split: FcuSettlement[] = [];
        whole.forEach((s, k) => {
          const n = BigInt(Math.min(ways[k]!, Number(s.units)));
          let left = s.units;
          for (let p = 0n; p < n; p++) {
            const u = p === n - 1n ? left : s.units / n;
            left -= u;
            const undelivered = s.outcome === "Served" ? 0n : u;
            split.push({ ...s, reservationId: `${s.reservationId}.${p}`, units: u, undeliveredUnits: undelivered, holders: [{ holder: `id-${k}-${p}`, units: u }] });
          }
        });
        const h = whole.at(-1)!.settledAt + 1n;
        expect(forwardCurve(replayTape(cfg, split), cfg, h)).toEqual(forwardCurve(replayTape(cfg, whole), cfg, h));
        // Splits take no extra storage.
        expect(replayTape(cfg, split).buckets.map((b) => b.entries.length)).toEqual(replayTape(cfg, whole).buckets.map((b) => b.entries.length));
      }),
      { numRuns: RUNS },
    );
  });

  it("the holder breakdown never affects weights", () => {
    const a = settle({ id: "x", price: 100n, units: 30n, holders: [{ holder: "h1", units: 30n }] });
    const b = { ...a, holders: [{ holder: "h1", units: 1n }, { holder: "h2", units: 1n }, { holder: "h3", units: 28n }] };
    const others = [settle({ price: 140n, units: 20n })];
    expect(forwardCurve(replayTape(cfg, [a, ...others]), cfg, T0 + 1n)).toEqual(forwardCurve(replayTape(cfg, [b, ...others]), cfg, T0 + 1n));
  });

  it("slashed (Defaulted) reservations are excluded from the price and reported separately", () => {
    fc.assert(
      fc.property(fc.array(settlementArb, { minLength: 1, maxLength: 40 }), fc.array(settlementArb, { minLength: 1, maxLength: 10 }), (xs, ys) => {
        const served = tapeOf(xs.map((x) => ({ ...x, defaulted: false })));
        const last = served.at(-1)!.settledAt;
        const slashed = ys.map((y, k) => settle({ id: `d${k}`, tenor: y.tenor, price: y.price, units: y.units, at: last, outcome: "Defaulted", undelivered: (y.units + 1n) / 2n }));
        const h = last + 1n;
        const a = forwardCurve(replayTape(cfg, served), cfg, h);
        const b = forwardCurve(replayTape(cfg, [...served, ...slashed]), cfg, h);
        b.points.forEach((p, k) => {
          const q = a.points[k]!;
          expect({ status: p.status, price: p.price, median: p.median, servedUnits: p.servedUnits, sparse: p.sparse }).toEqual({
            status: q.status,
            price: q.price,
            median: q.median,
            servedUnits: q.servedUnits,
            sparse: q.sparse,
          });
          const d = slashed.filter((s) => s.tenorDays === k + 1);
          expect(p.defaultedUnits).toBe(d.reduce((s, x) => s + x.units, 0n));
          expect(p.undeliveredUnits).toBe(d.reduce((s, x) => s + x.undeliveredUnits, 0n));
          if (p.defaultedUnits > 0n) expect(p.defaultRateBps > 0n).toBe(true);
        });
      }),
      { numRuns: RUNS },
    );
  });

  it("empty tape: every tenor has no price, and forwardPrice says NO_FORWARD", () => {
    const curve = forwardCurve(initialTape(cfg), cfg, T0);
    expect(curve.points).toHaveLength(30);
    expect(curve.points.every((p) => p.status === "none" && p.price === null && p.servedUnits === 0n && !p.sparse)).toBe(true);
    expectCode(() => forwardPrice(initialTape(cfg), cfg, T0, 7), "NO_FORWARD");
    expectCode(() => forwardPrice(initialTape(cfg), cfg, T0, 31), "INVALID_QUERY");
  });

  it("sparse buckets are flagged and not used as curve points; gaps between observed tenors interpolate, no extrapolation", () => {
    const tape = replayTape(cfg, [
      settle({ tenor: 2, price: 100n, units: 10n }),
      settle({ tenor: 4, price: 999n, units: 9n }), // sparse: 9 < minBucketUnits
      settle({ tenor: 6, price: 140n, units: 50n }),
    ]);
    const c = forwardCurve(tape, cfg, T0 + 1n);
    const p = (d: number) => c.points[d - 1]!;
    expect(p(1).status).toBe("none");
    expect(p(2)).toMatchObject({ status: "observed", price: { down: 100n, up: 100n } });
    expect(p(3)).toMatchObject({ status: "interpolated", price: { down: 110n, up: 110n } });
    expect(p(4)).toMatchObject({ status: "interpolated", sparse: true, price: { down: 120n, up: 120n }, median: 999n });
    expect(p(6)).toMatchObject({ status: "observed", price: { down: 140n, up: 140n } });
    expect(p(7).status).toBe("none");
    expect(p(30).price).toBeNull();
    expect(forwardPrice(tape, cfg, T0 + 1n, 5).price).toEqual({ down: 130n, up: 130n });
  });

  it("forgets settlements older than the lookback, and reports capacity truncation", () => {
    const short = tapeConfig({ lookbackBlocks: 50n });
    const tape = replayTape(short, [settle({ price: 100n, units: 50n, at: T0 }), settle({ price: 200n, units: 50n, at: T0 + 40n })]);
    expect(forwardCurve(tape, short, T0 + 45n).points[6]!.price).toEqual({ down: 150n, up: 150n });
    expect(forwardCurve(tape, short, T0 + 51n).points[6]!.price).toEqual({ down: 200n, up: 200n });
    const pruned = ingestSettlement(tape, short, settle({ price: 300n, units: 50n, at: T0 + 60n }));
    expect(pruned.buckets[6]!.entries.map((e) => e.price)).toEqual([200n, 300n]);

    const tiny = tapeConfig({ maxPerBucket: 2 });
    const full = replayTape(tiny, [100n, 110n, 120n].map((price, k) => settle({ price, units: 20n, at: T0 + BigInt(k) })));
    const c = forwardCurve(full, tiny, T0 + 10n);
    expect(c.truncated).toBe(true);
    expect(c.points[6]!.servedUnits).toBe(40n);
  });
});

describe("term tape: input validation", () => {
  it("accepts settled reservations only", () => {
    for (const type of ["FcuOffer", "FcuBid", "FcuFormed", "FcuRefunded"] as const) {
      expectCode(() => ingestSettlement(initialTape(cfg), cfg, { type, price: 1n } as TermTapeInput), "NOT_SETTLED");
    }
  });

  it("rejects malformed settlements", () => {
    const t = initialTape(cfg);
    const ok = settle({ price: 100n, units: 10n });
    for (const bad of [
      { tenorDays: 0 },
      { tenorDays: 31 },
      { tenorDays: 1.5 },
      { pricePerUnitHour: 0n },
      { units: 0n },
      { grade: "grade-b" },
      { reservationId: "" },
      { windowStart: ok.formedAt - 1n },
      { settledAt: ok.settledAt - 1n }, // Served before its window ended
      { undeliveredUnits: 1n }, // Served with undelivered units
      { outcome: "Defaulted" as const, undeliveredUnits: 0n },
      { outcome: "Defaulted" as const, undeliveredUnits: 11n },
      { outcome: "Lost" as unknown as "Served" },
      { holders: [{ holder: "a", units: 9n }] },
      { holders: [] },
    ] as Partial<FcuSettlement>[]) {
      expectCode(() => ingestSettlement(t, cfg, { ...ok, ...bad }), "INVALID_SETTLEMENT");
    }
    expectCode(() => ingestSettlement(t, tapeConfig({ minUnits: 11n }), ok), "INVALID_SETTLEMENT");
  });

  it("rejects duplicates and out-of-order settlements", () => {
    const t = replayTape(cfg, [settle({ id: "a", price: 100n, units: 10n, at: T0 + 5n })]);
    expectCode(() => ingestSettlement(t, cfg, settle({ id: "a", price: 100n, units: 10n, at: T0 + 6n })), "DUPLICATE_RESERVATION");
    expectCode(() => ingestSettlement(t, cfg, settle({ price: 100n, units: 10n, at: T0 + 4n })), "HEIGHT_REGRESSION");
    expectCode(() => forwardCurve(t, cfg, T0 + 4n), "HEIGHT_REGRESSION");
  });

  it("with requireFinalized, accepts only settlements in finalized blocks", () => {
    const fin = tapeConfig({ requireFinalized: true });
    const s = settle({ price: 100n, units: 10n, at: T0 });
    expectCode(() => ingestSettlement(initialTape(fin), fin, s), "NOT_FINALIZED");
    const t = ingestSettlement(initialTape(fin), fin, { type: "Finalize", height: T0 });
    expect(ingestSettlement(t, fin, s).seq).toBe(1);
    expectCode(() => ingestSettlement(t, fin, { type: "Finalize", height: T0 - 1n }), "HEIGHT_REGRESSION");
  });

  it("validates the config", () => {
    for (const bad of [{ trimBps: 5_000n }, { trimBps: -1n }, { blocksPerDay: 0n }, { maxPerBucket: 0 }, { grade: "" }, { minUnits: 0n }] as Partial<TermTapeConfig>[]) {
      expectCode(() => initialTape(tapeConfig(bad)), "INVALID_CONFIG");
    }
  });
});
