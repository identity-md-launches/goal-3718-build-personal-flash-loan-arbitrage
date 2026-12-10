# Base flashscan production smoke, episode 004

Tested trunk commit `8d35abf9bbb9678bc09376be5a31d89fb0849b6c` on **2026-12-10 UTC**. The shipped `bin/flashscan.mjs` persisted **24 two-leg quotes**, all gross-negative, across two distinct Base mainnet heads. There were **0 qualifying quotes**, **0 eligible delayed rechecks** and **0 rechecks recorded**. One persisted quote was tested twice on a keyless local fork, yielding **1 unavailable attempt**, **1 observed execution revert** and **0 repayments**. **Realized live profit was 0 WETH**. No mainnet transaction was signed, deployed or submitted.

This evidence applies to the starting revision. Same-wave changes need another smoke after merge. No tracked source or build configuration changed in this item. [SOURCES.sha256](SOURCES.sha256) binds the tested CLI, scanner, registry, contract, harness, tests, configuration and committed deployment evidence to their source bytes. [MANIFEST.sha256](MANIFEST.sha256) covers the evidence bundle.

## Live coverage

The [scoped config](config.json) retained the [verified four-pool registry](../../../src/registry/base.json), 0.1/0.5/1 WETH sizes, 0.001 WETH minimum net margin, 20% gas and 25% L1 fee margins, 1,000,000 wei/gas fixed tip, 30-second snapshot age and offsets 1/3/10. The invocation limit was reduced to 150 RPC items and the journal moved inside this episode. The shipped CLI used the item-specified public HTTPS read endpoint with the environment override unset and Node proxy support enabled. Deployment and ABI references come from the [committed evidence](../../). [Base RPC](https://mainnet.base.org).

| Command | Base block | Block UTC | Block hash | RPC attempts |
| --- | ---: | --- | --- | ---: |
| Preflight | 68,559,572 | 11:31:30Z | `0x70783e68cb3c706a620ee7cbc620a02e6c82c8d71fa3d90fcf348fea29d9af57` | 18 |
| Scan 1 | 68,559,640 | 11:31:43Z | `0x0eb7ec5dad8145c065d2224a43d84288b48e778c2283219c53670c8b5eb1f66e` | 32 |
| Scan 2 | 68,559,689 | 11:31:53Z | `0x38aab38e731a0fd3f3228f31c5859c92e97ee5d8547e07ab88aad0dd3d85baed` | 32 |
| First fork attempt | 68,559,640 | 11:31:43Z | Same pinned hash as scan 1 | 11 |
| Fork retry | 68,559,640 | 11:31:43Z | Same pinned hash as scan 1 | 113 |
| Three report runs | — | — | — | 0 |

**206 actual public RPC attempts**, counted as dispatched JSON-RPC items including batch members and retries by [client.mjs:212](../../../src/rpc/client.mjs#L212) and recorded in the [run journal](journal/run-2026-12-10.jsonl). The window was 11:31:29.694Z to 11:33:10.784Z, under two minutes. RPC and server spend are unpriced. The configured RPC unit price is null.

Preflight was ready with 48 checks OK and one unavailable check for full execution costing. It checked the token contracts and decimals, factories, quoter bindings, all four pools and fee-oracle paths. Morpho WETH liquidity was `87493717590851912646077` wei at preflight. The zero flash-loan fee is supported by the committed Morpho source, with principal due. [Preflight JSONL](journal/preflight-2026-12-10.jsonl), [Morpho evidence](../../morpho.json).

Each scan completed 12 two-leg quotes across four ordered routes and three sizes. Both quoter outputs were recorded. The scanner uses the first leg's actual quoted token output as the second leg's input, so the gross round-trip delta already reflects quoted swap fees and price impact. The gross ranges were −4,392,665,826,361,326 to −173,766,991,343,709 wei at the first scan and −4,344,921,395,051,903 to −178,548,513,622,947 wei at the second. All 24 stopped at the nonpositive-gross gate before execution costing, leaving cost and net values null. [Quote JSONL](journal/quote-2026-12-10.jsonl), [scan.mjs:150](../../../src/scan.mjs#L150), [scan.mjs:176](../../../src/scan.mjs#L176), [scan.mjs:187](../../../src/scan.mjs#L187).

Delayed checks start from a qualifying stored quote with an outstanding offset. The starting revision requires a complete cost estimate and a positive net delta meeting the configured margin to qualify. The 49-block gap between scan heads established new quote coverage. There was no eligible origin for a persistence observation. The [production CSV](report.csv) includes qualifying alternatives, delayed rechecks, fork outcomes and realized live profit. With zero qualifying alternatives and rechecks, all 24 raw quotes are in JSONL and the JSON report. No opportunities were summed as income. [scan.mjs:231](../../../src/scan.mjs#L231), [scan.mjs:277](../../../src/scan.mjs#L277), [report.mjs:221](../../../src/report.mjs#L221).

## Pinned fork and costing limits

Selected quote `ea2079209f96d93f9bfc7e2df7c6ae88f502720f31b1665a9ae26dd0c499a2ef` at block 68,559,640, 0.1 WETH through Uniswap V3 WETH/USDC then Slipstream USDC/WETH. The unmodified CLI used its existing Anvil archive bridge and Forge harness. Run 1 reached the child Forge process but could not load Solidity 0.8.30 offline. The launcher forwards PATH and HOME plus explicitly provided child variables, which drops the parent's `FOUNDRY_SOLC`. Run 2 used a PATH shim to pass the verified compiler and scratch output/cache directories to real Forge. The shim forwards the original test arguments and changes neither validation nor RPC responses. [process.mjs:33](../../../src/fork/process.mjs#L33), [fork/index.mjs:140](../../../src/fork/index.mjs#L140), [fork/index.mjs:160](../../../src/fork/index.mjs#L160), [compiler shim](forge-with-pinned-solc.sh).

On retry the real second swap returned **99,688,491,102,269,198 wei**, matching the quoter output for this route and size. The harness required **100,000,000,000,000,000 wei** to cover principal. The executor raised `MinimumOutput` on leg 2, before repayment. The harness caught and recorded the revert, so the CLI exit was 0 and its run status was partial. The first attempt had exit 1 and status unavailable. Both records have null post-repayment balance and execution gas. This retry obtained the pinned state it needed and executed the losing route in the local fork. The offline suite's harness skip is a separate result. [Fork JSONL](journal/fork_simulated-2026-12-10.jsonl), [fork/result.mjs:67](../../../src/fork/result.mjs#L67), [FlashArb.sol:163](../../../contracts/src/FlashArb.sol#L163), [BaseFork.t.sol:219](../../../contracts/test/BaseFork.t.sol#L219), [cli.mjs:280](../../../src/cli.mjs#L280).

Full costing and general quote/execution parity remain unverified.

- The cost path serializes an **unsigned** EIP-1559 envelope for the oracle and records that byte count. The execution provider separately records a byte count with placeholder signature fields. The configured percentage margin does not establish that the two representations model the same charge. There is no actual L1, operator-fee, gas, or serialized-transaction observation for these routes. Quoter gas figures are per-leg diagnostics. The offline fixture's 200,001 gas and Forge unit-test gas are synthetic or unit-test results. [cost.mjs:22](../../../src/cost.mjs#L22), [cost.mjs:106](../../../src/cost.mjs#L106), [cost.mjs:131](../../../src/cost.mjs#L131), [execution.mjs:458](../../../src/execution.mjs#L458), [rpc-fixture.mjs:153](../../../test/integration/rpc-fixture.mjs#L153).
- Scan execution uses quoted first output as a minimum and principal plus configured margin as the final minimum. It checks a successful return against that margin, without reconciling the measured after-repayment WETH with the second quoter's output. Qualification still uses quote-derived gross minus estimated cost. The separate fork-test uses the greater of quoted final output and principal as its final minimum. The observed match on one reverting route does not establish payout parity on positive routes. [execution.mjs:392](../../../src/execution.mjs#L392), [execution.mjs:438](../../../src/execution.mjs#L438), [scan.mjs:237](../../../src/scan.mjs#L237), [fork/result.mjs:67](../../../src/fork/result.mjs#L67).

## Commands and outcomes

Each [log pair](logs/) records a command with UTC start and end where available, its exit and captured output. Workspace paths and the inherited PATH were normalized in the copies. The CLI's raw public-chain JSONL and final CSV are preserved.

| Label | Outcome |
| --- | --- |
| `preflight` | Exit 0. Registry and chain checks passed, full costing unavailable. |
| `scan-1`, `scan-2` | Exit 0 each. 12 persisted quotes per head. |
| `report`, `report-final`, `report-complete` | Exit 0 each. Reports before fork, after unavailable attempt and after observed revert. `report.csv` is the final export. |
| `fork` | Exit 1. Pinned compiler unavailable to child Forge. |
| `fork-pinned-solc` | Exit 0. Local on-chain-data round trip reverted at the leg 2 principal floor. |
| `npm-test` | Exit 1. 280 passed, 3 failed, 1 skipped. |
| `bridge` | First opt-in invocation captured 6 fixture passes before losing its process exit status. The execution tool reported a loopback policy block on session retrieval. |
| `bridge-bounded` | Exit 0. 13 fixture passes, zero failed or skipped. Includes the opt-in managed loopback fixture. |
| `forge-build`, `forge-test` | Exit 1 each. Offline compiler 0.8.30 missing, before compilation. Compiler version is pinned at [foundry.toml:5](../../../foundry.toml#L5). |
| `solc-download`, `solc-sha` | Exit 0 each. Downloaded the pinned native compiler to scratch and checked its SHA-256. |
| `forge-build-solc` | Exit 0. 23 files compiled and storage layouts emitted to scratch. Forge lint warnings and their source lines are retained in the log. |
| `forge-test-solc` | Exit 0. 17 offline tests passed, 0 failed, 1 harness skip at [BaseFork.t.sol:177](../../../contracts/test/BaseFork.t.sol#L177). |

The three Node failures are all from the offline wire fixture. The lifecycle assertion expected two qualifying quotes and got zero at [wire.test.mjs:69](../../../test/integration/wire.test.mjs#L69). The grouping assertion expected at least two and got fewer at [wire.test.mjs:167](../../../test/integration/wire.test.mjs#L167). The shared-cap test expected four and got zero at [wire.test.mjs:182](../../../test/integration/wire.test.mjs#L182). The fixture returns a fixed header and a minimal setup receipt, and its request switch has no `evm_mine` case. The current execution provider explicitly mines and verifies the next setup block and receipt identity. The fixture therefore cannot exercise that path as configured. The normal test run skipped the loopback test by its opt-in at [fork.test.mjs:126](../../../test/fork/fork.test.mjs#L126). [rpc-fixture.mjs:130](../../../test/integration/rpc-fixture.mjs#L130), [rpc-fixture.mjs:148](../../../test/integration/rpc-fixture.mjs#L148), [execution.mjs:346](../../../src/execution.mjs#L346).

## Reproduce

Use Node 24.21.0, npm 11.19.0 and Forge/Anvil 1.9.0. Run from the repository root at the tested revision with this evidence directory available. Keep the captured journal intact. For a fresh observation, copy the config and point its `dataDirectory` to an empty directory. New heads will generate new IDs. These commands use the captured quote and journal for historical replay and preserve subsequent writes in scratch.

```sh
d=evidence/smoke/episode-004
mkdir -p test/scratch/tmp test/scratch/episode-004-tools test/scratch/episode-004-replay
cp "$d"/journal/*.jsonl test/scratch/episode-004-replay/
node -e 'const fs=require("fs"); const c=JSON.parse(fs.readFileSync(process.argv[1])); c.dataDirectory="test/scratch/episode-004-replay"; fs.writeFileSync("test/scratch/episode-004-replay.json",JSON.stringify(c))' "$d/config.json"
cfg=test/scratch/episode-004-replay.json
quote=ea2079209f96d93f9bfc7e2df7c6ae88f502720f31b1665a9ae26dd0c499a2ef

timeout 90s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs preflight --config "$cfg"
timeout 90s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs scan --config "$cfg" --once
timeout 90s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs scan --config "$cfg" --once
timeout 30s env -u BASE_RPC_URL node bin/flashscan.mjs report --config "$cfg" --csv test/scratch/episode-004-report.csv

env TMPDIR="$PWD/test/scratch/tmp" npm test
env TMPDIR="$PWD/test/scratch/tmp" node --test test/integration/wire.test.mjs
timeout 75s env -u NODE_USE_ENV_PROXY TMPDIR="$PWD/test/scratch/tmp" FLASHSCAN_TEST_LOOPBACK=1 node --test test/fork/fork.test.mjs

forge build --offline --extra-output storageLayout
FLASHSCAN_FORK=0 forge test --offline
curl --fail --silent --show-error --location --max-time 40 --output test/scratch/solc-0.8.30 'https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/solc-linux-amd64-v0.8.30+commit.73712a01'
printf '%s  %s\n' f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7 test/scratch/solc-0.8.30 | sha256sum -c -
chmod +x test/scratch/solc-0.8.30
FOUNDRY_SOLC=test/scratch/solc-0.8.30 forge build --offline --extra-output storageLayout --out test/scratch/out --cache-path test/scratch/cache
FLASHSCAN_FORK=0 FOUNDRY_SOLC=test/scratch/solc-0.8.30 forge test --offline --out test/scratch/out --cache-path test/scratch/cache

# Reproduces the child compiler lookup failure when the offline Forge cache lacks 0.8.30.
timeout 195s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 FOUNDRY_SOLC=test/scratch/solc-0.8.30 node bin/flashscan.mjs fork-test --config "$cfg" --quote-id "$quote"

# The replay needs local loopback and upstream state reads at the original pinned block.
install -m 755 "$d/forge-with-pinned-solc.sh" test/scratch/episode-004-tools/forge
timeout 195s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 PATH="$PWD/test/scratch/episode-004-tools:$PATH" node bin/flashscan.mjs fork-test --config "$cfg" --quote-id "$quote"
timeout 30s env -u BASE_RPC_URL node bin/flashscan.mjs report --config "$cfg" --csv test/scratch/episode-004-report.csv

sha256sum -c "$d/SOURCES.sha256"
(cd "$d" && sha256sum -c MANIFEST.sha256)
```

The capture spans two quote heads and one historical route simulation. It contains no multi-day observation history, successful repayment, or live profit measurement beyond zero live trades.

Run `node evidence/smoke/episode-004/verify-capture.mjs` to check the saved counts, snapshot identities, route and size coverage, quote arithmetic, fork linkage, RPC totals and CSV zero-live row offline.
