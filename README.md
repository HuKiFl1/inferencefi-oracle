# inferencefi-oracle

**Independent off-chain reference for Inference Finance (HyperEVM testnet, chain 998; unaudited; TEST mocks only).**
The Inference Finance AMM and its keeper-push `RateOracle` are Solidity contracts on HyperEVM testnet, owned by their
spec author. This library is not those contracts and is not affiliated with them: it is a TypeScript reference
model and test companion that states the expected behavior precisely enough to test a contract against it. FLOP
Network integration happens off-chain via credits, receipts, escrow and channels; FLOP has no EVM, and nothing
here runs on it.

Zero runtime dependencies. Node 20+. All arithmetic is `bigint`, with every rounding direction stated.

## What it gives you

1. **RateOracle policy vectors.** A provider feed quotes each coin per million input and output tokens. The library
   turns quotes into OMER rates (1 OMER = 750,000 input + 250,000 output tokens) and decides accept or reject for
   every keeper push under floor/ceiling bounds, a maximum step, a minimum gap between pushes, and a maximum age
   after which priced actions revert as stale. `npm run vectors` emits deterministic JSON vectors (509 steps over
   four suites), and `foundry/` holds a Foundry template that replays them against a `RateOracle.sol`.
2. **A read-only deviation monitor.** `PriceObserver` folds pool snapshots into a cumulative TWAP and an EMA of the
   pool's marginal prices, measured in OMER-normalized units, so 1.0 means the pool agrees with the keeper rates.
   The monitor reports the deviation, prices a dynamic fee (`base` toward the oracle, `base + slope·deviation` away
   from it, `maxFee` whenever it cannot vouch for the price), and flags windows in which a trader who sees the
   keeper's next push could front-run it.
3. **A reference StablePool** with 2–4 OMER-normalized coins and internal, non-transferable shares, priced off the
   keeper rates. TEST mock coins: `tFLOP`, `tPEARL`, `tONYX`, `tJADE`. The invariant math is derived independently
   from the StableSwap paper (Egorov, 2019); see [SPEC.md](SPEC.md).

A research appendix (`inferencefi-oracle/research`) holds a forward curve from a term tape of settled FLOP Compute
Unit reservations. It is not part of the Inference Finance deliverable.

## Quick start

```bash
npm install
npm run check         # typecheck + all tests (includes the mutation test, about 30 s)
npm run coverage      # coverage of src/ (mutation test excluded)
npm run vectors       # regenerate vectors/rate-oracle.json and vectors/foundry/*.json
cd foundry && forge test   # replay the vectors against the bundled test-only mock oracle
```

`forge test` needs [Foundry](https://book.getfoundry.sh/) and nothing else: the template ships its own minimal
cheatcode interface, so there is no forge-std to install.

## Usage

```ts
import {
  KeeperRateOracle, ReferencePool, PriceObserver, TEST_COINS,
  omerRate, monitorFeeHook, deviationReport, frontRunWindow, WAD,
} from "inferencefi-oracle";

const rates = TEST_COINS.slice(0, 2).map((c) => omerRate(c.quote)); // tFLOP, tPEARL
const oracle = new KeeperRateOracle({
  coins: 2,
  floor: rates.map((r) => r / 2n),
  ceiling: rates.map((r) => r * 2n),
  maxStepBps: 500n, // 5% per push
  minGap: 60n,      // seconds between accepted pushes
  maxAge: 3_600n,   // priced actions revert STALE after this
});
oracle.push({ at: 1_750_000_000n, fromKeeper: true, rates });

const pool = new ReferencePool({ symbols: ["tFLOP", "tPEARL"], A: 200n, baseFee: 4n * 10n ** 14n }, oracle);
const observer = new PriceObserver({
  coins: 2, cardinality: 1_024, emaHalfLife: 120n, emaPriceCap: null, twapWindow: 300n,
  maxStale: 600n, minLiquidity: 0n, maxDeviation: WAD / 100n, quarantine: 900n, requireFinalized: false,
});
observer.attach(pool);
pool.setFeeHook(monitorFeeHook(observer, { base: 4n * 10n ** 14n, slope: WAD / 2n, maxFee: 10n ** 16n }));

const t0 = 1_750_000_000n;
pool.addLiquidity("lp", [10n ** 24n, 10n ** 12n], t0); // 1M tFLOP, 1M tPEARL
for (let t = t0 + 12n; t <= t0 + 600n; t += 12n) pool.swap("trader", 0, 1, 10n ** 21n, t);

const now = t0 + 612n;
const report = deviationReport(observer.state, observer.config, now, 0, 1);
console.log(report.lean, report.deviation); // "below": selling tFLOP pushed its price under the keeper's

// The feed moved: tFLOP inference got 10% cheaper, so its OMER rate rises about 11%.
const feed = [omerRate({ inputPerMTok: 36n * 10n ** 16n, outputPerMTok: 144n * 10n ** 16n }), rates[1]!];
const window = frontRunWindow({ policy: oracle.policy, state: oracle.state, feed, now, fee: () => 4n * 10n ** 14n });
console.log(window.open, window.blockedBy, window.pushesNeeded); // true [ "MAX_STEP" ] 3
```

To test your own `RateOracle.sol`, inherit `foundry/test/RateOracleVectors.sol`, implement its hooks (deploy, push,
priced call, revert data, rate and last-update getters) and call `_replaySuite("feed-2coin")` and the other suites.
`foundry/test/MockRateOracle.t.sol` is a complete example.

## Status and caveats

- **Unaudited reference code for a testnet.** Do not use it to price anything of value.
- **The RateOracle policy is an assumption.** No `RateOracle.sol` was available, so the check order, bound
  inclusivity and revert reasons are this library's reading of the spec. SPEC.md §3 lists every rule, and its open
  questions list the choices that need confirmation. A failing replay step names the rule that differs.
- **TEST mocks only.** `tFLOP`, `tPEARL`, `tONYX` and `tJADE` and their quotes are invented for testing.

## Layout

| Path | What it is |
| --- | --- |
| `src/rate-policy.ts` | OMER rates, push and priced checks, `KeeperRateOracle` |
| `src/vectors.ts`, `scripts/gen-vectors.mjs`, `vectors/` | Deterministic vector suites and their JSON |
| `foundry/` | Replay template, test-only mock oracle, negative controls |
| `src/invariant.ts`, `src/spot.ts`, `src/fixed.ts` | Invariant bracket, marginal price, fixed-point helpers |
| `src/pool.ts` | Reference StablePool |
| `src/observer.ts`, `src/reads.ts`, `src/ledger.ts` | TWAP/EMA observer and guarded reads |
| `src/monitor.ts` | Deviation, dynamic fee, front-running windows |
| `src/research/` | Appendix: FCU term tape forward curve |
| `SPEC.md`, `TEST_PLAN.md` | The specification and how it is tested |

## License

MIT. See [LICENSE](LICENSE).
