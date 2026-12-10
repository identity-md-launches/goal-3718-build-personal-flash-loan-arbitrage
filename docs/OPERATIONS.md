# Running flashscan on Linux

## Quickstart from the checkout

Put Node, Forge and Anvil on PATH. The [Node pin](../.nvmrc) is **24.24.0**.
Checks on `02e6633537a5de0c69f7bb08ce217a93210dac0d` used Node
**24.21.0** and **24.24.0**, and Forge and Anvil **1.9.0**. The Node CLI
uses built-ins, and forge-std v1.9.7 is vendored. [Foundry release](https://github.com/foundry-rs/foundry/releases/tag/v1.9.0) ·
[Compiler settings](../foundry.toml) · [Vendoring record](../lib/README.md)

Provision native Solidity **0.8.30** in Forge's regular compiler cache
for the account invoking the CLI. The managed child runs `forge test
--offline` with the parent's `HOME` and `PATH` plus explicit harness
variables. A shell `FOUNDRY_SOLC` override is not forwarded. [Managed Forge command](../src/fork/index.mjs#L141) ·
[Child environment](../src/fork/process.mjs#L32)

On Linux x86-64, run this Bash block while connected. The pinned digest is
for this architecture. For another architecture, select the native 0.8.30
build and its SHA-256 from the matching upstream manifest and install it
at the same cache path. For an offline host, transfer the official binary,
verify the matching digest there, and run the install step as the CLI
account. [Official Linux x86-64 manifest](https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/list.json)

```bash
(
  set -eu
  solc_download=$(mktemp)
  trap 'rm -f -- "$solc_download"' EXIT
  curl -fsSL --max-time 60 \
    'https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/solc-linux-amd64-v0.8.30+commit.73712a01' \
    -o "$solc_download"
  printf '%s  %s\n' f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7 "$solc_download" | sha256sum -c -
  install -D -m 0755 "$solc_download" "$HOME/.svm/0.8.30/solc-0.8.30"
  "$HOME/.svm/0.8.30/solc-0.8.30" --version
)
```

Run the checks from the checkout root. The offline unit suite skips the
opt-in Base fork harness.

```sh
node --version
forge --version
anvil --version
npm test
node --test evidence/abi/morpho/verify.mjs
env -u FOUNDRY_SOLC forge build --offline --extra-output storageLayout
test -s out/FlashArb.sol/FlashArb.json
node -e 'const a = require("./out/FlashArb.sol/FlashArb.json"); if (!a.storageLayout || !a.abi?.length || !a.bytecode?.object?.length || !a.deployedBytecode?.object?.length) process.exit(1)'
env -u BASE_RPC_URL -u FOUNDRY_SOLC FLASHSCAN_FORK=0 forge test --offline
```

Require the offline build to succeed before attempting execution costing.
Keep the default artifact path `out/FlashArb.sol/FlashArb.json` and rebuild
after changing source revisions. Confirm the artifact contains
`storageLayout` as well as ABI and bytecode. The scanner can still produce
quotes with incomplete costs when the artifact or simulation is
unavailable. [Artifact loader](../src/execution.mjs#L169) ·
[Costing limits](ECONOMICS.md#costs-in-integer-units)

For initial setup, copy the example into a private directory and use the same
file throughout.
Keep `rpcUrl` set to the public fallback. A nonempty `BASE_RPC_URL` overrides
it. The public endpoint is best effort and rate
limited. [Example settings](../config/config.example.json) ·
[Base connection guide](https://docs.base.org/base-chain/quickstart/connecting-to-base)

```bash
umask 077
mkdir -p data
cp config/config.example.json data/config.json
unset BASE_RPC_URL
```

For a private read-only HTTPS endpoint, enter its URL at a Bash prompt
with tracing disabled to keep it out of shell history and process arguments.

```bash
set +x
read -r -s -p 'Base read-only provider URL: ' BASE_RPC_URL
printf '\n'
export BASE_RPC_URL
```

Run preflight and inspect readiness, lender and oracle checks before
starting observation. If a provider rejects canonical block-hash reads,
retry with a Base 8453 endpoint that serves them. Report operates on local
records.

```sh
node bin/flashscan.mjs preflight --config data/config.json
node bin/flashscan.mjs scan --config data/config.json --once
node bin/flashscan.mjs report --config data/config.json --csv data/summary.csv
```

Each `scan` invocation takes one observation, including when `--once` is
omitted. [CLI dispatch](../src/cli.mjs#L236)

Journal files live in `dataDirectory` as `<kind>-YYYY-MM-DD.jsonl`, split by
UTC day. Inspect `quote-*.jsonl` for a persisted quote's `id`. The CSV
includes all deduplicated quotes with selection flags, rechecks, fork
outcomes and the zero-live summary. Use the JSONL for full quote and run
diagnostics. [CSV row mapping](../src/report.mjs#L348)
Exit 0 covers completed observations with zero qualifying routes. Exit 1
indicates a runtime failure or unavailable requested fork. Exit 2 indicates usage or settings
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

```bash
read -r -p 'Persisted quote ID: ' QUOTE_ID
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
| `FLASHSCAN_FORK_MIN_FIRST_OUT`, `FLASHSCAN_FORK_MIN_FINAL_OUT` | Positive decimal minima in the intermediate token's raw units and WETH wei respectively. To match the managed harness, use the quoted first output and the greater of quoted final output and principal plus `minNetMarginWeth` converted to wei. The verified loan fee is zero. [Managed floors](../src/fork/result.mjs#L59) |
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
account and group named `flashscan`. Put Anvil on the service's PATH, for
example at `/usr/local/bin/anvil`, and build the execution artifact before
starting the timer. Substitute actual absolute paths in the service and
commands if needed. Keep the checkout and executables outside home directories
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

Run preflight before enabling the timer. This transient service uses the
same account, checkout, private environment file and writer lock as the
scheduled scan.

```sh
sudo systemd-run --wait --pipe --collect \
  --property=User=flashscan --property=Group=flashscan \
  --property=WorkingDirectory=/srv/flashscan \
  --property=EnvironmentFile=/etc/flashscan/rpc.env --property=UMask=0077 \
  /usr/bin/flock -n /var/lib/flashscan/.writer.lock \
  /usr/bin/node /srv/flashscan/bin/flashscan.mjs preflight --config /etc/flashscan/config.json
sudo systemctl start flashscan.service
sudo journalctl -u flashscan.service --utc -n 50
```

The service's `flock` is advisory. Use the same lock for manual commands
that use the service journal. Keep the lock file in place while a process
may hold it. The CLI also maintains a separate PID-based writer lock in the
data directory and reclaims it after a dead writer. [CLI writer lock](../src/cli.mjs#L50)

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

```bash
read -r -p 'Planned UTC stop (YYYY-MM-DD HH:MM:SS UTC): ' END_UTC
systemd-analyze calendar "$END_UTC"
sudo systemd-run --unit=flashscan-observation-stop --on-calendar="$END_UTC" \
  /usr/bin/systemctl disable --now flashscan.timer
START_UTC=$(date -u '+%Y-%m-%d %H:%M:%S UTC')
printf 'Observation start: %s\n' "$START_UTC"
sudo systemctl enable --now flashscan.timer
systemctl list-timers flashscan.timer
```

At the planned end, confirm scheduling stopped and let the current scan
finish within the unit's five-minute timeout. The explicit disable below
also works when ending early. Check service state before export.
Set `START_UTC` and `END_UTC` to the recorded window boundaries using the
format printed by `date`. Run the locked CSV export above and retain the
JSON stdout as well as the raw JSONL. The export covers the full journal,
so use the recorded window boundaries when calculating observation
coverage. Save the unit log locally with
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

Realized live profit is zero. The shipped evidence has no multi-day
observation history, and passing tests establishes no profitability.
[Smoke evidence index](SMOKE-EVIDENCE.md)

Retain the revision, effective redacted settings, UTC window, JSONL,
exported reports and log coverage. Use report `rpcAttempts`,
`rpcSpendNanoUsd` (sum of priced requests in nano-USD, or null when none
were priced), and `unpricedRunCount` (runs with RPC activity and unknown
pricing). Budget failed attempts and retries too. Record actual provider and
server charges separately; an unpriced run has unknown spend. See
[report accounting](../src/report.mjs#L170) and
[reading estimates and rechecks](ECONOMICS.md#what-the-journal-can-establish).
