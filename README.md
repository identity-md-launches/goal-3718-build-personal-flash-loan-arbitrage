# flashscan

Flashscan measures the feasibility of borrowing WETH on Base mainnet (chain ID
8453), swapping through two distinct pools via native USDC or cbBTC, and
repaying in WETH. It records bounded read-only quotes, later block rechecks and
keyless local-fork results. Realized live profit is zero.

- [Linux quickstart and observation setup](docs/OPERATIONS.md) covers the pinned
  toolchain, all four CLI commands, archive access and systemd.
- [How to read the results](docs/ECONOMICS.md) explains fees, incomplete
  estimates and why alternatives cannot be summed as income.
- [Base registry and evidence](docs/REGISTRY.md) identifies the default pools,
  captured state and deployment sources.
- [Architecture](docs/ARCHITECTURE.md) defines module interfaces and journal
  records.

From the checkout root, provision Solidity 0.8.30 and prepare private
`data/config.json` using the [Linux quickstart](docs/OPERATIONS.md#quickstart-from-the-checkout).
Keep Forge's default artifact path for execution costing.

```sh
forge build --offline --extra-output storageLayout
node bin/flashscan.mjs preflight --config data/config.json
node bin/flashscan.mjs scan --config data/config.json --once
node bin/flashscan.mjs report --config data/config.json --csv data/summary.csv
node bin/flashscan.mjs fork-test --config data/config.json --quote-id "$QUOTE_ID"
```

For the last command, choose an actual journal quote ID and a read-only
Base archive provider. Inspect the reported outcome. Preflight readiness
and exit 0 do not establish complete costing or repayment. Zero qualifying
routes is a valid scan outcome. The owner runs the observation period on their existing server.
See the [dated observations and their limits](docs/ECONOMICS.md#dated-evidence)
before interpreting the report.
