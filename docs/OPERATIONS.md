# Running flashscan on Linux

## Quickstart from the checkout

Node **24.21.0** was used for the checks on trunk
`8d35abf9bbb9678bc09376be5a31d89fb0849b6c`. [.nvmrc](../.nvmrc)
names **24.24.0**, which still needs verification. Forge and Anvil
**1.9.0** were observed. Put the tools on PATH. The Node CLI uses built-ins,
and forge-std v1.9.7 is vendored. [Foundry release](https://github.com/foundry-rs/foundry/releases/tag/v1.9.0) ·
[Compiler settings](../foundry.toml) · [Vendoring record](../lib/README.md)

From the repository root, provision native Solidity **0.8.30** before
offline use. While connected, run `forge build --extra-output storageLayout`
to populate Forge's compiler cache. For an offline host, provision that
cache ahead of time, or install the native binary for the host architecture
after verifying it against the upstream release digest and export
`FOUNDRY_SOLC` with its absolute path for the build and any direct Forge
commands. For managed forks, ensure the compiler is available to the Forge
child in its normal cache. The unit test opt-in is disabled below.

```sh
node --version
forge --version
anvil --version
npm test
node --test evidence/abi/morpho/verify.mjs
forge build --offline --extra-output storageLayout
test -s out/FlashArb.sol/FlashArb.json
env -u BASE_RPC_URL FLASHSCAN_FORK=0 forge test --offline
```

Require the offline build to succeed before attempting execution costing.
Keep the default artifact path `out/FlashArb.sol/FlashArb.json` and rebuild
after changing source revisions. Confirm the artifact contains
`storageLayout` as well as ABI and bytecode. The scanner can still produce
quotes with incomplete costs when the artifact or simulation is
unavailable. [Artifact loader](../src/execution.mjs#L146) ·
[Costing limits](ECONOMICS.md#costs-in-integer-units)

For initial setup, copy the example into a private directory and use the same
file throughout.
Keep `rpcUrl` set to the public fallback. A nonempty `BASE_RPC_URL` overrides
it. To supply an endpoint without recording it in shell history or process
arguments, enter it at a Bash prompt with tracing disabled. For a public
fallback simply omit this step. The public endpoint is best effort and rate
limited. [Example settings](../config/config.example.json) ·
[Base connection guide](https://docs.base.org/base-chain/quickstart/connecting-to-base)

```bash
umask 077
mkdir -p data
cp config/config.example.json data/config.json
set +x
read -r -s -p 'Base read-only provider URL: ' BASE_RPC_URL
printf '\n'
export BASE_RPC_URL
```

Run preflight and inspect its readiness, lender and oracle checks before
starting observation. Every command uses the merged CLI, and the scan and
preflight need Base chain ID 8453 and a provider that supports canonical
block-hash reads. Report operates on local records.

```sh
node bin/flashscan.mjs preflight --config data/config.json
node bin/flashscan.mjs scan --config data/config.json --once
node bin/flashscan.mjs report --config data/config.json --csv data/summary.csv
```

Journal files live in `dataDirectory` as `<kind>-YYYY-MM-DD.jsonl`, split by
UTC day. Inspect `quote-*.jsonl` for a persisted quote's `id`. The CSV
includes report-selected alternatives, rechecks, fork outcomes and the zero
live summary. Use the JSONL for full quote and run diagnostics. Exit 0 covers
completed observations with zero qualifying routes. Exit 1 indicates a runtime
failure or unavailable requested fork. Exit 2 indicates usage or settings
errors. Keep one process writing to a journal directory at a time, including
manual preflight and fork runs. Preflight `ready: true` and exit 0 cover
readiness checks and may coexist with `executionCost: unavailable`. Exit 0
also covers partial scans and recorded fork reverts. Inspect status and
journal fields for cost completeness and repayment. [Preflight readiness](../src/preflight.mjs#L56) ·
[CLI outcomes](../src/cli.mjs#L229)

## Settings and units

All fields are required in the selected JSON file. Use decimal strings where
shown to preserve integer precision. Structural integers must fit JavaScript's
safe integer range. [Configuration contract](ARCHITECTURE.md#settings)

| Field | Example default | Meaning |
| --- | --- | --- |
| `rpcUrl` | `https://mainnet.base.org` | Read-only HTTP(S) endpoint. Use HTTPS except on loopback. |
| `requestsPerSecond` | `4` | Maximum upstream JSON-RPC items dispatched per second, including retries. |
| `maxConcurrentRequests` | `2` | Maximum simultaneous upstream requests. |
| `requestTimeoutMs` | `10000` | Milliseconds per attempt, including the response body. |
| `maxAttempts` | `3` | Total attempts per RPC item, including the first. |
| `retryBaseDelayMs`, `retryMaxDelayMs` | `250`, `4000` | Exponential retry backoff base and ceiling in milliseconds. |
| `maxRequestsPerRun` | `1200` | Upstream item budget per invocation, including retries and reads through the fork proxy. Batch items count individually. |
| `loanSizesWeth` | `["0.1","0.5","1"]` | Distinct positive WETH amounts, up to 18 fractional digits. |
| `minNetMarginWeth` | `"0.001"` | Nonnegative absolute WETH threshold per loan, up to 18 fractional digits. |
| `registryPath` | `src/registry/base.json` | Path to the Base registry JSON. |
| `dataDirectory` | `data` | Persistent journal directory and suggested location for CSV exports. |
| `recheckBlockOffsets` | `[1,3,10]` | Increasing positive counts of L2 blocks from the original quote. |
| `maxSnapshotAgeSeconds` | `30` | Maximum live snapshot age in seconds. Historical forks use canonicality checks at their explicit pin. |
| `gasSafetyMarginBps`, `l1FeeSafetyMarginBps` | `2000`, `2500` | Nonnegative integer markups in basis points (20% and 25% respectively). |
| `priorityFee` | `{"mode":"fixed","wei":"1000000"}` | Assumed tip in integer wei per unit of gas. |
| `rpcUsdPerRequest` | `null` | USD per upstream item as a decimal string with up to 9 fractional digits. Null means unpriced. |

## Reproduce a local fork result

Load a read-only Base archive URL using the Bash prompt above. The provider
must serve block headers and historical state for the quote's exact block.
A provider can pass live preflight and still lack that state. Set `QUOTE_ID`
to an actual journal quote ID from this data directory. Run with Forge and
Anvil on PATH and the pinned compiler available.

```sh
node bin/flashscan.mjs fork-test --config data/config.json --quote-id "$QUOTE_ID"
unset BASE_RPC_URL
```

Prefer the managed CLI. It reconstructs the two pools and amount at the
recorded height and hash using a registry file under `src/registry/`.
It runs on a loopback Anvil fork backed by bounded read-only upstream RPC
and checks the canonical hash before and after execution. The bridge
translates supported historical account and storage reads to EIP-1898
`{blockHash, requireCanonical: true}` and charges them against the same
upstream request budget as the CLI. Historical headers and state must both
be available, and local loopback must work. No private key is needed.
[Bridge policy](../src/fork/bridge.mjs#L63) ·
[Managed wrapper](../src/fork/index.mjs#L131)

Keep the same quote ID, block number, block hash and sanitized failure
when recording an unavailable result. Retry the exact command with a provider
that can serve that block. A local EVM revert is a distinct outcome.

For direct Forge reproduction, load the provider into `BASE_RPC_URL` as
above, then set the values below from that quote and its registry. Export them
before running the command. The direct harness uses Forge's local EVM. Use
the managed CLI for per-state-read hash pinning, shared request accounting,
and sanitized diagnostics. Direct Forge checks the pinned header, while
its lazy historical state reads go directly to the provider without the
managed bridge's canonical hash rewrite or request limits. Treat direct
Forge as a harness reproduction. Its test gas is distinct from full
transaction gas.

| Variable | Value |
| --- | --- |
| `FLASHSCAN_FORK_BLOCK_NUMBER`, `FLASHSCAN_FORK_BLOCK_HASH` | Decimal recorded Base height and recorded canonical hash. |
| `FLASHSCAN_FORK_FIRST_POOL`, `FLASHSCAN_FORK_SECOND_POOL` | Ordered addresses from the quote. |
| `FLASHSCAN_FORK_AMOUNT_WEI` | Recorded principal, decimal WETH wei. |
| `FLASHSCAN_FORK_MIN_FIRST_OUT`, `FLASHSCAN_FORK_MIN_FINAL_OUT` | Positive decimal minima in the intermediate token's raw units and WETH wei respectively. To match the managed harness, use the quoted first output and the greater of quoted final output and principal (verified zero loan fee). |
| `FLASHSCAN_FORK_REGISTRY_PATH` | Matching JSON registry under `src/registry/` so Forge has read access. |

```sh
FLASHSCAN_FORK=1 forge test --offline --no-storage-caching --match-path contracts/test/BaseFork.t.sol \
  --match-test '^testPinnedFlashLoanRoundTrip\(\)$' -vv
```

Keep direct Forge output private until checked for credentials. Use
`FLASHSCAN_FORK_RESULT` as the prefix for the harness result line. The CLI
writes the result as JSON without that prefix. [Harness contract and output
schema](ARCHITECTURE.md#local-fork-harness)

## Install the oneshot and timer

The examples assume a readable checkout at `/srv/flashscan`, pinned Node at
`/usr/bin/node`, `/usr/bin/flock` from util-linux and a dedicated system
account and group named `flashscan`. Substitute actual absolute paths in
the service if needed. Keep the checkout and Node outside home directories
masked by `ProtectHome`. With a service install, use absolute
`dataDirectory` **`/var/lib/flashscan`** in `/etc/flashscan/config.json`.
The service manager creates that private persistent state directory. Keep
the lock path in the same directory if you relocate it.

After installing the checkout and tools, provision the account and files once
(skip account creation if it already exists):

```sh
cd /srv/flashscan
sudo useradd --system --user-group --no-create-home flashscan
sudo install -d -m 0750 -o root -g flashscan /etc/flashscan
sudo install -d -m 0700 -o flashscan -g flashscan /var/lib/flashscan
sudo install -m 0640 -o root -g flashscan config/config.example.json /etc/flashscan/config.json
sudo install -m 0600 -o root -g root /dev/null /etc/flashscan/rpc.env
sudoedit /etc/flashscan/config.json /etc/flashscan/rpc.env
sudo install -m 0644 deploy/systemd/flashscan.service deploy/systemd/flashscan.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/flashscan.service /etc/systemd/system/flashscan.timer
```

Keep the provider value only in the root-readable `rpc.env`, as a systemd
environment-file assignment to `BASE_RPC_URL`. Leave the file empty to use
the example public URL. Keep credentials out of unit files, CLI arguments,
logs and any shared config. Avoid shell tracing or environment dumps. The
system manager reads the environment file and the service sees the value
only at runtime. Use the CLI's sanitized diagnostics for routine log review.

Run preflight manually before enabling the timer, from the checkout as the
service account, using the same config and provider. For a Bash admin shell
with the provider loaded via the hidden prompt above:

```sh
sudo --preserve-env=BASE_RPC_URL -u flashscan /usr/bin/flock -n /var/lib/flashscan/.writer.lock \
  /usr/bin/node bin/flashscan.mjs preflight --config /etc/flashscan/config.json
unset BASE_RPC_URL
sudo systemctl start flashscan.service
sudo journalctl -u flashscan.service --utc -n 50
```

That preflight assumes the local sudo policy allows preserving
`BASE_RPC_URL`. For the public fallback, omit `--preserve-env=BASE_RPC_URL`.
The service lock is advisory. Use the same lock for manual commands that use
the service journal. Never remove the lock file while a process may hold it.

To pause, stop the timer and then the service. Start a new observation and
resume the timer after maintenance. Run `daemon-reload` after changing unit
files. With the timer enabled, stopping it pauses scheduling until it is
started again or the host reboots. Use
`sudo systemctl disable --now flashscan.timer` to stop scheduling across boots.

```sh
sudo systemctl stop flashscan.timer
sudo systemctl stop flashscan.service
sudo systemctl start flashscan.service
sudo systemctl start flashscan.timer
sudo journalctl -u flashscan.service --utc --since today
```

For a deliberate restart of an active scan, run
`sudo systemctl restart flashscan.service`. Count the interrupted scan as
missing or partial coverage. Keep `/var/lib/flashscan` through upgrades and
restarts. For a consistent export, take the same lock while generating CSV
from the service journal, for example during a maintenance pause:

```sh
cd /srv/flashscan
sudo -u flashscan /usr/bin/flock -n /var/lib/flashscan/.writer.lock \
  /usr/bin/node bin/flashscan.mjs report --config /etc/flashscan/config.json \
  --csv /var/lib/flashscan/summary.csv
```

## Run the observation period

Choose and record a UTC start and stop time before enabling the timer. On
the owner server, confirm systemd journals are retained across the window
and reboot (`journalctl --list-boots` and `journalctl --disk-usage`); use
persistent journald storage or export logs before rotation if needed. Keep
the application's JSONL records in `/var/lib/flashscan` across restarts.

Set `END_UTC` to the chosen future UTC stop time in systemd calendar
format (for example, the format printed below). Verify its next elapse and
schedule a one-shot cutoff before enabling the observation timer. The
cutoff stops future scans and leaves an active scan to finish. Re-arm the
cutoff after a reboot because transient units are runtime state.

```sh
systemd-analyze calendar "$END_UTC"
sudo systemd-run --unit=flashscan-observation-stop --on-calendar="$END_UTC" \
  /usr/bin/systemctl disable --now flashscan.timer
date -u '+%Y-%m-%d %H:%M:%S UTC'
sudo systemctl enable --now flashscan.timer
systemctl list-timers flashscan.timer
```

At the planned end, confirm scheduling stopped and let the current scan
finish within the unit's five-minute timeout. The explicit disable below
also works when ending early. Check service state before export.
Set `START_UTC` and `END_UTC` to the recorded window boundaries using the
format printed by `date`. Run the locked CSV export above and retain the
JSON stdout as well as the raw JSONL. Save the unit log locally with
restricted permissions and review it for sensitive material before sharing.

```sh
sudo systemctl disable --now flashscan.timer
date -u '+%Y-%m-%d %H:%M:%S UTC'
systemctl show flashscan.service -p ActiveState -p Result -p ExecMainStatus
umask 077
sudo journalctl -u flashscan.timer -u flashscan.service --utc \
  --since "$START_UTC" --until "$END_UTC" > flashscan-observation.log
```

The example schedules once per minute. A slot while the oneshot is still
active starts no second scan and may generate no run record. A manual
command holding the writer lock can also cause a nonblocking `flock`
failure. `Persistent=false` leaves downtime slots unfilled. Compare
scheduled slots with service starts, timeouts, lock failures, and usable
scan snapshots. Record busy skips and downtime as coverage gaps. A
successful oneshot normally returns to inactive. Pending rechecks resume
from the retained journal and measure actual later observed blocks,
sometimes well past the target offset.

Retain the revision, effective redacted settings, UTC window, JSONL,
exported reports and log coverage. Use report `rpcAttempts`,
`rpcSpendNanoUsd` (sum of priced requests in nano-USD, or null when none
were priced), and `unpricedRunCount` (runs with RPC activity and unknown
pricing). Budget failed attempts and retries too. Record actual provider and
server charges separately; an unpriced run has unknown spend. See
[report accounting](../src/report.mjs#L170) and
[reading estimates and rechecks](ECONOMICS.md#what-the-journal-can-establish).
