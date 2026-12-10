# flashscan architecture

Flashscan measures the feasibility of borrowing WETH from Morpho Blue and
swapping WETH → native USDC or cbBTC → WETH through two distinct pools on Base
mainnet (chain ID 8453). The Node runtime uses ES modules and Node built-ins.
Public RPC access consists of reads. Solidity execution takes place on a local
fork. The application has zero realized live profit.

## Layout

| Path | Responsibility |
| --- | --- |
| `bin/flashscan.mjs` | Executable entry point. Import and invoke `main` from `src/cli.mjs`. |
| `src/codec`, `src/rpc`, `src/store` | ABI and hex handling, bounded RPC, and journal I/O. Read their source for the exports and internal format. |
| `evidence/` | Captured Base addresses, interfaces, provenance and dated onchain reads. Read its source files and manifests before building registry or adapters. |
| `src/settings.mjs` | Load and validate settings. |
| `src/registry/base.json`, `src/registry/index.mjs` | Evidence-derived registry and loader. |
| `src/adapters/*.mjs` | Pure call encoders and ABI decoders. |
| `src/cost.mjs`, `src/scan.mjs` | Execution costing, pinned snapshots, quote and recheck orchestration. |
| `src/report.mjs`, `src/cli.mjs` | Journal summaries, CSV, owner commands. |
| `contracts/src/`, `contracts/test/` | Local fork executor, fork harness and separate unit tests. |
| `test/**/*.test.mjs` | Offline Node tests with controlled fixtures. |
| `config/config.example.json` | Starting settings. |
| `data/` | Default private working directory for journal and reports. |

Node 22+ is supported. The development pin is in `.nvmrc`. Foundry uses
Solidity 0.8.30 targeting Cancun and the vendored forge-std tree.

## Settings

All example fields are required in the selected JSON file. The CLI defaults to
`config/config.example.json`. Resolve paths against the process working
directory and start scheduled runs from the checkout root. Reject unknown keys,
duplicate loan sizes and offsets, invalid bounds, and empty arrays. Accept only
HTTP(S) RPC URLs, and require HTTPS except for loopback. Keep the URL in process
memory or the selected runtime environment. Redact the entire resolved URL and
provider credential material in errors, subprocess traces and persisted output.

| JSON field | Type and meaning |
| --- | --- |
| `rpcUrl` | String RPC endpoint. A nonempty `BASE_RPC_URL` overrides it. The example uses Base's rate-limited public endpoint. |
| `requestsPerSecond` | Positive integer dispatch rate for upstream JSON-RPC items, including retries. |
| `maxConcurrentRequests` | Positive integer ceiling on simultaneous upstream requests. |
| `requestTimeoutMs` | Positive integer timeout per attempt including response-body read. |
| `maxAttempts` | Positive integer total attempts per RPC item, including the first attempt. |
| `retryBaseDelayMs`, `retryMaxDelayMs` | Positive integer exponential backoff base and ceiling in milliseconds, base ≤ ceiling. Use jitter and respect bounded server retry hints. |
| `maxRequestsPerRun` | Positive integer ceiling on outbound RPC items per invocation, including retry, preflight and recheck reads. Count a transport batch by its items. Bound subprocess reads for `fork-test` through the same budget via a loopback forwarding endpoint. |
| `loanSizesWeth` | Nonempty array of distinct positive decimal strings, each with up to 18 fractional digits. |
| `minNetMarginWeth` | Nonnegative decimal string with up to 18 fractional digits. Absolute net threshold per loan. |
| `registryPath` | Path to a registry JSON with Base evidence references. |
| `dataDirectory` | Path for the journal and generated reports. |
| `recheckBlockOffsets` | Strictly increasing positive integer offsets in L2 blocks. Each offset requests one later observation. |
| `maxSnapshotAgeSeconds` | Positive integer age ceiling from the complete L2 block's timestamp to wall time. Check at acquisition and before publishing. Historical `fork-test` is explicitly pinned and uses canonicality checks independent of the live age ceiling. |
| `gasSafetyMarginBps`, `l1FeeSafetyMarginBps` | Nonnegative integer basis-point markups. Apply each to its own base quantity with ceiling rounding. |
| `priorityFee` | Object `{mode:"fixed", wei:string}`. Wei is a canonical nonnegative decimal integer per gas. It is an owner assumption recorded with each estimate. |
| `rpcUsdPerRequest` | Nonnegative decimal USD string with up to 9 fractional digits, or `null` when unpriced. Multiply by outbound request count and report independently of trade net. |

Integers from JSON must be safe JS integers. Decimal settings accept ordinary
base-10 digits and a fractional component where allowed. Read the documented
Base endpoint and block-tag behavior before changing providers. [Base RPC reference](https://docs.base.org/base-chain/api-reference/ethereum-json-rpc-api/eth_getTransactionCount)

## Module interfaces

In the shapes below, `Address` is a normalized lower-case 20-byte hex string,
`Hex` is an even-length 0x-prefixed byte string, and `Hash` is 32 bytes.
`bigint` is used for token amounts, fee amounts, gas quantities, monetary units
and chain block quantities. Safe structural integers such as counts, decimals,
tick spacing, fee tiers, byte sizes, and timeouts use numbers. A question mark
marks an optional property. Unknown measurements use explicit `null`.

```ts
type Snapshot = { number: bigint; hash: Hash; timestamp: bigint;
                  baseFeePerGas: bigint | null };
type Call = { to: Address; data: Hex };
type Token = { address: Address; decimals: number; evidenceRefs: string[] };
type Pool = { address: Address; token0: Address; token1: Address;
              evidenceRefs: string[] } &
            ({ venue: "uniswapV3"; fee: number } |
             { venue: "slipstream"; tickSpacing: number });
type VerifiedAddress = { address: Address; evidenceRefs: string[] };
type Venue = { factory: VerifiedAddress; quoter: VerifiedAddress };
type Registry = {
  schemaVersion: 1; chainId: 8453;
  verificationBlock: { number: bigint; hash: Hash };
  tokens: { WETH: Token; USDC: Token; cbBTC: Token };
  venues: { uniswapV3: Venue; slipstream: Venue };
  morpho: VerifiedAddress & { wethFlashLoanFeeBps: number };
  feeOracle: VerifiedAddress;
  multicall: VerifiedAddress | null;
  pools: Pool[];
};
type Route = { tokenIn: Address; intermediateToken: Address;
               firstPool: Pool; secondPool: Pool };
type SwapQuote = { amountOut: bigint; sqrtPriceX96After: bigint;
                   initializedTicksCrossed: number; quoterGasEstimate: bigint };
```

### Settings and registry

```ts
// src/settings.mjs
loadSettings(options?: {
  configPath?: string; env?: Record<string, string | undefined>; cwd?: string
}): Promise<Settings>;

// src/registry/index.mjs
loadRegistry(registryPath: string): Promise<Registry>;
```

`Settings` preserves the JSON field names and types above except for the
following normalized fields. Replace `loanSizesWeth` with
`loanSizesWei: bigint[]`, `minNetMarginWeth` with `minNetMarginWei: bigint`,
and `rpcUsdPerRequest` with `rpcNanoUsdPerRequest: bigint | null`. The
resolved `priorityFee.wei` is a bigint. Paths are absolute. Defaults for
`env` and `cwd` are the current process environment and working directory.

Registry JSON uses the `Registry` shape with decimal strings for bigint
fields. It carries up to 20 unique pools. Validate token identities and
decimals against captured evidence when producing the registry. Preserve
onchain token order and require WETH paired with exactly one of USDC or cbBTC.
Validate address and pool identity, fee or tick-spacing range, nonempty
evidence references and Base chain ID on load. Evidence references are
repository-relative paths or source URLs. Capture Morpho's Base deployment
and fee model in evidence. The current implementation supports a verified
zero-fee WETH loan. Verify the lender's live WETH balance at the snapshot
before quoting sizes. Missing required evidence blocks use of that entry.
An unverified optional multicall is represented by `null`, with standalone
pinned calls as fallback.

### Adapters

Each pair of encode/decode functions is pure. Builders produce `Call` values
for `eth_call` and decoders throw on malformed or invalid ABI data. Runtime
consumers select the appropriate adapter from the pool's discriminated venue.
Use the captured deployment ABI and verify its signature against upstream.

```ts
// src/adapters/uniswapV3.mjs
buildGetPoolCall(args: { factory: Address; tokenA: Address;
  tokenB: Address; fee: number }): Call;
decodeGetPool(result: Hex): Address | null;
buildQuoteCall(args: { quoter: Address; tokenIn: Address; tokenOut: Address;
  fee: number; amountIn: bigint; sqrtPriceLimitX96?: bigint }): Call;
decodeQuote(result: Hex): SwapQuote;

// src/adapters/slipstream.mjs
buildGetPoolCall(args: { factory: Address; tokenA: Address;
  tokenB: Address; tickSpacing: number }): Call;
decodeGetPool(result: Hex): Address | null;
buildQuoteCall(args: { quoter: Address; tokenIn: Address; tokenOut: Address;
  tickSpacing: number; amountIn: bigint; sqrtPriceLimitX96?: bigint }): Call;
decodeQuote(result: Hex): SwapQuote;

// src/adapters/morpho.mjs
buildLiquidityCall(args: { morpho: Address; weth: Address }): Call;
decodeLiquidity(result: Hex): bigint;

// src/adapters/multicall.mjs
buildAggregate3Call(args: { multicall: Address;
  calls: (Call & { allowFailure: boolean })[] }): Call;
decodeAggregate3(result: Hex): { success: boolean; returnData: Hex }[];
```

For Uni V3, the factory key is `uint24 fee`. QuoterV2 takes
`(address,address,uint256,uint24,uint160)` as a single tuple. Slipstream's
factory key is `int24 tickSpacing`, and its quoter tuple is
`(address,address,uint256,int24,uint160)`. The limit defaults to zero for
both quoters. Decode all four return words with the venue ABI. A factory's
zero address return maps to `null`. Quoter gas is retained for diagnostics.
[Uniswap QuoterV2](https://github.com/Uniswap/v3-periphery/blob/main/contracts/interfaces/IQuoterV2.sol) ·
[Slipstream QuoterV2](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/periphery/interfaces/IQuoterV2.sol)

Morpho liquidity is ERC-20 `balanceOf(morpho)` called at the WETH address.
The local executor uses `flashLoan(address,uint256,bytes)`, implements
`onMorphoFlashLoan(uint256,bytes)`, and authorizes Morpho to pull repayment.
[Morpho Blue source](https://github.com/morpho-org/morpho-blue/blob/main/src/Morpho.sol)

### Cost

```ts
// src/cost.mjs
type TxEnvelope = { chainId: bigint; accessList: []; to: Address;
  nonce: bigint; gasLimit: bigint; maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint; value: bigint; data: Hex };
type GasMeasurement = {
  gasUsed: bigint; source: "forkTransaction" | "pinnedEstimateGas";
  sourceBlockHash: Hash;
};
type Cost = {
  loanFeeWei: bigint | null; gasUsed: bigint | null;
  gasSource: GasMeasurement["source"] | null; gasSourceBlockHash: Hash | null;
  gasWithMargin: bigint | null; baseFeePerGasWei: bigint | null;
  configuredPriorityFeePerGasWei: bigint; priorityFeePerGasWei: bigint | null;
  calldataGasFloor: bigint | null; l2BaseFeeWei: bigint | null;
  l2PriorityFeeWei: bigint | null; l1FeeWei: bigint | null;
  l1FeeWithMarginWei: bigint | null; operatorFeeWei: bigint | null;
  txEnvelope: TxEnvelope | null; serializedTxBytes: number | null;
  l1FeeMethod: "getL1FeeUpperBound(uint256)"; l1FeeInputBytes: number | null;
  l1FeeOracleSignatureBytes: number; l1FeeSignedSizeBoundBytes: number | null;
  operatorFeeMethod: "getOperatorFee(uint256)";
  gasSafetyMarginBps: number; l1FeeSafetyMarginBps: number;
  totalCostWei: bigint | null; incomplete: boolean; missing: string[];
};
serializeUnsignedTx(tx: TxEnvelope): Hex;
estimateCost(args: {
  settings: Settings; snapshot: Snapshot; registry: Registry;
  ethCall: (call: Call) => Promise<Hex>; loanFeeWei: bigint | null;
  gas: GasMeasurement | null; tx: TxEnvelope | null;
}): Promise<Cost>;
```

The execution inputs provider requires a validated
`out/FlashArb.sol/FlashArb.json` with `storageLayout`.
Use the [offline build checklist](OPERATIONS.md#quickstart-from-the-checkout)
before costing. The provider checks zero starting WETH and intermediate
inventory and requires the pinned call's returned after-repayment WETH
to equal the second quoted output minus principal. It estimates the full
swap and repayment transaction, including intrinsic gas. Constructor
setup gas is excluded. [Inventory](../src/execution.mjs#L398) ·
[Simulation and gas](../src/execution.mjs#L429)

The cost module requires positive full transaction gas at or above the
calldata floor and a matching quote and measurement hash. It prices padded
gas at the block base fee and the effective tip, the lesser of the
priority cap and the fee cap less base fee. The oracle reads use the
same pin. The L1 method is `getL1FeeUpperBound(uint256)` with the unsigned
serialized type-2 length. The oracle accounts for signature overhead.
The L1 margin applies to the returned bound. `getOperatorFee(uint256)`
takes padded gas. Missing inputs leave `totalCostWei` and `netWei` null.
[Gas checks](../src/cost.mjs#L117) · [Tip checks](../src/cost.mjs#L150) ·
[Oracle calls and total](../src/cost.mjs#L169) ·
[Scan net gate](../src/scan.mjs#L243) ·
[Cost inputs and units](ECONOMICS.md#costs-in-integer-units)

### Scan

```ts
// src/scan.mjs
type ScanContext = {
  settings: Settings; registry: Registry;
  request: (method: string, params: unknown[]) => Promise<unknown>;
  getAttemptCount: () => number;
  readRecords: () => AsyncIterable<Record>;
  append: (record: Record) => Promise<void>;
  now: () => Date;
};
type ExecutionInputs = { gas: GasMeasurement; tx: TxEnvelope };
type ExecutionInputsProvider = (args: {
  route: Route; snapshot: Snapshot; amountIn: bigint;
  firstQuote: SwapQuote; secondQuote: SwapQuote;
}) => Promise<ExecutionInputs | null>;
enumerateRoutes(registry: Registry): Route[];
runScan(ctx: ScanContext & {
  getExecutionInputs?: ExecutionInputsProvider
}): Promise<RunRecord>;
```

The CLI binds `request`, journal operations and attempt counting to the
adjacent RPC and store modules. Read their source for their exports. Capture
`latest` as a complete L2 block with a number, hash and timestamp. On Base
this head may still reorg. Denim retired Flashblocks and reduced the full
L2 block cadence to 200 ms. Use `latest` explicitly. The two-second future
timestamp tolerance permits wall-clock skew. [Captured Base semantics](../evidence/chain.json)
Pin code, balances, factory lookups, quotes and fee reads to its hash with
`requireCanonical: true`. If the provider lacks hash pinning, fail closed for
candidate reads. Re-read the header by number before publishing and reject on
hash change, stale timestamp or implausible future timestamp. Repeat the
canonical hash check for the original snapshot at recheck time. Capture a
reason for provider errors or failures of verification.
[Base head definitions](https://docs.base.org/base-chain/specs/protocol/consensus/derivation) ·
[EIP-1898 block references](https://eips.ethereum.org/EIPS/eip-1898)

Use ordered routes, allowing either venue on each leg and requiring distinct
pool addresses. Require the live factory lookup for each pool key to resolve
to the registry address. Pass the first bounded exact-input quote's full
output into the second leg at the same block. Compute gross WETH delta as
`secondQuote.amountOut - amountIn` and subtract total cost once to get net.
The quoter output already incorporates pool fees and size-dependent impact.
Require strictly positive net and net at least `minNetMarginWei` for
qualification. Amounts exceeding live lender liquidity are ineligible.

Deduplicate quote records by block hash, WETH size and ordered pools. Use a
stable route key from chain ID and ordered pool addresses. Persist pending
rechecks through qualifying journal records. On later invocations re-evaluate
the same route and size at the first available observed canonical head at or
above the original height plus the offset. Store target and actual heights.
Use strictly increasing observed heights per original quote across offsets,
at most one offset completed per original quote per observed block, and keep
only one persisted outcome per original quote and offset. Leave future checks
pending until independent observations arrive. Mark an orphaned original
ineligible. Within a snapshot, group routes in connected components of pool
overlap, including size variants and reversed routes. Use a deterministic
group ID from block hash and sorted pool addresses of the component.
Report the best qualifying alternative per group. Groups are for comparison,
and their estimates have no additive income interpretation.

### Journal records

The following shapes are the logical objects at the scan/report boundary.
Adapt them to the adjacent store's append/read API. Encode bigint fields
as base-10 strings on disk, including signed deltas. Decode by field schema,
preserving ordinary strings. One JSON object per line. IDs are stable within
the journal. Use the journal as the source of truth for deduplication across
restarts. Run a single writer per data directory.

```ts
type RecordBase = {
  schemaVersion: 1; id: string; chainId: 8453; recordedAt: string; runId: string;
};
type QuoteEvaluation = {
  routeKey: string; intermediateToken: Address; firstPool: Address;
  secondPool: Address; amountInWei: bigint; lenderLiquidityWei: bigint | null;
  firstQuote: SwapQuote | null; secondQuote: SwapQuote | null;
  grossDeltaWei: bigint | null; cost: Cost | null; netWei: bigint | null;
  execution?: { gas: GasMeasurement | null; tx: TxEnvelope | null;
    provenance: object | null; incomplete: boolean; missing: string[] };
  minNetMarginWei: bigint; qualifies: boolean; error: string | null;
};
type QuoteRecord = RecordBase & QuoteEvaluation & {
  kind: "quote"; snapshot: Snapshot; exclusiveGroupId: string;
  recheckBlockOffsets: number[];
};
type DelayedRecheckRecord = RecordBase & QuoteEvaluation & {
  kind: "delayed_recheck"; originalQuoteId: string;
  originalSnapshot: Snapshot; offsetBlocks: number; targetBlock: bigint;
  snapshot: Snapshot; originalCanonical: boolean | null;
  outcome: "qualified" | "below_margin" | "incomplete" | "unavailable" | "orphaned";
};
type ForkSimulatedRecord = RecordBase & {
  kind: "fork_simulated"; quoteId: string | null; snapshot: Snapshot;
  routeKey: string; firstPool: Address; secondPool: Address; amountInWei: bigint;
  status: "repaid" | "reverted" | "unavailable";
  initialWethWei: bigint | null; afterRepayWethWei: bigint | null;
  deltaWethWei: bigint | null; gas: GasMeasurement | null;
  cost: Cost | null; error: string | null;
};
type RealizedLiveRecord = RecordBase & {
  kind: "realized_live"; tradeCount: 0; realizedProfitWei: 0n;
};
type RunRecord = RecordBase & {
  kind: "run"; command: "preflight" | "scan" | "report" | "fork-test";
  startedAt: string; finishedAt: string;
  status: "ok" | "partial" | "failed"; snapshot: Snapshot | null;
  rpcAttempts: number; rpcSpendNanoUsd: bigint | null;
  quoteCount: number; qualifiedCount: number; recheckCount: number;
  forkSimulationCount: number; errors: string[];
};
type PreflightRecord = RecordBase & {
  kind: "preflight"; snapshot: Snapshot | null; rpcChainId: bigint | null;
  checks: { name: string; status: "ok" | "failed" | "unavailable";
            detail: string; evidenceRefs: string[] }[];
  lenderLiquidityWei: bigint | null; ready: boolean;
};
type Record = QuoteRecord | DelayedRecheckRecord | ForkSimulatedRecord |
              RealizedLiveRecord | RunRecord | PreflightRecord;
```

Timestamps are UTC ISO 8601. A `run` record uses its own ID as `runId`;
other records reference that invocation's ID. `error`, `errors` and check
details contain sanitized diagnostics. Do not turn absent gas, fee, liquidity
or outputs into zero measurements. A `realized_live` record is a zero-trade
declaration. Reports also show zero realized live profit when it is absent.

### Report and CLI

```ts
// src/report.mjs
type Report = {
  quoteCount: number; quotes: QuoteRecord[];
  qualifyingAlternatives: QuoteRecord[];
  rechecks: DelayedRecheckRecord[];
  forkSimulations: ForkSimulatedRecord[];
  realizedTradeCount: 0; realizedProfitWei: 0n;
  rpcAttempts: number; rpcSpendNanoUsd: bigint | null;
  unpricedRunCount: number;
};
buildReport(records: AsyncIterable<Record> | Iterable<Record>): Promise<Report>;
renderCsv(report: Report): string;

// src/cli.mjs
main(argv?: string[], io?: {
  env?: Record<string, string | undefined>; cwd?: string;
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
}): Promise<number>;
```

`buildReport` selects at most one qualifying alternative per exclusive group,
then breaks equal-net ties by quote ID. Keep quote observations, delayed
rechecks, fork simulations and zero live results visible under their own
record kinds. Report RPC attempts and any unknown pricing independently.
`renderCsv` exports all deduplicated quotes, delayed rechecks and fork
outcomes, then appends the zero-live row with coverage and RPC totals.
`reported_qualifies` retains the journal flag, `qualifies` reflects the
report's checks and `selected` identifies the best quote per group.
Unavailable fields are blank. The fork delta has its own column and
excludes execution fees. [Row mapping](../src/report.mjs#L348) ·
[Summary row](../src/report.mjs#L407)

The [48-column header](../src/report.mjs#L5) is:

```csv
kind,id,block_number,block_hash,route_key,amount_in_wei,gross_delta_wei,net_wei,status,qualifies,reported_qualifies,selected,exclusive_group_id,canonicality,missing_cost,validation_errors,error,first_amount_out,second_amount_out,loan_fee_wei,l2_base_fee_wei,l2_priority_fee_wei,l1_data_fee_wei,operator_fee_wei,total_cost_wei,fork_delta_weth_wei,original_quote_id,original_canonical,recheck_offset_blocks,recheck_target_block,recorded_at,coverage_first_recorded_at,coverage_last_recorded_at,coverage_observed_utc_days,coverage_distinct_block_count,coverage_distinct_snapshot_count,coverage_first_block,coverage_last_block,journal_first_recorded_at,journal_last_recorded_at,scan_distinct_block_count,scan_first_block,scan_last_block,rpc_attempts,rpc_priced_attempts,rpc_unpriced_attempts,rpc_spend_nano_usd,rpc_unpriced_run_count
```

```text
flashscan preflight [--config path]
flashscan scan [--config path] [--once]
flashscan report [--config path] [--csv path]
flashscan fork-test --quote-id id [--config path]
```

`main` defaults to `process.argv.slice(2)` and process I/O. Exit 0 when a
command completes, including an observation with zero qualifying routes.
Exit 1 on runtime failure or unavailable requested fork simulation, and 2
for usage or settings validation errors. `preflight` checks the chain ID,
complete block header, hash pinning, deployed code, ERC-20 decimals, factory
pool identity, Morpho balance and fee evidence, and oracle availability.
Write readiness and cost limitations in the check list. `scan` requires
chain and registry validation. `report` reads local records and optionally
writes CSV. `fork-test` looks up the requested journal quote and reconstructs
the exact route and size from its canonical block. Record a dated, redacted
failure and a reproduction command if archive state is unavailable.

### Local fork harness

The local test lives in `contracts/test/BaseFork.t.sol` and exposes
`testPinnedFlashLoanRoundTrip()`. The executor in `contracts/src/` exposes
`execute(uint256 amountIn, address firstPool, address secondPool, uint256
minFirstOut, uint256 minFinalOut) returns (uint256 afterRepayWeth)` and the
Morpho callback. Bind verified registry addresses and the test caller at
construction. Validate a distinct, supported pool pair and expected token
flow. Route swaps through the interfaces proven for the registry pools,
verify callbacks against the active loan and verified callers, restrict
execution to the harness caller, apply minimum outputs and measure the
executor's WETH balance before borrowing and after actual repayment. Use the
first swap's actual intermediate proceeds for the second swap. A negative
repayment result can revert naturally with no balance subsidy.

Fork test environment:

| Variable | Meaning |
| --- | --- |
| `FLASHSCAN_FORK` | `1` opts into the archive RPC test. Ordinary offline `forge test` skips it. |
| `BASE_RPC_URL` | In owner configuration, the upstream read-only archive endpoint. In the CLI-managed Forge child, the loopback Anvil RPC backed by a bounded read-only proxy. |
| `FLASHSCAN_FORK_BLOCK_NUMBER` | Decimal Base L2 height. |
| `FLASHSCAN_FORK_BLOCK_HASH` | Expected canonical Base block hash. |
| `FLASHSCAN_FORK_FIRST_POOL`, `FLASHSCAN_FORK_SECOND_POOL` | Ordered verified pool addresses from the selected quote. |
| `FLASHSCAN_FORK_AMOUNT_WEI` | Requested WETH principal in decimal base units. |
| `FLASHSCAN_FORK_MIN_FIRST_OUT`, `FLASHSCAN_FORK_MIN_FINAL_OUT` | Positive decimal minimums in the corresponding token's base units. The managed CLI takes the first quoted output and the greater of the second quoted output and principal plus the configured margin. The verified loan fee is zero. [Managed floors](../src/fork/result.mjs#L59) |
| `FLASHSCAN_FORK_REGISTRY_PATH` | Registry file below `src/registry/` with Foundry read permission. Copying a custom registry into that directory is an owner operation. |

The CLI starts an ephemeral loopback Anvil fork at the requested Base block
through a read-only, rate-limited and budgeted upstream proxy. Check the
pinned block hash locally and at the source, before and after execution. Do
not forward transaction submission, mining or state mutation methods to
upstream. Run the Forge test with local execution and clean up the temporary
processes. The managed Forge child uses the
[regular compiler cache](OPERATIONS.md#quickstart-from-the-checkout).
The explicit opt-in harness can also use a read-only archive
endpoint directly through Forge's local EVM. Use the managed wrapper for
canonical per-state reads, shared RPC accounting and sanitized failures.
[Direct Forge limits](OPERATIONS.md#reproduce-a-local-fork-result)

```sh
FLASHSCAN_FORK=1 forge test --offline --no-storage-caching --match-path contracts/test/BaseFork.t.sol \
  --match-test '^testPinnedFlashLoanRoundTrip\(\)$' -vv
```

Set the remaining variables in the table before invoking that command. For the CLI path, pass the selected journal quote ID:

```sh
node bin/flashscan.mjs fork-test --config data/config.json --quote-id "$QUOTE_ID"
```

The Forge test emits a single console line prefixed `FLASHSCAN_FORK_RESULT `,
followed by a JSON object. The CLI parses that line and writes exactly one
unprefixed JSON result line to stdout. Additional diagnostics go to stderr
after redaction. The result shape is:

```ts
type ForkResult = {
  schemaVersion: 1; chainId: 8453; blockNumber: string; blockHash: Hash;
  firstPool: Address; secondPool: Address; amountInWei: string;
  status: "repaid" | "reverted" | "unavailable";
  initialWethWei: string | null; afterRepayWethWei: string | null;
  deltaWethWei: string | null; gasUsed: string | null;
  gasSource: GasMeasurement["source"] | null; error: string | null;
};
```

Integer strings are base 10. For a repaid managed result the parser
requires zero starting WETH and final WETH equal to the quote's second
output less principal. [Managed result validation](../src/fork/result.mjs#L91)
A reverted path has no measured post-repayment
balance or delta. A wrapper failure before the harness returns emits
`unavailable` for the selected quote. An internal gas measurement can help
diagnosis, but use `null` for `gasUsed` and `gasSource` unless the
measurement covers the complete transaction. Keep liquidity and pool balances
unaltered in economic tests. Separate unit-test mocks from fork evidence.
The executor uses the shared direct pool `swap` ABI and
`uniswapV3SwapCallback` for both venues. The harness verifies each pool
with its venue-specific factory key. [Direct pool interface](../contracts/src/FlashArb.sol#L14) ·
[Swap callback](../contracts/src/FlashArb.sol#L127) ·
[Fork pool checks](../contracts/test/BaseFork.t.sol#L191)

## Owner operation

Run from the checkout root with Node and Foundry on PATH. Provision the
compiler in Forge's regular cache and build with `storageLayout` as shown
in the [Linux quickstart](OPERATIONS.md#quickstart-from-the-checkout).
Copy the example settings to an owner-controlled path and supply an archive
provider through `BASE_RPC_URL` when running historical fork tests. Run
`preflight` before starting observation. Preserve `data/` and use the same
data directory across restarts so deduplication and rechecks can resume.
Use one service process at a time and treat an interrupted observation as
missing coverage.

For a periodic Linux installation, a systemd oneshot service can invoke
`/usr/bin/node /srv/flashscan/bin/flashscan.mjs scan --config /etc/flashscan/config.json`
with `WorkingDirectory=/srv/flashscan` and
`EnvironmentFile=/etc/flashscan/rpc.env`. Use the owner's actual install and
Node paths, restrict access to the environment file, and use a systemd timer to
start that same service after boot and periodically thereafter. On restart,
systemd starts another bounded invocation and the journal retains prior
observations. Review observations with the `report` command and keep any
server charges separate from the per-request RPC pricing. Passing tests
establishes no profitability.
