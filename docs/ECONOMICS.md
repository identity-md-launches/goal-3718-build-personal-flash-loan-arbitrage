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
explicitly uses `latest`. The header's `timestamp` is still Unix seconds.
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
l2TipWei = paddedGas × priorityFeePerGasWei
paddedL1Wei = ceil(l1FeeWei × (10000 + l1FeeSafetyMarginBps) / 10000)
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
  diagnostics. The fixed priority fee is an owner assumption. The gas
  limit and fee caps must support the padded gas and assumed tip.
- Feed the concrete unsigned Base EIP-1559 envelope to the pinned
  GasPriceOracle's `getL1Fee(bytes)`. Record the exact serialized input
  byte count, envelope assumptions and L1 safety margin. This models the
  cost of publishing transaction data. The signed transaction could have
  a different compressed size and actual fee. [Base fee documentation](https://docs.base.org/specifications/transactions/network-fees) ·
  [OP Stack fee specification](https://docs.optimism.io/stack/transactions/fees)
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
mocks are fixtures. A fork can establish behavior for its exact state and
minimum outputs. Later rechecks sample persistence at the recorded blocks.
Neither supplies an observed mainnet fill or proves availability between
observations.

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
