# inferencefi-oracle specification

Independent off-chain reference for Inference Finance (HyperEVM testnet, chain 998; unaudited; TEST mocks only).
The AMM and its keeper-push RateOracle are Solidity contracts owned by their spec author; this document specifies
the reference model this library implements and the vectors it emits. FLOP Network integration happens off-chain
via credits, receipts, escrow and channels. FLOP has no EVM and nothing here runs on it.

Section 3 (the RateOracle policy) is an **assumption**: no `RateOracle.sol` was available. Every choice that
needs confirmation is listed in §8.

## 1. Units and conventions

| Quantity | Unit |
| --- | --- |
| Rates, prices, fees, deviations | 1e18 fixed point (`WAD`), 1e18 = 1.0 = 100% |
| Basis points | 1e4 = 100% |
| Balances | Native base units of each coin (its own decimals) |
| Normalized balances `x_k` | OMER-wei: `x_k = ⌊balance_k · rate_k / 1e18⌋` |
| Time | Block timestamp in seconds (`Height` in the API) |

**OMER.** 1 OMER is 750,000 input tokens plus 250,000 output tokens of inference. A provider quote gives a coin's
price per million input tokens (`in`) and per million output tokens (`out`), in that coin's base units. One OMER
costs `c = (750,000·in + 250,000·out) / 1,000,000` base units, so the coin's OMER rate is

```
rate = ⌊1e18 · 1e18 / c⌋ = ⌊1e36 · 1,000,000 / (750,000·in + 250,000·out)⌋ = ⌊4e36 / (3·in + out)⌋
```

rounded down, so a coin is never credited with more OMER than it buys. With the TEST coins, tFLOP (18 decimals,
in 0.4, out 1.6) has rate ≈ 1.43e18, and tPEARL (6 decimals, in 3, out 15) has rate ≈ 1.67e29.

All arithmetic is exact integer arithmetic. Where an exact real value is needed (the invariant, a marginal price,
a decay factor), the library computes an integer **bracket** `down ≤ value ≤ up` and states which end each
consumer uses.

## 2. Invariant mathematics

Derived from the StableSwap paper (Egorov, 2019). Notation: `n` coins (2 ≤ n ≤ 4), normalized balances `x_k > 0`,
`S = Σx`, `P = Πx`, amplification `A` (an integer ≥ 1), invariant `D`.

### 2.1 Invariant

The paper's invariant, written as a polynomial with integer coefficients (multiply through by `nⁿ·P`):

```
G(D) = (A·nⁿ·S + D − A·nⁿ·D) · nⁿ·P − D^(n+1) = 0
```

`G(0) = A·nⁿ·S·nⁿ·P > 0`. `G(S) ≤ 0` because `nⁿ·P ≤ Sⁿ` (AM–GM). `G'(D) = (1 − A·nⁿ)·nⁿ·P − (n+1)·Dⁿ < 0`
and `G'' < 0`, so the real root `D*` is unique, lies in `(0, S]`, and `G` is decreasing and concave there.

### 2.2 Exact bracket of D*

`dBounds` returns `⌊D*⌋` and `⌈D*⌉`, equal exactly when `D*` is an integer. Newton's method starts at `D = S`.
Because `G` is decreasing and concave, each tangent meets zero at or beyond the root, and rounding the step so the
iterate stays ≥ `D*` keeps every iterate on the right of the root. The iteration stops when a step would be below
one unit; then `G(D) < 0 ≤ G(D − 1)` brackets the root. If Newton has not finished in 256 steps, bisection on the
sign of `G` over `[0, S]` takes over. In practice Newton finishes in a handful of steps, and the fallback is never
reached by the test suite (see TEST_PLAN.md, coverage).

### 2.3 Marginal price

The price of coin `i` in coin `j` is the rate of exchange for an infinitesimal trade along the level set
`F(x, D) = 0`, where `F(x, D) = A·nⁿ·Σx + D − A·D·nⁿ − D^(n+1)/(nⁿ·Πx)` is the paper's invariant. Implicit
differentiation at fixed `D`:

```
∂F/∂x_k = A·nⁿ + D^(n+1) / (nⁿ·Πx·x_k)
p_ij    = −dx_j/dx_i = (∂F/∂x_i) / (∂F/∂x_j)
```

Multiplying the numerator and denominator by `nⁿ·Πx·x_i·x_j` keeps the expression in integers:

```
c    = A·n^(2n)·Πx,   e = D^(n+1)
p_ij = (c·x_i + e)·x_j / ((c·x_j + e)·x_i)
```

`p_ij = 1` for a balanced pool and falls as `x_i` grows (selling `i` into the pool makes `i` cheaper). As a
function of `e`, `p_ij` is a ratio of two linear functions and therefore monotone in `D`, so `p_ij(D*)` lies
between its values at `⌊D*⌋` and `⌈D*⌉`. The bracket takes the floor of the smaller and the ceiling of the larger.

Prices are in normalized units: 1e18 means the pool prices the two coins exactly at the keeper's rates. The native
price of one base unit of `i` in base units of `j` is `p_ij · rate_i / rate_j` (`toNativePrice`, rounded outward).

The tests check this formula against the pool's own swap output: for a trade `dx`, the output `dy` must satisfy
the mean-value bounds `dy·1e18 ≤ p_before.up·dx` and `(dy + 8)·1e18 ≥ p_after.down·dx`, and tiny native swaps
must converge to `p · rate_i / rate_j`.

### 2.4 Solving for one balance

A swap holds `D` fixed and solves for the new balance `y` of coin `j`. With `S'` and `P'` the sum and product of
the other coins, `G` is a quadratic in `y`:

```
α·y² + β·y − D^(n+1) = 0,   α = A·nⁿ·nⁿ·P',   β = (A·nⁿ·S' + D − A·nⁿ·D)·nⁿ·P'
```

The positive root is estimated with an integer square root. Then a gallop from the estimate, followed by bisection,
finds the smallest integer `y ≥ 1` with `G(y) ≥ 0`. This is valid because `G(0) = −D^(n+1) < 0` and `G` is an
upward quadratic in `y`, so its sign on `y ≥ 0` changes exactly once. The search costs two or three evaluations
normally and is logarithmic in the worst case.

### 2.5 Rounding

Every step rounds against the trader or depositor and in favor of the pool.

| Step | Direction |
| --- | --- |
| OMER rate | down |
| Normalized balance `x_k` | down |
| Invariant a swap must preserve | `⌈D*⌉` |
| Output reserve `y` | smallest integer that keeps `G ≥ 0` (up) |
| Output converted back to native units | down |
| Swap fee | up (`⌈gross·fee/1e18⌉`) |
| Deposit: old invariant / new invariant | `⌈D⌉` / `⌊D⌋`; minted shares down |
| Imbalance fee on deposits | up |
| Proportional withdrawal | down |
| Share price | `⌊D⌋·1e18/supply` down, `⌈D⌉·1e18/supply` up |
| Marginal price bracket | down / up (outward) |
| TWAP | down / up (outward) |
| EMA step | down / up, worse end of the decay bracket |
| Deviation, jump in bps | up |
| Round-trip fee in bps | down |
| Dynamic-fee slope term | up |

## 3. RateOracle policy (assumption)

A keeper pushes a vector of `n` OMER rates. The oracle holds `rates` (none before the first push) and `lastUpdate`.
The policy is `{coins, floor[n], ceiling[n], maxStepBps, minGap, maxAge}`.

### 3.1 Push checks, in order

A push is rejected with the first failing check. A rejected push reverts and leaves the state unchanged. Per-coin
checks report the lowest failing coin.

| # | Reason | Rejects when |
| --- | --- | --- |
| 1 | `NOT_KEEPER` | the sender is not the keeper |
| 2 | `BAD_LENGTH` | the vector does not have `n` entries |
| 3 | `TOO_SOON` | there is a previous push and `at < lastUpdate + minGap` |
| 4 | `ZERO_RATE` (coin) | some `rate_k = 0` |
| 5 | `OUT_OF_BOUNDS` (coin) | `rate_k < floor_k` or `rate_k > ceiling_k` (both bounds inclusive) |
| 6 | `STEP_TOO_LARGE` (coin) | there is a previous push and `|rate_k − old_k|·10,000 > maxStepBps·old_k` |

The first accepted push is exempt from the gap and step rules. A step exactly at `maxStepBps` is accepted, and a
push exactly `minGap` after the last one is accepted. The step rule applies unchanged after the rates have gone
stale (§8). A push timestamped before `lastUpdate` is impossible on chain and throws `HEIGHT_REGRESSION`; it is not
a vector outcome.

### 3.2 Priced actions

Swaps and deposits are priced: they read the rates. A priced action at `now` reverts with:

| Reason | When |
| --- | --- |
| `NO_RATE` | no push has been accepted yet |
| `STALE` | `now − lastUpdate > maxAge`; exactly `maxAge` after the last update is still fresh |

Proportional withdrawal is not priced and never reverts on stale rates, so liquidity providers can always exit.
`staleAt = lastUpdate + maxAge + 1` is the first second at which priced actions revert.

The reachable range from a rate `c` in one push is `[max(floor, c − ⌊c·maxStepBps/1e4⌋), min(ceiling, c + ⌊c·maxStepBps/1e4⌋)]`
(`minReachable` and `maxReachable`).

### 3.3 Vectors

`vectors/rate-oracle.json` (schema `VECTOR_SCHEMA`) contains four suites, 509 steps in all:

| Suite | Coins | Steps | Policy |
| --- | --- | --- | --- |
| `boundaries-2coin` | tFLOP, tPEARL | 26 | ±20% bounds, step 500 bps, gap 60 s, age 3600 s; every rule at, just inside and just outside its boundary |
| `feed-2coin` | tFLOP, tPEARL | 161 | width 3000 bps, step 500, gap 60, age 3600 |
| `feed-3coin` | + tONYX | 161 | width 1200, step 200, gap 0, age 900 |
| `feed-4coin` | + tJADE | 161 | width 5000, step 1000, gap 300, age 86400 |

Feed suites replay a seeded random walk of provider quotes with occasional shocks (`quotes` per step, with the
rates derived from them). On each tick the clock advances, sometimes past `maxAge`, and one of four things happens:
the keeper pushes the raw feed, the keeper pushes the feed clamped to the reachable range, a stranger pushes, or a
priced action probes freshness. Every step records `kind`
(`push` or `priced`), `at`, `keeper`, `rates`, the expected `ok`, `reason` and `coin` (−1 when not per-coin), and the
oracle's `stateRates` and `lastUpdate` after the step (zeros before the first push). All integers are decimal
strings. The generator is deterministic: `npm run vectors` reproduces the files exactly, and a test fails if
the committed files drift from the source.

`vectors/foundry/<suite>.json` carries the same steps in a compact layout for Foundry. Foundry's JSON cheatcodes
re-parse the whole document on every call, so small per-suite files keep the replay within gas and memory limits.

### 3.4 Foundry replay template

`foundry/test/RateOracleVectors.sol` is an abstract contract. Implement its hooks for your contract:

| Hook | Purpose |
| --- | --- |
| `_deploy(policy, keeper)` | deploy an oracle enforcing `policy` with `keeper` allowlisted |
| `_push(oracle, rates)` | one external call that pushes rates |
| `_pricedCall(oracle)` | one external call that performs a priced action (or its freshness check) |
| `_revertData(reason, coin)` | expected revert data for a reason; empty bytes accept any revert |
| `_rate(oracle, k)`, `_lastUpdate(oracle)` | state getters |

`_replaySuite(name)` deploys a fresh oracle per suite, warps to each step's timestamp, pranks the keeper or a
stranger, expects success or the mapped revert, and then checks every rate and `lastUpdate` against the vector.
`foundry/src/MockRateOracle.sol` is a test-only oracle that implements §3, and `MockRateOracle.t.sol` binds it.
`NegativeControls.t.sol` replays against three mutated oracles (stale check inclusive, looser step, no minimum gap)
and requires each replay to fail, which proves the template detects a divergent contract.

## 4. Reference StablePool

`ReferencePool` models the product's pool closely enough to drive the observer and the monitor. It is not the
product's contract.

- 2–4 coins with symbols and the A parameter, priced in normalized units at the keeper's current rates. Every
  priced action first runs the §3.2 check (`NO_RATE`, `STALE_RATE`).
- Shares are internal balances per account and cannot be transferred.
- `addLiquidity`: the first deposit mints `⌊D⌋` shares. Later deposits pay an imbalance fee (the base fee times
  each coin's deviation from a proportional deposit) and mint `supply·(D_new.down − D_old.up)/D_old.up`, rounded down.
- `removeLiquidity`: proportional and rounded down. It is not priced, so it works with stale rates.
- `swap(i, j, dx)`: holds `⌈D⌉`, solves for `y_j`, converts the output to native units rounding down, and
  charges `fee = ⌈gross·feeRate/1e18⌉`. The fee rate comes from a hook: a flat base fee by default, or
  `monitorFeeHook` (§6).
- `writeOff(k, amount)`: removes balance with no shares burned, modeling an impaired credit. It lowers the share
  price and is recorded so the observer can explain the drop.
- Actions with a timestamp before the pool's last action throw `TIME_REGRESSION` before any other validation.
- `subscribe` emits `AddLiquidity`, `RemoveLiquidity`, `Swap`, `WriteOff` and `RateSync` (on every accepted push)
  together with a snapshot of balances, rates, supply, A and D.

## 5. Observer

`PriceObserver` is read-only. It folds pool snapshots into a state from which guarded reads are computed. The
transition is pure (`ingest`), so the state can be rebuilt from its recorded inputs (`fromInputs`).

### 5.1 Intervals and same-timestamp resistance

Time is cut into intervals between consecutive snapshot timestamps. Only the **last** snapshot at a timestamp
counts: when the first snapshot of a later timestamp arrives, the closing state of the previous one is written
into the history for the interval `[previous, current)`. A read at `H` uses only intervals that ended at or before
`H`. So a sandwich that moves the price and restores it within one timestamp changes nothing a read at that
timestamp sees, and later reads see only its net effect.

### 5.2 Accumulator and TWAP

A ring buffer of observations stores, at each interval boundary, running totals of `price × seconds` for the down
and up ends of every pair's price bracket, and the number of seconds in which the pool had no price. The TWAP over
`[a, b)` is the difference of the totals at `b` and `a` divided by `b − a`, with the down end rounded down and the
up end rounded up. Points inside an interval are interpolated with that interval's closing price. A window that
contains unpriced seconds throws `UNPRICEABLE`, and one that starts before the oldest observation throws
`OBSERVATION_TOO_OLD`.

### 5.3 EMA

Each completed interval's closing price `s` (optionally capped by `emaPriceCap`) is blended once:
`ema' = ema·α + s·(1 − α)` with `α = 2^(−Δ/halfLife)` and `Δ` the interval length. `α` is computed as an integer
bracket (`decayBracket`): `2^(−q)` exactly for whole half-lives, and a bracketed series for `e^(−r·ln2/h)`. The EMA
is seeded with the first closing price.

### 5.4 Guards

| Guard | Fails when |
| --- | --- |
| `STALE` | the last completed interval started more than `maxStale` before `H` |
| `LOW_LIQUIDITY` | some interval in the window had `⌊D⌋ < minLiquidity` |
| `DEVIATION` | the upper bound of `|TWAP − EMA| / min(TWAP, EMA)` exceeds `maxDeviation` |
| `SHARE_PRICE_DECREASE` | (share reads only) within `quarantine` seconds of an unexplained share-price decrease |

`read` throws on the first failed guard; `peek` lists the failures instead and is meant for monitoring, never for
pricing. Every read also reports flags: `rateChanged`, `aChanged`, `writeOff` and `sharePriceIncident` mark the
window as containing a keeper rate change, an A change, a recorded write-off, or an incident.

An **unexplained decrease** is a provable drop in `D` per share between two snapshots that a recorded write-off,
a keeper rate change or an A change does not account for. The test is to start from the previous balances minus
the write-off, at the new rates and A, and compare against the new share price. Swaps with fees, deposits and
proportional withdrawals never lower `D` per share, so a decrease they cannot explain indicates a tampered or
inconsistent snapshot.

## 6. Deviation monitor

### 6.1 Deviation and lean

For a pair `(i, j)` at `H`, `deviationReport` reads the TWAP and the EMA (normalized, so each interval is measured
against the rates in effect during it, which makes 1e18 parity) and reports:

- `deviation`: the upper bound of `|p − 1|` over both brackets.
- `lean`: `above` when the EMA bracket lies entirely above parity, `below` when entirely below, otherwise the same
  test on the TWAP, otherwise `parity`.
- The keeper price `rate_i/rate_j` and the implied native TWAP and EMA prices.
- Failed guards, as `peek` reports them.

### 6.2 Dynamic fee

Selling `i` lowers the price of `i` in `j`. It moves the pool **toward** the keeper rates when the lean is `above`
and **away** when it is `below`; with lean `parity` the direction is `flat`.

```
fee = base                                          toward or flat
fee = min(maxFee, base + ⌈slope·deviation/1e18⌉)     away
```

The fee is continuous in the deviation, so no dead band is needed. `feeQuote` charges `maxFee` whenever the
observer cannot vouch for the price: no data, an unpriceable window, an observation too old, or any failed guard.
This includes the warm-up before the observer holds one full TWAP window. `monitorFeeHook` plugs `feeQuote` into
`ReferencePool.setFeeHook`.

### 6.3 Front-running windows

A trader who sees the keeper's next push (the feed rates) before it lands can buy the coin about to be re-rated up
and sell it afterwards. For each pair, with on-chain rates `r` and feed rates `f`, let `a = f_i·r_j` and
`b = r_i·f_j`:

```
jumpBps         = ⌈|a − b|·10,000 / min(a, b)⌉       relative move in the price of i in j
roundTripFeeBps = ⌊(fee(i, j) + fee(j, i))·10,000 / 1e18⌋
open            = pricedNow ∧ jumpBps > roundTripFeeBps
```

Price impact is ignored, so this over-reports: an open window is necessary for profit but not sufficient.
`frontRunWindow` also reports what keeps the keeper from closing the gap with one push now (`MIN_GAP`, `MAX_STEP`,
`OUT_OF_BOUNDS`, `STALE`), the number of accepted pushes needed to reach the feed (stepping by the reachable range
of §3.2), the earliest time the on-chain rates can equal the feed, and `stalesAt`.

## 7. Manipulation economics

Measured on the reference pool with 3 coins, 1M OMER per coin, A = 200, a 4 bp fee, TWAP window 300 s, EMA half-life
120 s and `maxDeviation` 0.5% (`tests/manipulation.test.ts`, which asserts every relationship below):

| Scenario | Notional (OMER) | Cost (OMER) | TWAP shift (bps) | EMA shift (bps) | Guards |
| --- | ---: | ---: | ---: | ---: | --- |
| spike 1% held 1 s | 836,914 | 671.9 | 0.33 | 0.58 | pass |
| spike 1% held 12 s | 836,914 | 671.9 | 4.02 | 6.69 | pass |
| spike 5% held 12 s | 931,641 | 762.4 | 20.15 | 33.55 | pass |
| spike 5% held 60 s | 931,641 | 762.4 | 100.77 | 146.72 | pass |
| spike 10% held 60 s | 956,055 | 803.8 | 202.24 | 294.47 | DEVIATION |
| hold 2% for 300 s against arbitrage, flat fee | | 30,513.6 (fees 4,597.3) | 103.81 | 86.25 | pass |
| hold 2% for 300 s against arbitrage, dynamic fee | | 61,215.4 (fees 34,589.5) | 103.86 | 86.33 | pass |

Findings:

- **A spike costs only the round-trip fee.** Without arbitrage between the attacker's own trades, moving the price
  and moving it back costs `2·fee·notional` whatever the size of the move or the hold. StableSwap is flat near
  parity, so even a 1% move needs most of a coin's depth, but the capital is returned.
- **What it buys is bounded by time.** The TWAP moves by `move·hold/window` and the EMA by `move·(1 − 2^(−hold/h))`,
  both confirmed within 5%. A one-block spike moves a 300 s TWAP by a third of a basis point per percent of move.
- **Defenses that bind:** the TWAP–EMA deviation breaker (it trips on the 10%/60 s spike), minimum liquidity, and
  above all arbitrage. Holding a dislocation against arbitrage costs about 45 times a spike, and the dynamic fee
  doubles that. It changes who pays, not the price path.
- **What does not bind:** the dynamic fee does not raise the cost of a spike that the attacker reverses (measured
  within 2% for the 5%/60 s spike), because the first leg starts at parity and the reversing leg moves toward the
  oracle, so both pay the base fee. A sequencer or validator able to hold
  consecutive blocks without interleaved arbitrage can dent the TWAP and EMA for little more than fees, so consumers
  should combine the guarded read with the breaker and should not price large positions off a short window.

## 8. Open questions

1. **RateOracle interface.** Function names, revert reasons, the check order of §3.1 and the inclusivity of every
   bound are assumptions. The Foundry template takes them through hooks so only the binding changes.
2. **Step after staleness.** The step limit applies even after the rates have gone stale, so a long outage
   followed by a large move takes several pushes, each `minGap` apart, during which priced actions keep
   reverting. The alternative is to waive the step for the first push after `maxAge`.
3. **Priced actions.** Is proportional withdrawal really unpriced? Are imbalanced withdrawals offered, and are
   they priced?
4. **Fee parameters.** `base`, `slope` and `maxFee` defaults, and whether the fee hook may return `maxFee` during
   observer warm-up, or should fall back to `base`.
5. **Windows.** TWAP window, EMA half-life, `maxStale`, `maxDeviation` and `minLiquidity` for production pools.
6. **Direction from smoothed prices.** The lean comes from the EMA, then the TWAP. A spot-based direction reacts
   faster but can be gamed within a block.
7. **Clock.** Block timestamps in seconds. HyperEVM block times and timestamp granularity affect `minGap`,
   `maxAge` and the same-timestamp resistance of §5.1.

## Appendix A. Research: FCU term tape

Not part of the Inference Finance deliverable; exported separately as `inferencefi-oracle/research`.

The FLOP whitepaper describes FLOP Compute Unit (FCU) reservations of whole days, up to 30 days of tenor, with
take-or-pay settlement and slashing on miner default. Each settled reservation is one point of tenor, price,
quantity and outcome. `term-tape.ts` keeps a tape of settled reservations per grade, and builds a forward curve by
tenor from a unit-weighted trimmed mean of served settlements in a lookback (the unit-weighted median is reported
alongside). Defaulted reservations are excluded from the price and reported as defaulted units. Weights are units,
never holders or reservation counts, and duplicate reservation ids are rejected. The FCU module is specified but not implemented and its
settlement record is not published, so the settlement type is an assumption pending the FLOP Yellow Paper.
