# Episode 003: starting-revision Base production smoke

**Observation date:** 2026-12-10 UTC, approximately 11:06–11:11. **Chain:** Base mainnet, 8453. **Tested Git commit:** `9668de7b6d94ed09462a2d2c8b33e5964512a5ac`. This bundle measures that revision only. No pending peer change was present. No transaction was signed, sent or deployed on Base. The tests marked as offline use fixtures and are separate from public-chain observations.

## Scope and provenance

The saved [config](config.json) retains the example's four-pool registry, WETH loan sizes of 0.1/0.5/1, 0.001 WETH minimum net margin, 20% gas and 25% L1 fee safety margins, 1,000,000 wei/gas fixed priority fee, 30-second snapshot age and recheck offsets 1/3/10. Only `dataDirectory` was relocated and `maxRequestsPerRun` was reduced from 1200 to 250. `rpcUsdPerRequest` is null, so RPC spend is **unpriced**, not zero. The config stores the documented public fallback `https://mainnet.base.org`, which [captured chain evidence](../../chain.json) identifies as Base's public read RPC. The actual live runs selected the task-authorized read-only Base provider through an environment variable; its private URL is absent from the bundle. This provider was reached through the machine's HTTP proxy with `NODE_USE_ENV_PROXY=1`.

The normal CLI rejects that provider's non-loopback HTTP URL at [src/settings.mjs:47](../../../src/settings.mjs). Two normal CLI attempts returned exit 2 with `rpcUrl: HTTP is allowed only on loopback`. A temporary loopback relay was attempted, but sandbox policy blocked access to `127.0.0.1`; an escalation request was rejected before the command could run. For live checks, [authorized-cli.mjs](authorized-cli.mjs) calls the **unmodified** production `main()`, `loadSettings()`, RPC client, preflight, scan, store and report. It selects the authorized URL after settings validation using the CLI's module injection seam, and observes each returned `latest` header in [heads.jsonl](heads.jsonl) without changing the response. This is an instrumented production-source run, not the shipped CLI entrypoint or a fix for its URL policy. No quote, cost, route or journal record is fabricated or replaced.

The pinned registry and deployment facts come from [evidence/](../../) and [evidence/abi/](../../abi/). Public source endpoints in those captured files include [Base's RPC connection guide](https://docs.base.org/base-chain/quickstart/connecting-to-base), [Uniswap V3 Base deployments](https://developers.uniswap.org/contracts/v3/reference/deployments/base-deployments), [Aerodrome Slipstream documentation](https://aerodrome.finance/docs), [Morpho Blue addresses](https://docs.morpho.org/developers/contracts/addresses/) and [Base token references](https://docs.base.org/specifications/reference/base-contracts). The run made no new claim of independently verifying those sites. The live preflight did verify the shipped registry at its Base snapshot.

Source bytes at test time (SHA-256):

| Source | SHA-256 |
| --- | --- |
| `src/cli.mjs` | `35e888e8505d00e5ce3b3b38742809aab523181662b1c06ef05bd3d682c3586a` |
| `src/scan.mjs` | `36ded19f862bae17a99339172ff7757d40970d1668f2e130b1738b6fda69ddee` |
| `src/settings.mjs` | `1dd663e013b128f8efdbcdb4e1eafefacfd09044f040aa15bd5e327bd9502123` |
| `src/fork/index.mjs` | `c07d7742899c65e7b8b88638a76af92c09fc2006151ed03701e737f7b96a7928` |
| `contracts/src/FlashArb.sol` | `bf258863f414ce5bc8ebb67f0a5225c1f9772a3cbf66e4b97ed5a8524b743a8b` |
| `contracts/test/BaseFork.t.sol` | `a69563f08fad07d1be6c187d4d5c9d7008e9282a080f4a97edce660b4d0d3425` |
| `src/registry/base.json` | `bafad562ecac1355f2ae8d50ba3a2816b45dc3e279f7cc7634074f0e2a7bd826` |

## Command and coverage record

Every command below ran from the checkout root. The live commands used `NODE_USE_ENV_PROXY=1` and an exported `FLASHSCAN_SMOKE_RPC_URL` selecting the authorized Base endpoint. `logs/<label>.json` contains UTC start/end, exact command arguments and exit; `logs/<label>.log` contains bounded output. The URL was never passed as a positional argument or saved to a log.

| Label / command | Exit | Observation |
| --- | ---: | --- |
| `preflight-authorized`: normal `node bin/flashscan.mjs preflight --config evidence/smoke/episode-003/config.json` with authorized HTTP URL | 2 | Settings refused HTTP outside loopback; no journal entry. |
| `scan-1`, `scan-2`: normal `node bin/flashscan.mjs scan --config evidence/smoke/episode-003/config.json --once` with authorized HTTP URL | 2 each | Same settings refusal; no RPC reads or journal entries. |
| `production-preflight`: `node evidence/smoke/episode-003/authorized-cli.mjs preflight --config evidence/smoke/episode-003/config.json` | 0 | Ready, 49 checks: 48 `ok`, `executionCost` unavailable. 18 RPC attempts. Pinned block below. |
| `production-scan-1`: instrumented `authorized-cli.mjs scan --config evidence/smoke/episode-003/config.json --once` | 1 | Exploratory attempt before header sidecar; 33 RPC attempts, then run ID conflict. No quote stored. |
| `production-scan-A/B/C`: same instrumented scan, sequential | 1 each | Three distinct observed heads below. Each used 33 RPC attempts and failed while appending the first record due to run ID conflict. No quote stored. |
| `report`: `node bin/flashscan.mjs report --config evidence/smoke/episode-003/config.json --csv evidence/smoke/episode-003/report.csv` | 0 | Initial empty-journal report, before live preflight. A prior attempt with the same label returned 1 because an interrupted sandbox process left a stale writer lock; its log was overwritten by this retry. No journal record was written by that attempt. |
| `report-final`: same report command | 0 | 0 stored quotes, 0 rechecks, 0 fork simulations, 0 realized trades. [CSV](report.csv) has the header and `realized_live` zero row. The report sees six earlier run records; its own record was appended afterward, giving seven in the final journal. |
| `archive-smoke`: `node test/fork/smoke.mjs` | 0 | Independent read-only archive dispatch at captured block 68,531,539; Morpho code size 15,623 and code hash matched captured evidence. Five RPC items. No swap or fork execution. |
| `node-test`: `npm test` | 1 | 249 passed, 21 failed, 1 skipped because `/tmp` was unavailable to temporary-directory tests. Failures trace to `test/store/store.test.mjs:13`, with callers including `test/report/report.test.mjs:143` and `test/scan/scan.test.mjs:232`. |
| `node-test-tmp`: `TMPDIR="$PWD/test/scratch/tmp" npm test` | 0 | 270 passed, 0 failed, 1 skipped (`test/fork/fork.test.mjs:108`, loopback opt-in). |
| `forge-build`: `forge build --offline --extra-output storageLayout` | 1 | Compiler 0.8.30 absent from Forge's offline cache. No source compile failure. |
| `forge-build-local`: `FOUNDRY_SOLC="$PWD/test/scratch/solc-0.8.30" forge build --offline --extra-output storageLayout` | 0 | Built with Solidity 0.8.30 native binary in scratch; downloaded binary SHA-256 matched Solidity's `linux-amd64/list.json` value `f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7`. Build/cache outputs are excluded. |
| `forge-test`: `FLASHSCAN_FORK=0 FOUNDRY_SOLC="$PWD/test/scratch/solc-0.8.30" forge test --offline` | 0 | 16 offline unit tests passed; the actual Base fork harness skipped by its opt-in. The mock losing-round-trip revert is **unit-test fixture behavior**, not a mainnet economic result. |
| `abi-morpho`: `node --test evidence/abi/morpho/verify.mjs` | 0 | Eight captured-evidence consistency tests passed; offline fixture validation. |

The attempted `node test/fork/smoke.mjs --anvil` was rejected **before launch** by the sandbox's loopback restriction; the escalation request returned `Rejected("approval request failed")`. It has no process exit code and no result. This is a tooling/permission limit, not an archive failure or repayment revert. The direct archive-dispatch command above succeeded. No `fork-test --quote-id` invocation was possible because no production quote ID was stored. Inventing an ID would not test a route.

### Observed heads

| Run | UTC header receipt | Base block | Hash | Outcome |
| --- | --- | ---: | --- | --- |
| preflight | 2026-12-10 11:09:26–30 | 68,552,956 | `0xbcd7c5424ead77635cc2f2f7b9fd682154ae691c2dc28a86d13658f46ceccd38` | 48 checks ok; execution cost incomplete |
| scan A | 2026-12-10 11:10:30.971 | 68,553,277 | `0x141d64149e2a5d1b61bf171a0357e552f4cad5ab9ce65cd112e715ce1f8ac796` | append failed |
| scan B | 2026-12-10 11:10:41.574 | 68,553,330 | `0x195fcc73b8e79d73b4633fa9ccfc603b24507fbf1cfebeff081946868f2f70a8` | append failed |
| scan C | 2026-12-10 11:10:52.718 | 68,553,385 | `0xe3aab48f1b69964c2409dca052b214b63c2d40e462ee7c23ea3ebc376ace690c` | append failed |

The three scan heads are actual responses to the scanner's `eth_getBlockByNumber("latest")`, captured by the sidecar. They are **not** quote or persistence observations. The journal's scan run records have `snapshot:null` because the exception occurred before `runScan()` returned; [heads.jsonl](heads.jsonl) preserves the head identity separately. The scanner reached its append loop after its canonicality check, but its evaluated rows were not persisted. No conclusion about their gross or net deltas can be drawn.

## Blocker and economic classification

The CLI creates the store's run ID at [src/cli.mjs:200](../../../src/cli.mjs) and [src/cli.mjs:207](../../../src/cli.mjs), then calls `runScan()` at [src/cli.mjs:234](../../../src/cli.mjs) without passing that ID. The scanner generates a different ID at [src/scan.mjs:275](../../../src/scan.mjs) and puts it into every quote/recheck at [src/scan.mjs:280](../../../src/scan.mjs). The first `ctx.append(row)` at [src/scan.mjs:410](../../../src/scan.mjs) is rejected by [src/cli.mjs:137](../../../src/cli.mjs). This starting-revision defect prevented stored quotes at every observed block. The smoke harness did not strip or rewrite the record ID.

The 49-check preflight reports live Morpho WETH liquidity of `87493690873003042123182` wei and checks the four registry pools, token decimals, contracts and fee oracles at its pinned block. Its one incomplete check is full execution costing, which requires a route-specific transaction envelope and gas measurement. No route-specific quote, execution gas, serialized transaction size, L1 data fee, operator fee total, net WETH estimate or qualifying opportunity survived into the journal. **Zero stored quotes is missing scan coverage here, not evidence that no opportunity existed.** There were zero delayed rechecks because the journal contains no qualified original quote; elapsed block offsets alone do not create persistence data. There were no fork-simulated results, no genuine repayment reverts, and no archive failure from the successful read-only smoke. `fork-test` remains unmeasured because an actual stored quote ID is required.

The journal contains 150 RPC attempts (18 preflight plus four scans at 33 each), all within the 250-per-run cap. Separate read-only checks used five archive items and four direct chain/header requests. The observed live work occupied under five minutes, below the 15-minute activity cap and 1,500-attempt cap. RPC unit cost and server cost were not supplied, so operating spend is unpriced. The CSV's realized live profit is exactly **zero** because no live trade occurred. No profitable sample, 7-day history or multi-day observation period was produced. Passing offline tests does not establish profitability.

## Reproduction

Use the checkout at the tested commit, Node 24, Forge/Anvil 1.9.0, and a read-only Base RPC. For the instrumented run, provide the RPC URL privately in `FLASHSCAN_SMOKE_RPC_URL`; do not commit it. The temporary task provider has expired, so a new provider is needed for fresh live results. Set `NODE_USE_ENV_PROXY=1` only when your Node runtime must use the environment HTTP proxy. The saved config points to the documented public fallback, which is best effort. Use the same journal directory sequentially, not from concurrent commands.

```sh
export FLASHSCAN_SMOKE_RPC_URL="$BASE_RPC_URL"
export NODE_USE_ENV_PROXY=1
node evidence/smoke/episode-003/authorized-cli.mjs preflight --config evidence/smoke/episode-003/config.json
node evidence/smoke/episode-003/authorized-cli.mjs scan --config evidence/smoke/episode-003/config.json --once
node evidence/smoke/episode-003/authorized-cli.mjs scan --config evidence/smoke/episode-003/config.json --once
node evidence/smoke/episode-003/authorized-cli.mjs scan --config evidence/smoke/episode-003/config.json --once
node bin/flashscan.mjs report --config evidence/smoke/episode-003/config.json --csv evidence/smoke/episode-003/report.csv
```

The normal CLI HTTP rejection is reproduced by supplying the same non-loopback HTTP Base URL as `BASE_RPC_URL` to `node bin/flashscan.mjs preflight --config evidence/smoke/episode-003/config.json`. A normal HTTPS Base provider passes this URL policy, but the run ID conflict remains at the tested commit. After a later source fix produces a real quote ID, the intended reproduction is `node bin/flashscan.mjs fork-test --config evidence/smoke/episode-003/config.json --quote-id "$QUOTE_ID"` on an archive provider with local loopback permitted. No value for `QUOTE_ID` exists in this bundle.

For offline checks, create writable scratch temp space and use a verified Solidity 0.8.30 native binary. `npm test`, `forge build --offline --extra-output storageLayout`, `FLASHSCAN_FORK=0 forge test --offline` and `node --test evidence/abi/morpho/verify.mjs` are the checked commands; the log table above records the required `TMPDIR` and `FOUNDRY_SOLC` environment overrides on this machine. Generated build and cache files are excluded from this bundle.
