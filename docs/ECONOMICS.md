# Interpreting flashscan results

## What a quote measures

A candidate borrows a bounded amount of WETH and quotes two exact-input
swaps through distinct pools. The second leg uses the first leg's full
quoted output in raw intermediate-token units. Quoter outputs already
reflect each pool's swap fee and size-dependent price impact. Subtract
the WETH principal once to compute gross WETH delta. Spot price and
balance rankings are useful for choosing pools. The actual quote outputs
are the basis of the estimate. [Venue evidence](REGISTRY.md#default-pools)

The scanner takes `latest` as a complete Base L2 block. Under Denim, Base
produces five complete blocks per second and has retired Flashblocks. The
`pending` tag can resolve to the canonical head, and this workflow
explicitly uses `latest`. Each complete block is nominally 200 ms apart.
The header's `timestamp` is still Unix seconds. The scanner's two-second
future tolerance is wall-clock skew. At nominal cadence, offsets 1, 3 and
10 target roughly 0.2, 0.6 and 2 seconds after the original block, while
the timer samples approximately once per minute.
The latest sequencer-produced block is unsafe and may reorg. Safe and
finalized heads depend on L1 data and finality and can lag. Candidate
reads use one block hash with EIP-1898 `requireCanonical: true`. Refuse
an unsupported hash reference, stale or implausibly future timestamps, or
a changed hash on the final header check by height. [Chain capture](../evidence/chain.json) ·
[Base block specification](https://docs.base.org/upgrades/denim/200ms-blocks) ·
[Flashblocks migration](https://docs.base.org/upgrades/denim/migrate-from-flashblocks) ·
[EIP-1898](https://eips.ethereum.org/EIPS/eip-1898)

## Costs in integer units

Use integer arithmetic throughout. WETH amounts are in wei and the
execution costs paid in ETH wei are deducted at WETH's 1:1 denomination.
For gas and fee markups, round up to whole units using
`ceil(quantity × (10000 + marginBps) / 10000)`.

```text
grossWei = secondAmountOutWei - principalWei
paddedGas = ceil(gasUsed × (10000 + gasSafetyMarginBps) / 10000)
l2BaseWei = paddedGas × blockBaseFeePerGasWei
l2TipWei = paddedGas × effectiveTipPerGasWei
paddedL1Wei = ceil(conservativeL1FeeWei × (10000 + l1FeeSafetyMarginBps) / 10000)
totalCostWei = loanFeeWei + l2BaseWei + l2TipWei + paddedL1Wei + operatorFeeWei
netWei = grossWei - totalCostWei
```

- The verified Morpho Blue API charges zero flash-loan fee. The pinned
  WETH balance supplies the cap for each loan size. [Morpho capture and
  verification](../evidence/abi/morpho/README.md)
- Gas needs a full transaction measurement on the fork or a full pinned
  gas estimate, including intrinsic gas, borrower and swap callbacks,
  approvals, swaps and repayment. Record source and source block hash.
  Quoter gas estimates and gas used inside a Forge test function are
  diagnostics. For an eligible type-2 envelope, effective tip per gas
  is `min(maxPriorityFeePerGas, maxFeePerGas - blockBaseFeePerGas)`.
  Record both caps and the block base fee. A cap below base fee makes
  the envelope ineligible. The owner-configured fixed tip is an assumption
  that the envelope must model, and the gas limit must cover padded gas.
- Budget L1 transaction data with a conservative allowance for the full
  type-2 envelope's signature and compression. The captured oracle
  `getL1FeeUpperBound(uint256)` takes the unsigned serialized byte count
  and includes its own signature allowance (68 bytes in the captured
  implementation) and worst-case compression model. Record the pinned
  oracle method, byte count and whether it is unsigned or includes
  signature-sized bytes, returned bound, and any separate L1 margin.
  The byte count of the keyless placeholder envelope recorded by the
  execution provider is sizing metadata. The scanner at the documented
  trunk passes unsigned bytes to `getL1Fee(bytes)` and adds a percentage.
  Treat resulting net estimates as incomplete for feasibility until the
  merged costing path verifies a conservative signature-aware bound.
  [Captured fee methods](../evidence/chain.json#L411) ·
  [Trunk costing path](../src/cost.mjs#L101) ·
  [Execution provenance](../src/execution.mjs#L446)
- Query `getOperatorFee(paddedGas)` at the same block. In the historical
  capture, the active oracle returned zero at 200,000 gas and L1Block
  returned zero for both scalar and constant. Read the applicable value
  for each estimate. [Chain fee evidence](../evidence/chain.json) ·
  [Oracle ABI provenance](../evidence/abi/opstack/SOURCES.md)

A quote can have a gross result with **incomplete costs**. Missing full
gas, envelope or fee inputs leave total cost and net unknown. A missing
operator-fee method needs evidence of non-applicability before using zero.
Qualifying estimates require complete costing, net strictly above zero and
net at least the configured `minNetMarginWeth`. Fees and price impact
inside the quote are counted once.

## What the journal can establish

| Kind | Interpretation |
| --- | --- |
| `quote` | A sized read-only estimate from one snapshot. An observation with no qualifying routes is valid. |
| `delayed_recheck` | The same ordered route and size evaluated at a genuinely later observed head, after checking the original hash remains canonical. The target is original height plus the configured offset. Keep both target and actual height. Each offset gets at most one persisted outcome, at distinct increasing observed heights for that quote. A delayed run may miss the exact target block. |
| `fork_simulated` | Actual local borrow, swaps and repayment on captured chain state, or a revert or unavailable simulation. After repayment, the executor's final WETH balance minus its starting WETH balance measures its swap-and-loan delta. Network execution costs are accounted separately. A revert leaves post-repayment balance and delta unknown. |
| `realized_live` | Zero live trades and zero realized live profit. |

Use real historical pool and lender balances for the fork. Unit-test
mocks are fixtures. Compare the route, principal, block hash and post-repayment WETH delta with
the quotes at that pin. The standard result has no separate actual first-leg
amount. An exact first-leg parity check needs an execution trace or
instrumentation from the same local fork. The executor feeds actual intermediate proceeds to the second swap.
The managed harness floors the legs at the first quote and the greater
of the second quote and principal. A successful floor check allows
above-quote output. Establish exact parity with measured output and the
quoted final amount, or record the discrepancy. When the separate Anvil
gas measurement succeeds, the wrapper also compares its post-repayment
balance with Forge's, and rejects a mismatch. A matching balance between
those simulations covers execution parity; compare against the quote
separately. A repaid fork can still have missing gas, and its WETH delta
excludes network fees. [Harness inputs](../src/fork/result.mjs#L61) ·
[Forge–Anvil parity check](../src/fork/index.mjs#L182)

A revert records a failed local execution, with unknown post-repayment
balance. An unavailable outcome can instead reflect archive reads,
loopback, tooling or state checks. Later rechecks sample persistence at
the actual recorded blocks. Coverage between observations is unknown.
[Reproduction commands](OPERATIONS.md#reproduce-a-local-fork-result)

Repeated quotes for the same block hash, ordered pools and size are
deduplicated. At a snapshot, routes sharing a pool are connected into
mutually exclusive groups, including reversed routes and size variants.
Report at most the best qualifying alternative per group. Estimates
across groups, sizes, blocks and rechecks have no additive income
interpretation.

Track upstream RPC attempts, including retries, and apply the optional USD
price per request separately from per-trade net. Null pricing means the
spend is unknown. Track the actual server bill and provider charges
separately for the observation window. The dated captures establish the
recorded state and calls only. Passing tests validates behavior within
the exercised cases. Use the owner's actual recorded coverage and results
for any subsequent economic assessment. [Observation procedure](OPERATIONS.md#run-the-observation-period)


## Dated evidence

The 2026-12-10 smoke bundle covers commit
`9668de7b6d94ed09462a2d2c8b33e5964512a5ac`. It recorded a ready
instrumented preflight with incomplete costing and an archive read. Scan
appends failed, leaving no stored quotes, delayed rechecks or fork
outcomes. That is missing coverage. The offline unit revert used mocks.
Realized live profit was zero. Validate the final merged revision with
new dated evidence before drawing conclusions about feasible routes or
persistence. [Smoke commands, limits and provenance](../evidence/smoke/episode-003/SMOKE.md)
