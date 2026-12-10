# Running flashscan on Linux

## Quickstart from the checkout

Use Node **24.24.0** from [.nvmrc](../.nvmrc) and matching Forge and Anvil
binaries from **Foundry v1.9.0**, the release used for the documentation checks.
The repository pins Solidity **0.8.30**, targeting Cancun. Provision the native
compiler in Forge's version cache before going offline, or point
`FOUNDRY_SOLC` to the absolute path of an installed 0.8.30 binary. Put Node,
Forge and Anvil on your PATH. The Node code uses built-ins, and forge-std
v1.9.7 is checked in as ordinary files. [Foundry release](https://github.com/foundry-rs/foundry/releases/tag/v1.9.0) ·
[Compiler settings](../foundry.toml) · [Vendoring record](../lib/README.md)

Run from the repository root, which is also the base for relative paths in
settings. These checks need no RPC. A missing compiler in offline mode means
the native compiler still needs to be provisioned. The fork harness is skipped
with the opt-in disabled.

```sh
node --version
forge --version
anvil --version
npm test
node --test evidence/abi/morpho/verify.mjs
forge build --offline
env -u BASE_RPC_URL FLASHSCAN_FORK=0 forge test --offline
```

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
node bin/flashscan.mjs scan --config data/config.json
node bin/flashscan.mjs report --config data/config.json --csv data/summary.csv
```

Journal files live in `dataDirectory` as `<kind>-YYYY-MM-DD.jsonl`, split by
UTC day. Inspect `quote-*.jsonl` for a persisted quote's `id`. The CSV
includes report-selected alternatives, rechecks, fork outcomes and the zero
live summary. Use the JSONL for full quote and run diagnostics. Exit 0 covers
completed observations with zero qualifying routes. Exit 1 indicates a runtime
failure or unavailable requested fork. Exit 2 indicates usage or settings
errors. Keep one process writing to a journal directory at a time, including
manual preflight and fork runs.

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

The CLI reconstructs the two pools and amount at the recorded height and hash.
It runs on a loopback Anvil fork backed by bounded read-only upstream RPC
and checks the canonical hash before and after execution. No private key is
needed. Keep the same quote ID, block number, block hash and sanitized failure
when recording an unavailable result. Retry the exact command with a provider
that can serve that block. A local EVM revert is a distinct outcome.

For direct Forge reproduction, load the provider into `BASE_RPC_URL` as
above, then set the values below from that quote and its registry. Export them
before running the command. The direct harness uses Forge's local EVM. Use
the CLI path for the scanner's upstream request budget and redacted diagnostics.

| Variable | Value |
| --- | --- |
| `FLASHSCAN_FORK_BLOCK_NUMBER`, `FLASHSCAN_FORK_BLOCK_HASH` | Decimal recorded Base height and recorded canonical hash. |
| `FLASHSCAN_FORK_FIRST_POOL`, `FLASHSCAN_FORK_SECOND_POOL` | Ordered addresses from the quote. |
| `FLASHSCAN_FORK_AMOUNT_WEI` | Recorded principal, decimal WETH wei. |
| `FLASHSCAN_FORK_MIN_FIRST_OUT`, `FLASHSCAN_FORK_MIN_FINAL_OUT` | Positive decimal minima in the intermediate token's raw units and WETH wei respectively. Reuse the original reproduction minima for a matching test. Final minimum must cover principal and verified loan fee. |
| `FLASHSCAN_FORK_REGISTRY_PATH` | Matching JSON registry under `src/registry/` so Forge has read access. |

```sh
FLASHSCAN_FORK=1 forge test --offline --match-path contracts/test/BaseFork.t.sol \
  --match-test '^testPinnedFlashLoanRoundTrip$' -vv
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
sudo systemctl enable --now flashscan.timer
systemctl list-timers flashscan.timer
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

Record the actual UTC start and finish of the owner's observation window.
Leave the timer enabled for that window and review journal run records and
systemd logs for failed, partial, skipped or timed-out invocations. The
example attempts a scan each minute, skips an activation while its service is
already active, and resumes at a future scheduled time after downtime.
`Persistent=false` leaves missed slots unfilled. A successful oneshot
normally returns to inactive. Check the last exit status and journal for the
actual outcome.

Compare the scheduled cadence to successful recorded snapshots and report
coverage gaps explicitly. Pending rechecks can resume from the same journal
after restart. They measure the actual later observed block, which may be
many blocks past the target. Record downtime as missing observation time
even if the next scan is successful. At the end, stop scheduling and export
the report and journal. Record actual server and RPC bills alongside the run
dates and coverage. [Reading estimates and rechecks](ECONOMICS.md)
