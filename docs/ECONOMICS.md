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
effectiveTipPerGasWei = min(maxPriorityFeePerGas, maxFeePerGas - blockBaseFeePerGasWei)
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
  is the lesser of the priority cap and the fee cap less the block base
  fee. Both caps must allow the owner-configured tip at that base fee.
  Gas must be positive, have the same source block hash as the quote and
  meet the calldata floor of 21,000 plus 10 per calldata token (one token
  per zero byte and four per nonzero byte). The gas limit must cover the
  calldata floor and padded gas. [Gas and fee cap checks](../src/cost.mjs#L117) ·
  [Calldata floor](../src/cost.mjs#L55)
- Budget L1 transaction data with a conservative allowance for the full
  type-2 envelope's signature and compression. The captured oracle
  `getL1FeeUpperBound(uint256)` takes the unsigned serialized byte count
  and includes its own signature allowance (68 bytes in the captured
  implementation) and worst-case compression model. The scanner passes
  only the unsigned byte count and applies the configured L1 safety margin
  to the positive bound returned at the quote's block. The cost record
  carries the method, unsigned length, signature allowance, size bound
  and both fee values. The separate placeholder-signature length in
  execution provenance is sizing metadata.
  [Captured fee methods and synthetic sizing sample](../evidence/chain.json#L417) ·
  [Pinned costing path](../src/cost.mjs#L169) ·
  [Execution provenance](../src/execution.mjs#L458)
- Query `getOperatorFee(paddedGas)` at the same block. In the historical
  capture, the active oracle returned zero at 200,000 gas and L1Block
  returned zero for both scalar and constant. Read the applicable value
  for each estimate. A returned zero is valid. An unavailable value leaves
  the cost incomplete. [Operator fee read](../src/cost.mjs#L186) ·
  [Chain fee evidence](../evidence/chain.json) ·
  [Oracle ABI provenance](../evidence/abi/opstack/SOURCES.md)

A quote can have a gross result with **incomplete costs**. Missing full
gas, envelope or fee inputs leave total cost and net null. A quote with
nonpositive gross stops before execution costing and also has null cost
and net. [Gross gate](../src/scan.mjs#L187) ·
[Cost and net gate](../src/scan.mjs#L243)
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
instrumentation from the same local fork. The executor feeds actual
intermediate proceeds to the second swap. Scan execution costing requires
zero starting WETH and intermediate inventory. Its first minimum is the
first quoted output, and its final minimum is the greater of the second
quoted output and principal plus the configured margin. The returned WETH
after repayment must equal the second quoted output minus principal.
The managed `fork-test` uses the same floors and validates zero starting
WETH and exact final parity in the Forge result. When the separate Anvil
gas measurement succeeds, the wrapper also requires its post-repayment
balance to match Forge's. A repaid fork can still have missing gas, and
its WETH delta excludes network fees. [Execution floors](../src/execution.mjs#L194) ·
[Inventory check](../src/execution.mjs#L398) ·
[Post-repayment check](../src/execution.mjs#L429) ·
[Harness inputs and result checks](../src/fork/result.mjs#L59) ·
[Forge and Anvil comparison](../src/fork/index.mjs#L186)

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
recorded state and calls. Use the owner's actual recorded coverage and
results for any subsequent economic assessment. Passing tests establishes
no profitability. [Observation procedure](OPERATIONS.md#run-the-observation-period)


## Dated evidence

Realized live profit is zero. There is no multi-day observation history.
Use the [smoke evidence index](SMOKE-EVIDENCE.md) for each capture's UTC
date, tested commit, and limits.
