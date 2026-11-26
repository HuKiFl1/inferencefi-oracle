# Test plan

Run everything with `npm run check` (typecheck plus all TypeScript tests) and `cd foundry && forge test`.
`npm run coverage` reports coverage of `src/` without the mutation test. Property tests use fast-check with
`PROPERTY_RUNS` runs per property (default 200).

## TypeScript (vitest)

| File | Tests | What it establishes |
| --- | ---: | --- |
| `math.property.test.ts` | 15 | `dBounds` brackets the real root by the sign of the exact residual, within one unit and at most Σx, including 1 : 1e24 imbalance and A = 1; D is exact for balanced pools and increasing in every balance; `solveY` returns the smallest `y ≥ 1` keeping `G ≥ 0`; `p_ij` is bracketed at both integer neighbours of D*, `p_ij·p_ji = 1`, the larger balance is the cheaper coin, selling lowers its price, and the price tends to constant-sum as A grows; `isqrt`, the ln 2, exp and decay brackets, one EMA step, share-price rounding |
| `derivative.test.ts` | 3 | The paper-derived marginal price agrees with the pool's actual swaps: the average rate of a swap lies between the marginal prices at its ends, the finite-difference error shrinks with the swap, and a fee-free tiny native swap pays `p·rate_i/rate_j` |
| `rate-policy.test.ts` | 12 | OMER rate equals `4e36/(3·in + out)`, normalizes one OMER to 1e18 less rounding, and falls as prices rise; pushes are accepted exactly when no rule breaks, with the first broken rule reported in order; one wei past the reachable range is rejected; first-push exemptions; `NO_RATE`, fresh through exactly `maxAge`, `STALE` one second later; rejected pushes do not refresh freshness; time regression throws; listeners; policy validation |
| `vectors.test.ts` | 4 | Committed JSON (pretty and compact) equals regeneration; an independent reading of the policy, written against the JSON alone, reproduces every step of every suite; every rejection reason, 2, 3 and 4 coins, staleness and recovery are covered; raw-feed pushes carry the quotes they came from |
| `pool.test.ts` | 9 | Config validation and unpriced actions; shares move only by add and remove; first deposit mints `⌊D⌋` and balanced deposits mint in proportion; priced actions revert on stale rates while proportional exits never do; a small swap at parity pays the input's OMER value less the fee, rounded against the trader; under random operations `⌊D⌋` per share never falls and no round trip is free; snapshots after every action and accepted push; an attached observer sees honest activity without incidents; fee hook validation |
| `accumulator.test.ts` | 9 | TWAP over any window equals the time-weighted mean of closing prices and is additive over sub-windows; constant pools give TWAP = spot; window validation; unpriced blocks make exactly the covering windows `UNPRICEABLE`; ring-buffer wrap-around, one observation per block, growth, and independence from cardinality |
| `ema.test.ts` | 5 | The EMA equals a reference fold with one update per completed block; it tracks the floating-point `2^(−Δ/h)` EMA to 1e-12; a step held one half-life lands halfway; price caps; it needs a completed block |
| `guards.test.ts` | 18 | `STALE` at exactly `maxStale` and one unit later, not refreshed by the current block; `LOW_LIQUIDITY` over the guard window; `DEVIATION` at and past the bound; rate-change, A-change and write-off flags; unexplained decreases quarantine share reads while write-offs, rate changes and A changes explain theirs; finalization; config and snapshot validation; reported D checked against the invariant (tampered snapshots); guard windows below the ring |
| `replay.property.test.ts` | 4 | The observer equals a replay of its accepted inputs and rejected inputs change nothing; state is frozen and decoupled from callers; a snapshot the observer rejects never reverts the pool action, and the observer faults until rebuilt; finalization and detaching when attached |
| `monitor.test.ts` | 13 | Deviation and lean; direction for each side of each pair; the dynamic fee is `base` toward or flat and `base + ⌈slope·dev⌉` capped away, and continuous in the deviation; `maxFee` fallbacks for every observer failure; front-running windows open exactly when `jumpBps > roundTripFeeBps` and priced, with blockers, pushes needed, close time and `stalesAt` |
| `manipulation.test.ts` | 6 | SPEC §7: a spike costs the round-trip fee; TWAP and EMA shifts match `move·hold/window` and `move·(1 − 2^(−hold/h))`; the breaker trips on a large held spike; the dynamic fee leaves a reversed spike's cost unchanged but doubles the cost of holding a dislocation against arbitrage. Prints the table in SPEC §7 |
| `e2e.test.ts` | 6 | Feed → keeper → RateOracle → pool ← observer → dynamic fee over two simulated hours: guarded reads pass, fees fail closed only during warm-up; a same-timestamp sandwich is invisible at that timestamp; a feed shock opens a front-running window that closes after three stepped pushes; a keeper outage blocks priced actions but not exits and recovers; a write-off is flagged without quarantine; replay determinism |
| `research/term-tape.test.ts` | 16 | Appendix A: unit-weighted trimmed mean and its outlier bound, determinism, reads use only earlier settlements, identity splitting and holders never change weights, defaulted reservations excluded, sparse buckets and interpolation, lookback, finality and validation |
| `mutation.test.ts` | 2 | See below |

### Mutation testing

`mutation.test.ts` copies `src/` to `.mutants/run-<pid>/<id>/src`, applies one patch (which must match exactly
once), and runs every other test file against the copy through an import redirect in `vitest.config.ts`
(`ORACLE_SRC`). The unpatched control must pass. Each of the 15 mutants must fail by assertion, not by timeout:

| Mutant | Rule it breaks |
| --- | --- |
| `step-inclusive-bound` | step limit `>` → `>=` |
| `max-age-inclusive` | stale check `>` → `>=` |
| `min-gap-strict` | `TOO_SOON` `<` → `<=` |
| `ceiling-exclusive`, `floor-exclusive` | bound inclusivity |
| `omer-weights-swapped` | 750k/250k weights exchanged |
| `reachable-ignores-ceiling` | reachable range ignores the ceiling |
| `residual-wrong-power` | `D^(n+1)` → `Dⁿ` in the invariant |
| `spot-pair-swapped` | `x_i` and `x_j` exchanged in the marginal price |
| `fee-direction-inverted` | dynamic fee charged toward instead of away |
| `lean-flipped` | above and below exchanged |
| `front-run-ignores-staleness` | windows reported open while priced actions revert |
| `swap-fee-rounds-down` | swap fee rounds in the trader's favor |
| `same-height-read` | reads include the interval still in progress |
| `ema-decay-off-by-one` | decay exponent off by one interval |

The residual mutant first exposed unbounded unit-step loops in `solveY`. They are now a gallop-and-bisect search,
so a wrong residual fails quickly instead of hanging.

## Foundry

`cd foundry && forge test` (8 tests, no external libraries):

| Test | What it establishes |
| --- | --- |
| `MockRateOracleVectorsTest` × 4 | The test-only `MockRateOracle.sol` replays all four suites: every push and priced action succeeds or reverts with the expected custom error, and the rates and `lastUpdate` match after every step |
| `NegativeControls` × 4 | The replay fails against an oracle whose stale check is inclusive, whose step limit is looser, or that has no minimum gap; the unmutated control passes |

Gas per suite replay: boundaries 5.1M, feed-2coin 110M, feed-3coin 131M, feed-4coin 150M (cheatcode JSON parsing
dominates).

## Coverage

`npm run coverage` (v8, `src/` only): 93.6% statements, 90.8% branches, 97.3% functions, 97.1% lines. The largest
uncovered block is the bisection fallback in `dBounds`, which Newton's method makes unreachable in practice
(SPEC §2.2).

## Not covered

- No real `RateOracle.sol` or StablePool contract was available. The vectors encode an assumed policy (SPEC §3,
  §8), and the Foundry template has been exercised only against the bundled mock and its mutants.
- Nothing runs against HyperEVM testnet; there are no RPC calls and no deployed addresses.
- The manipulation scenarios model one attacker, one arbitrageur and fixed block spacing; they do not model
  sequencer or validator ordering on HyperEVM.
