import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRICED_REJECTIONS, PUSH_REJECTIONS, VECTOR_SCHEMA, generateVectors, omerRate, suiteJsonCompact, vectorsJson } from "../src/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

interface JsonStep {
  kind: "push" | "priced";
  at: string;
  keeper: boolean;
  rates: string[];
  quotes?: { inputPerMTok: string; outputPerMTok: string }[];
  ok: boolean;
  reason: string;
  coin: number;
  stateRates: string[];
  lastUpdate: string;
  note?: string;
}

interface JsonSuite {
  name: string;
  coins: number;
  symbols?: string[];
  policy: { floor: string[]; ceiling: string[]; maxStepBps: string; minGap: string; maxAge: string };
  stepCount: number;
  steps: JsonStep[];
}

/**
 * A second, deliberately plain reading of the policy that works on the JSON
 * strings directly, written without the library: if the library and this
 * disagree, the vectors are wrong.
 */
function replay(s: JsonSuite): void {
  const B = BigInt;
  const floor = s.policy.floor.map(B);
  const ceiling = s.policy.ceiling.map(B);
  const step = B(s.policy.maxStepBps);
  const gap = B(s.policy.minGap);
  const age = B(s.policy.maxAge);
  let rates: bigint[] | null = null;
  let last = 0n;
  let prevAt = 0n;
  for (const [idx, x] of s.steps.entries()) {
    const at = B(x.at);
    const where = `${s.name}[${idx}] ${x.note ?? ""}`;
    expect(at >= prevAt, where).toBe(true);
    prevAt = at;
    let reason = "";
    let coin = -1;
    if (x.kind === "priced") {
      if (rates === null) reason = "NO_RATE";
      else if (at - last > age) reason = "STALE";
    } else {
      const next = x.rates.map(B);
      const perCoin = (bad: (r: bigint, k: number) => boolean, why: string) => {
        if (reason !== "") return;
        const k = next.findIndex(bad);
        if (k >= 0) {
          reason = why;
          coin = k;
        }
      };
      if (!x.keeper) reason = "NOT_KEEPER";
      else if (next.length !== s.coins) reason = "BAD_LENGTH";
      else if (rates !== null && at < last + gap) reason = "TOO_SOON";
      perCoin((r) => r === 0n, "ZERO_RATE");
      perCoin((r, k) => r < floor[k]! || r > ceiling[k]!, "OUT_OF_BOUNDS");
      const old = rates;
      if (old !== null) perCoin((r, k) => (r > old[k]! ? r - old[k]! : old[k]! - r) * 10_000n > step * old[k]!, "STEP_TOO_LARGE");
      if (reason === "") {
        rates = next;
        last = at;
      }
    }
    expect({ ok: x.ok, reason: x.reason, coin: x.coin }, where).toEqual({ ok: reason === "", reason, coin });
    expect(B(x.lastUpdate), where).toBe(last);
    expect(x.stateRates.map(B), where).toEqual(rates ?? new Array<bigint>(s.coins).fill(0n));
  }
}

describe("RateOracle reference vectors", () => {
  const file = JSON.parse(read("vectors/rate-oracle.json")) as { schema: string; suiteCount: number; reasons: { push: string[]; priced: string[] }; suites: JsonSuite[] };

  it("the committed files are exactly what the generator produces (run `npm run vectors` after a policy change)", () => {
    const gen = generateVectors();
    expect(read("vectors/rate-oracle.json")).toBe(vectorsJson(gen));
    for (const s of gen.suites) expect(read(`vectors/foundry/${s.name}.json`)).toBe(suiteJsonCompact(s));
    expect(vectorsJson()).toBe(vectorsJson(generateVectors()));
  });

  it("an independent reading of the policy reproduces every step of every suite", () => {
    expect(file.schema).toBe(VECTOR_SCHEMA);
    expect(file.suiteCount).toBe(file.suites.length);
    for (const s of file.suites) {
      expect(s.stepCount).toBe(s.steps.length);
      replay(s);
      const compact = JSON.parse(read(`vectors/foundry/${s.name}.json`)) as JsonSuite;
      replay(compact);
    }
  });

  it("covers every rejection reason, 2, 3 and 4 coins, staleness and recovery", () => {
    expect(file.reasons).toEqual({ push: [...PUSH_REJECTIONS], priced: [...PRICED_REJECTIONS] });
    const reasons = new Set(file.suites.flatMap((s) => s.steps.map((x) => x.reason)));
    for (const r of [...PUSH_REJECTIONS, ...PRICED_REJECTIONS, ""]) expect(reasons.has(r), r).toBe(true);
    expect(new Set(file.suites.map((s) => s.coins))).toEqual(new Set([2, 3, 4]));
    for (const s of file.suites) {
      expect(s.symbols?.every((sym) => sym.startsWith("t"))).toBe(true);
      const accepted = s.steps.filter((x) => x.kind === "push" && x.ok).length;
      expect(accepted > 0).toBe(true);
      // Some priced action passes after a STALE one: the oracle recovered.
      const staleAt = s.steps.findIndex((x) => x.reason === "STALE");
      if (staleAt >= 0) expect(s.steps.slice(staleAt).some((x) => x.kind === "priced" && x.ok) || s.steps.slice(staleAt).some((x) => x.kind === "push" && x.ok)).toBe(true);
    }
  });

  it("raw-feed pushes carry the quotes they were derived from", () => {
    let checked = 0;
    for (const s of file.suites) {
      for (const x of s.steps) {
        if (x.note !== "keeper pushes the raw feed" && x.note !== "initial push from the feed") continue;
        const derived = x.quotes!.map((q) => omerRate({ inputPerMTok: BigInt(q.inputPerMTok), outputPerMTok: BigInt(q.outputPerMTok) }).toString());
        expect(derived).toEqual(x.rates);
        checked++;
      }
    }
    expect(checked > 50).toBe(true);
  });
});
