import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Each mutant is one small patch to a copy of src. The whole test battery
// (every other test file) runs against the copy and must fail; the unpatched
// copy must pass, which proves the redirect works and the battery is green.

interface Mutant {
  readonly id: string;
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

const MUTANTS: readonly Mutant[] = [
  { id: "step-inclusive-bound", file: "rate-policy.ts", from: "if (diff * BPS > policy.maxStepBps * old)", to: "if (diff * BPS >= policy.maxStepBps * old)" },
  { id: "max-age-inclusive", file: "rate-policy.ts", from: "if (now - state.lastUpdate > policy.maxAge)", to: "if (now - state.lastUpdate >= policy.maxAge)" },
  { id: "min-gap-strict", file: "rate-policy.ts", from: "push.at < state.lastUpdate + policy.minGap", to: "push.at <= state.lastUpdate + policy.minGap" },
  { id: "ceiling-exclusive", file: "rate-policy.ts", from: "r > (policy.ceiling[k] as bigint)", to: "r >= (policy.ceiling[k] as bigint)" },
  { id: "floor-exclusive", file: "rate-policy.ts", from: "r < (policy.floor[k] as bigint)", to: "r <= (policy.floor[k] as bigint)" },
  { id: "omer-weights-swapped", file: "rate-policy.ts", from: "OMER_INPUT_TOKENS * inputPerMTok + OMER_OUTPUT_TOKENS * outputPerMTok", to: "OMER_OUTPUT_TOKENS * inputPerMTok + OMER_INPUT_TOKENS * outputPerMTok" },
  { id: "reachable-ignores-ceiling", file: "rate-policy.ts", from: "return up < ceiling ? up : ceiling;", to: "return up;" },
  { id: "residual-wrong-power", file: "invariant.ts", from: "* nn * p - d ** (n + 1n);", to: "* nn * p - d ** n;" },
  { id: "spot-pair-swapped", file: "spot.ts", from: "return { num: (c * xi + e) * xj, den: (c * xj + e) * xi };", to: "return { num: (c * xj + e) * xi, den: (c * xi + e) * xj };" },
  { id: "fee-direction-inverted", file: "monitor.ts", from: 'if (direction !== "away") return params.base;', to: 'if (direction !== "toward") return params.base;' },
  { id: "lean-flipped", file: "monitor.ts", from: 'if (b.down > WAD) return "above";\n  if (b.up < WAD) return "below";', to: 'if (b.down > WAD) return "below";\n  if (b.up < WAD) return "above";' },
  { id: "front-run-ignores-staleness", file: "monitor.ts", from: "open: priced.ok && jumpBps > roundTripFeeBps", to: "open: jumpBps > roundTripFeeBps" },
  { id: "swap-fee-rounds-down", file: "pool.ts", from: "const fee = divUp(gross * feeRate, WAD);", to: "const fee = (gross * feeRate) / WAD;" },
  { id: "same-height-read", file: "reads.ts", from: "head.height < h ? head : state.prevClose", to: "head.height <= h ? head : state.prevClose" },
  { id: "ema-decay-off-by-one", file: "fixed.ts", from: "const q = delta / halfLife;", to: "const q = (delta + 1n) / halfLife;" },
];

const root = path.resolve(".");
const runDir = path.join(root, ".mutants", `run-${process.pid}`);
const vitestBin = path.join(root, "node_modules", "vitest", "vitest.mjs");

function prepare(id: string, mutant: Mutant | null): string {
  const dir = path.join(runDir, id, "src");
  cpSync(path.join(root, "src"), dir, { recursive: true });
  if (mutant !== null) {
    const file = path.join(dir, mutant.file);
    const text = readFileSync(file, "utf8");
    const hits = text.split(mutant.from).length - 1;
    if (hits !== 1) throw new Error(`mutant ${mutant.id}: expected one match in ${mutant.file}, found ${hits}`);
    writeFileSync(file, text.replace(mutant.from, mutant.to));
  }
  return dir;
}

function battery(srcDir: string): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitestBin, "run", "--reporter=dot"], {
      cwd: root,
      env: { ...process.env, ORACLE_SRC: srcDir, PROPERTY_RUNS: "60", VITEST: undefined, VITEST_WORKER_ID: undefined, VITEST_POOL_ID: undefined },
      stdio: "ignore",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, timedOut: signal === "SIGKILL" });
    });
  });
}

async function pool<T, R>(items: readonly T[], width: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const k = next++;
        out[k] = await f(items[k]!);
      }
    }),
  );
  return out;
}

afterAll(() => rmSync(runDir, { recursive: true, force: true }));

describe("mutation testing: the battery catches every planted bug", () => {
  it("unpatched copy passes the battery", async () => {
    mkdirSync(runDir, { recursive: true });
    expect(await battery(prepare("control", null))).toEqual({ code: 0, timedOut: false });
  }, 120_000);

  it(`all ${MUTANTS.length} mutants are killed`, async () => {
    const results = await pool(MUTANTS, 4, async (m) => ({ id: m.id, ...(await battery(prepare(m.id, m))) }));
    const survivors = results.filter((r) => r.code === 0).map((r) => r.id);
    expect(survivors).toEqual([]);
    // Killed by a failing assertion, not by hanging until the watchdog fires.
    expect(results.filter((r) => r.timedOut).map((r) => r.id)).toEqual([]);
  }, 600_000);
});
