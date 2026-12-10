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

From the checkout root with the toolchain and settings configured:

```sh
node bin/flashscan.mjs preflight --config config/config.example.json
node bin/flashscan.mjs scan --config config/config.example.json
node bin/flashscan.mjs report --config config/config.example.json --csv data/summary.csv
node bin/flashscan.mjs fork-test --config config/config.example.json --quote-id "$QUOTE_ID"
```

Set `QUOTE_ID` to an actual quote ID from the journal and supply a read-only
Base archive provider for the last command. Zero qualifying routes is a valid
scan outcome. The owner runs the observation period on their existing server.
