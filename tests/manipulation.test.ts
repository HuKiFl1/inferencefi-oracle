import { describe, expect, it } from "vitest";
import { BASE_FEE, OBSERVER, spike, sustained, type SpikeResult, type SustainResult } from "./manipulation-cost.js";

const fee = Number(BASE_FEE) / 1e18;
const window = Number(OBSERVER.twapWindow);
const halfLife = Number(OBSERVER.emaHalfLife);

const spikes: SpikeResult[] = [
  spike(100n, 1n),
  spike(100n, 12n),
  spike(500n, 12n),
  spike(500n, 60n),
  spike(1_000n, 60n),
];
const sustain: SustainResult[] = [sustained(200n, 300n, false), sustained(200n, 300n, true)];

describe("manipulation cost on the reference pool (1M OMER per coin, A = 200, 4 bps)", () => {
  it("a spike without arbitrage costs only the round-trip fee, whatever the move or the hold", () => {
    for (const s of spikes) {
      const roundTrip = 2 * fee * s.notionalOmer;
      expect(s.costOmer).toBeGreaterThan(0.9 * roundTrip);
      expect(s.costOmer).toBeLessThan(1.1 * roundTrip);
    }
    // Moving the price 1% takes most of a coin's depth: StableSwap is flat near parity.
    expect(spikes[0]!.notionalOmer).toBeGreaterThan(500_000);
  });

  it("what it buys: TWAP moves by move·hold/window and EMA by move·(1 − 2^(−hold/h))", () => {
    for (const s of spikes) {
      const twap = (s.moveBps * s.holdSeconds) / window;
      const ema = s.moveBps * (1 - 2 ** (-s.holdSeconds / halfLife));
      expect(Math.abs(s.twapShiftBps - twap)).toBeLessThan(0.05 * twap + 0.05);
      expect(Math.abs(s.emaShiftBps - ema)).toBeLessThan(0.05 * ema + 0.05);
    }
  });

  it("the TWAP–EMA breaker trips on a large held spike but not on smaller ones", () => {
    expect(spikes.slice(0, 4).every((s) => s.failed.length === 0)).toBe(true);
    expect(spikes[4]!.failed).toContain("DEVIATION");
  });

  it("the dynamic fee does not raise the cost of a reversed spike: the reversing leg moves toward the oracle", () => {
    const flat = spikes[3]!;
    const dynamic = spike(500n, 60n, true);
    expect(Math.abs(dynamic.costOmer - flat.costOmer)).toBeLessThan(0.02 * flat.costOmer);
    expect(Math.abs(dynamic.twapShiftBps - flat.twapShiftBps)).toBeLessThan(0.5);
  });

  it("holding a dislocation against arbitrage costs far more, and the dynamic fee raises that cost", () => {
    const [flat, dynamic] = sustain as [SustainResult, SustainResult];
    expect(flat.costOmer).toBeGreaterThan(20 * spikes[0]!.costOmer);
    expect(dynamic.costOmer).toBeGreaterThan(1.5 * flat.costOmer);
    expect(dynamic.attackerFeesOmer).toBeGreaterThan(5 * flat.attackerFeesOmer);
    // Same price path, same effect on the oracle: the fee only changes who pays.
    expect(Math.abs(dynamic.twapShiftBps - flat.twapShiftBps)).toBeLessThan(1);
  });

  it("report", () => {
    const f = (x: number, d = 1) => x.toLocaleString("en-US", { maximumFractionDigits: d });
    const lines = [
      "| scenario | notional (OMER) | cost (OMER) | TWAP shift (bps) | EMA shift (bps) | guards |",
      "|---|---:|---:|---:|---:|---|",
      ...spikes.map((s) => `| spike ${s.moveBps / 100}% held ${s.holdSeconds}s | ${f(s.notionalOmer, 0)} | ${f(s.costOmer)} | ${f(s.twapShiftBps, 2)} | ${f(s.emaShiftBps, 2)} | ${s.failed.join(",") || "pass"} |`),
      ...sustain.map((s) => `| hold 2% for ${s.seconds}s vs arbitrage, ${s.dynamic ? "dynamic fee" : "flat fee"} | | ${f(s.costOmer)} (fees ${f(s.attackerFeesOmer)}) | ${f(s.twapShiftBps, 2)} | ${f(s.emaShiftBps, 2)} | ${s.failed.join(",") || "pass"} |`),
    ];
    console.log(lines.join("\n"));
    expect(lines.length).toBe(2 + spikes.length + sustain.length);
  });
});
