import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PriceObserver, applyInput, initialState, isOracleError, peek, replayObserver, type OracleInput } from "../src/index.js";
import { RUNS, T0, WAD, config, expectCode, omerWorth, rig, snap } from "./helpers.js";

const cfg = config({ cardinality: 8, twapWindow: 3n, emaHalfLife: 3n });

const input = fc.oneof(
  { weight: 8, arbitrary: fc.record({ dh: fc.integer({ min: 0, max: 3 }), balances: fc.array(fc.bigInt({ min: 0n, max: 10n ** 24n }), { minLength: 3, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ grow: fc.integer({ min: 1, max: 40 }) }) },
  { weight: 1, arbitrary: fc.record({ fin: fc.integer({ min: -2, max: 4 }) }) },
  { weight: 1, arbitrary: fc.record({ back: fc.integer({ min: 1, max: 3 }) }) },
);

/** Random inputs, some of them invalid (zero balances are valid but unpriced; regressions are invalid). */
function toInputs(xs: readonly object[]): OracleInput[] {
  let h = 100n;
  return xs.map((x): OracleInput => {
    if ("grow" in x) return { type: "Grow", cardinalityNext: x.grow as number };
    if ("fin" in x) return { type: "Finalize", height: h + BigInt(x.fin as number) };
    if ("back" in x) return { type: "Snapshot", snapshot: snap(h - BigInt(x.back as number), [WAD, WAD, WAD]) };
    const s = x as { dh: number; balances: bigint[] };
    h += BigInt(s.dh);
    return { type: "Snapshot", snapshot: snap(h, s.balances) };
  });
}

describe("replay determinism and atomicity", () => {
  it("the observer equals a replay of its accepted inputs; rejected inputs change nothing", () => {
    fc.assert(
      fc.property(fc.array(input, { minLength: 1, maxLength: 50 }), (xs) => {
        const o = new PriceObserver(cfg);
        let shadow = initialState(cfg);
        for (const x of toInputs(xs)) {
          const before = o.state;
          const inputs = o.inputs;
          try {
            o.apply(x);
            shadow = applyInput(shadow, cfg, x);
          } catch (error) {
            expect(isOracleError(error)).toBe(true);
            expect(o.state).toBe(before);
            expect(o.inputs).toEqual(inputs);
            expect(() => applyInput(shadow, cfg, x)).toThrow();
          }
        }
        expect(o.state).toEqual(shadow);
        const again = PriceObserver.fromInputs(cfg, o.inputs);
        expect(again.state).toEqual(o.state);
        expect(replayObserver(cfg, o.inputs)).toEqual(o.state);
        const head = o.state.head;
        if (head !== null) {
          const h = head.height + 5n;
          const read = (s: typeof o) => {
            try {
              return peek(s.state, cfg, h, 0, 1);
            } catch (error) {
              return (error as Error).message;
            }
          };
          expect(read(again)).toEqual(read(o));
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("state is frozen and decoupled from the caller's arrays", () => {
    const o = new PriceObserver(cfg);
    const balances = [WAD, 2n * WAD, WAD];
    o.ingest(snap(10n, balances));
    balances[0] = 999n;
    expect(o.state.head!.balances[0]).toBe(WAD);
    expect(Object.isFrozen(o.state)).toBe(true);
    expect(Object.isFrozen(o.state.head!.balances)).toBe(true);
    const input = o.inputs[0]!;
    expect(input.type === "Snapshot" && input.snapshot.balances[0]).toBe(WAD);
  });

  it("attach: a snapshot the observer rejects never reverts the pool action; the observer faults until rebuilt", () => {
    const { pool } = rig(3);
    const o = new PriceObserver(config({ coins: 2 }));
    o.attach(pool);
    const before = pool.balances;
    pool.swap("t", 0, 1, omerWorth(0, 10n), T0 + 1n);
    expect(pool.balances[0]! > before[0]!).toBe(true);
    expect(o.fault?.code).toBe("INVALID_SNAPSHOT");
    expectCode(() => o.read(T0 + 5n, 0, 1), "FAULTED");
    expectCode(() => o.twap(T0 + 5n, 0, 1), "FAULTED");
    expectCode(() => o.readShare(T0 + 5n, 0), "FAULTED");
  });

  it("attach with requireFinalized finalizes each published height; detaching stops the feed", () => {
    const { pool } = rig(3);
    const o = new PriceObserver(config({ requireFinalized: true }));
    const stop = o.attach(pool);
    pool.swap("t", 0, 1, omerWorth(0, 10n), T0 + 1n);
    pool.swap("t", 1, 2, omerWorth(1, 10n), T0 + 3n);
    expect(o.fault).toBeNull();
    expect(o.state.finalized).toBe(T0 + 3n);
    stop();
    pool.swap("t", 0, 1, omerWorth(0, 10n), T0 + 4n);
    expect(o.state.head!.height).toBe(T0 + 3n);
  });
});
