# Base flashscan smoke, episode 005

Tested unmodified trunk `02e6633537a5de0c69f7bb08ce217a93210dac0d` on **2026-12-10 UTC**. Three `scan --once` runs yielded **36 gross-negative sized quotes, 0 qualifying quotes and 0 delayed rechecks**. A keyless local Anvil fork replayed one stored quote and reverted on the second swap's output floor. Realized mainnet profit was **0 WETH from 0 trades**. No public transaction was signed, submitted or deployed.

The [sanitized config](config.json) uses the committed [four-pool registry](../../../src/registry/base.json) and the [deployment and ABI evidence](../../). Its sizes are 0.1, 0.5 and 1 WETH, with a 0.001 WETH minimum net margin. The configured priority fee is 1,000,000 wei/gas, gas margin 20%, L1 fee margin 25%, maximum snapshot age 30 seconds, and recheck offsets 1/3/10 blocks. The public RPC limit is 4 requests/s, concurrency 2, up to 3 attempts per request and 150 dispatched items per invocation. CLI runs used the [Base public endpoint](https://mainnet.base.org) except one explicitly labeled preflight recovery on [PublicNode](https://base.publicnode.com/).

## Public-chain observations

| Run | Block | Block UTC | Block hash | RPC attempts |
| --- | ---: | --- | --- | ---: |
| Preflight | 68566006 | 11:52:56Z | `0x3ba24097678258a1dc0dee87a2722ecaa794fe458949d619725c516ce302b636` | 18 |
| Scan 1 | 68566024 | 11:53:00Z | `0xffee69621a9ee69c369d8eb7cdc9377a38f807132ac57eae8749e542d9d848a0` | 32 |
| Scan 2 | 68566100 | 11:53:15Z | `0x704c0964aa2a6cb766f791e8ff01c47fdbc607716f493721c4aa24b9e2cc2e9b` | 32 |
| Scan 3 | 68566176 | 11:53:30Z | `0x7c9cf378eaf881d390ec35a5548a0a4ee62f233a6d3d2cc30c62e6383e437599` | 32 |
| Preflight retry | 68566300 | 11:53:55Z | `0x5eda55f4274d34d87a388cbd0a4a52d4a8b4cc1cea7be35785e6e1302cb0cc08` | 18 |
| Preflight on PublicNode | 68566409 | 11:54:17Z | `0x8be9282ecc82c8a4683941f3527a0b914660f5a4ee769ae17f23268d1dd9e331` | 18 |
| Fork | 68566024 | 11:53:00Z | Same pin as scan 1 | 113 |
| Two report runs | — | — | — | 0 |

Both Base-endpoint preflights returned `ready: false`, with 46 OK checks and three unavailable. The exact errors for the WETH and USDC code reads were each `RPC provider rejected the request`. The execution cost check reported `Full transaction gas and serialized envelope must come from the execution inputs provider; quotes alone are incomplete.` The PublicNode recovery used the same config with an RPC URL override and a later block. It returned `ready: true`, with 48 OK checks and execution costing still unavailable. All three preflights recorded Morpho WETH liquidity of 87482919936032367912042 wei. The zero flash-loan fee was taken from the committed source evidence. [Preflight evidence](journal/preflight-2026-12-10.jsonl), [code checks](../../../src/preflight.mjs#L112), [Morpho evidence](../../morpho.json).

| Scan | Quotes | Gross delta range (wei) | Qualified | Complete costs | Delayed rechecks |
| --- | ---: | --- | ---: | ---: | ---: |
| 1 | 12 | −4013197146785030 to −229211802735368 | 0 | 0 | 0 |
| 2 | 12 | −4160470597238461 to −229399039735031 | 0 | 0 | 0 |
| 3 | 12 | −4260660251739773 to −229399039735031 | 0 | 0 | 0 |

Each scan covered four ordered routes at three sizes. Each second-leg quote used the first leg's quoted output as input. The gross delta already incorporates the price impact and fees in those outputs. All 36 rows record `Gross WETH delta is nonpositive`, the early exit before execution costing. The journal therefore has null cost and net for every quote, with no per-component missing list generated and no observed full gas, transaction size, L1 data fee or applicable operator fee for these routes. The base-fee field was 5,000,000 wei/gas at all three scanned heads. The fixed tip and safety margins were configuration assumptions. Quoter gas is a per-leg diagnostic. [Quote evidence](journal/quote-2026-12-10.jsonl), [scanner costing gate](../../../src/scan.mjs#L176), [cost envelope and fee calculations](../../../src/cost.mjs#L131).

The scans started roughly 15 seconds apart and advanced 76 blocks twice. A delayed recheck needs a qualifying stored origin with a pending offset. No origin was eligible. The CSV contains 36 loss rows, one fork outcome and one zero-live row, with zero selected alternatives and no summed opportunity income. The CLI journal counts **263 public RPC items** including batch members and retries. All were unpriced because `rpcUsdPerRequest` is null. Server spend was unmeasured and is separate from trade estimates. [Recheck scheduler](../../../src/scan.mjs#L294), [run journal](journal/run-2026-12-10.jsonl), [CSV](report.csv).

## Pinned local fork

Quote `9d4d0d32c7ac794592ae59e32f61ec3aadd7242801a30b8ce9871a1ce3cdb01b` borrowed 100000000000000000 wei in the local simulation, through Uniswap V3 WETH/USDC pool `0x6c561b446416e1a00e8e93e221854d6ea4171372` then Slipstream USDC/WETH pool `0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59`. The first quoter returned 146678157 native USDC units. The CLI's pinned local fork obtained the required historical state from the public Base HTTPS endpoint. This establishes access to historical state at this pin.

The harness decoded `Swap leg 2 returned 99644303600232458 below minimum 101000000000000000`. The output matched the second quoter and was 355696399767542 wei below principal. The floor was principal plus the configured 0.001 WETH. The fresh local executor started at zero WETH. The harness caught the revert, so the CLI returned exit 0 and journaled run status `partial` and fork status `reverted`. Post-repayment balance and full gas are null because the call reverted before repayment and the CLI's receipt-based gas measurement runs only after a successful harness repayment. No pool, token or lender balance was altered by a cheatcode, override or mock. The real local transfers inside the reverting call rolled back. [Fork JSONL](journal/fork_simulated-2026-12-10.jsonl), [output floor](../../../src/fork/result.mjs#L62), [executor](../../../contracts/src/FlashArb.sol#L163), [harness](../../../contracts/test/BaseFork.t.sol#L219), [gas measurement gate](../../../src/fork/index.mjs#L182).

The smoke supports pinned sized quoting at three observed heads and quote-to-swap agreement for the final output of one losing route. Successful repayment, full transaction gas, complete costing, positive-quote persistence and general quote/execution parity remain unobserved. Coverage is a single short UTC window. Offline fixtures and their costs are test data.

## Commands and findings

Every command has a UTC start, UTC end, exit and captured output in [logs](logs/). The command logs normalize repository paths and the fork launcher's inherited PATH. Node 22.23.5, npm 10.9.9 and Forge/Anvil 1.9.0 were used.

| Logged command | Exit and result |
| --- | --- |
| `npm test` | 1. 312 tests, 310 passed, 1 failed, 1 skipped. |
| `node --test test/integration/wire.test.mjs` | 1. 8 tests, 7 passed, same 1 failure. |
| `forge build --offline --extra-output storageLayout` | 0. 23 files compiled, storage layout enabled. Lint warnings retained in log. |
| `FLASHSCAN_FORK=0 forge test --offline` | 0. 17 passed, 0 failed, 1 pinned fork test skipped. |
| `solc-index`, `solc-download`, `solc-sha`, `solc-verify`, `tool-versions` | 0 each. Official compiler fetched, SHA-256 matched the official list, and version confirmed. |
| `forge-build-verified`, `forge-test-verified` | 0 each. Repeated offline build and tests using verified binary in a separate scratch cache. 23 files and the same 17/0/1 test counts. |
| `preflight`, `preflight-retry`, `preflight-publicnode` | 1, 1, 0. Default endpoint code reads rejected twice. PublicNode recovered readiness. |
| `scan-1`, `scan-2`, `scan-3` | 0 each. 12 quotes, 0 qualifying and 0 rechecks each. |
| `fork` | 0, one observed leg 2 revert. Verified compiler via PATH shim from the first attempt. |
| `report`, `report-final` | 0 each. 38 data rows each. Final run includes the PublicNode recovery attempts. |

The unresolved offline failure is `The input did not match the regular expression /,incomplete\r?\n/.` The lifecycle fixture still looks for a terminal status at [wire.test.mjs:153](../../../test/integration/wire.test.mjs#L153), while the CSV populates additional columns after status at [report.mjs:376](../../../src/report.mjs#L376). The actual synthetic CSV includes the incomplete and orphaned outcomes as interior fields. The assertion at line 153 stops the test before its subsequent CSV assertions. Reproduce with the focused command below. The opt-in Node test skip and the offline Forge fork skip are separate from this failure. [npm output](logs/npm-test.log), [focused output](logs/wire-test.log).

The default-endpoint preflight rejection remains reproducible with the Base-endpoint command below, subject to provider behavior at the new head. The CLI reports failure at the pinned code check and does not expose a more specific provider cause in the capture. That failure is distinct from the expected full-cost unavailability at [preflight.mjs:150](../../../src/preflight.mjs#L150).

## Reproduce

Run at the tested commit from the repository root. Copy the config and journal into scratch to preserve the captured evidence. The first block sequence below replays the exact captured quote. For new observation heads, use an otherwise identical config with an empty data directory and make three scans spaced by eight seconds. The preflight provider override was used only for the alternate preflight.

```bash
d=evidence/smoke/episode-005
s=test/scratch/episode-005
mkdir -p "$s/tmp" "$s/replay" "$s/tools"
cp "$d"/journal/*.jsonl "$s/replay/"
jq --arg dir "$s/replay" '.dataDirectory=$dir' "$d/config.json" > "$s/replay.json"
cfg=$s/replay.json
quote=9d4d0d32c7ac794592ae59e32f61ec3aadd7242801a30b8ce9871a1ce3cdb01b

env TMPDIR="$s/tmp" npm test
env TMPDIR="$s/tmp" node --test test/integration/wire.test.mjs
FOUNDRY_OUT="$s/out" FOUNDRY_CACHE_PATH="$s/cache" forge build --offline --extra-output storageLayout
FLASHSCAN_FORK=0 FOUNDRY_OUT="$s/out" FOUNDRY_CACHE_PATH="$s/cache" forge test --offline

file=solc-linux-amd64-v0.8.30+commit.73712a01
digest=f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7
curl -fsSL --max-time 40 -o "$s/solc-list.json" https://binaries.soliditylang.org/linux-amd64/list.json
jq -e --arg path "$file" --arg sha "0x$digest" '.builds[] | select(.path==$path and .sha256==$sha)' "$s/solc-list.json"
curl -fsSL --max-time 45 -o "$s/solc-0.8.30" "https://binaries.soliditylang.org/linux-amd64/$file"
printf '%s  %s\n' "$digest" "$s/solc-0.8.30" | sha256sum -c - && chmod +x "$s/solc-0.8.30"
forge build --offline --extra-output storageLayout --use "$s/solc-0.8.30" --out "$s/out-verified" --cache-path "$s/cache-verified"
FLASHSCAN_FORK=0 forge test --offline --use "$s/solc-0.8.30" --out "$s/out-verified" --cache-path "$s/cache-verified"

# Resolve the actual Forge executable before adding the shim to PATH.
sed "s|/usr/local/bin/forge|$(command -v forge)|" "$d/forge-with-pinned-solc.sh" > "$s/tools/forge"
chmod +x "$s/tools/forge"
timeout 195s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 PATH="$PWD/$s/tools:$PATH" node bin/flashscan.mjs fork-test --config "$cfg" --quote-id "$quote"
timeout 30s env -u BASE_RPC_URL node bin/flashscan.mjs report --config "$cfg" --csv "$s/replay.csv"

jq --arg dir "$s/fresh" '.dataDirectory=$dir' "$d/config.json" > "$s/fresh.json"
timeout 90s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs preflight --config "$s/fresh.json"
timeout 90s env BASE_RPC_URL=https://base-rpc.publicnode.com NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs preflight --config "$s/fresh.json"
for attempt in 1 2 3; do
  timeout 90s env -u BASE_RPC_URL NODE_USE_ENV_PROXY=1 node bin/flashscan.mjs scan --once --config "$s/fresh.json"
  if [ "$attempt" -lt 3 ]; then sleep 8; fi
done

sha256sum -c "$d/SOURCES.sha256"
(cd "$d" && sha256sum -c MANIFEST.sha256)
```

The downloaded compiler stayed in scratch. Forge already found a pinned compiler for the first offline build. On a clean offline cache, the explicit `--use` commands provision the required version. The fork shim supplies that same binary to the CLI's child Forge because the child environment does not forward the parent compiler override. It writes build products to scratch and forwards the original test arguments. [Compiler guidance](https://docs.soliditylang.org/en/latest/installing-solidity.html), [official digest list](https://binaries.soliditylang.org/linux-amd64/list.json), [child launch](../../../src/fork/process.mjs#L33), [shim](forge-with-pinned-solc.sh).

[SOURCES.sha256](SOURCES.sha256) binds the tracked input tree apart from historical smoke bundles. [MANIFEST.sha256](MANIFEST.sha256) covers each episode file except itself.
