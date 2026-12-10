# Base 8453 registry

The default settings load [src/registry/base.json](../src/registry/base.json). Each entry carries evidence references. The captured files
provide addresses, onchain responses and ABIs for offline builders. A
registry's verification block is a provenance anchor. The evidence sets
were captured at different heights, and each live scan verifies state at
its own snapshot.

| Base token | Address | Decimals | Official source |
| --- | --- | ---: | --- |
| Canonical WETH | `0x4200000000000000000000000000000000000006` | 18 | [Base contracts](https://docs.base.org/specifications/reference/base-contracts) |
| Native USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 | [Circle contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) |
| cbBTC | `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` | 8 | [Coinbase cbBTC](https://www.coinbase.com/cbbtc) |

Native USDC is the Circle deployment. The token capture explicitly excludes
bridged USDbC and records the Base decimals, proxy implementations where
applicable, and ABI excerpts. [Token evidence](../evidence/tokens.json)

| Venue | Base factory | Base QuoterV2 | Deployment and ABI sources |
| --- | --- | --- | --- |
| Uniswap V3 | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` | [Uniswap Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments), [captured ABI provenance](../evidence/abi/uniswap-v3/SOURCES.json) |
| Aerodrome Slipstream Initial | `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A` | `0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0` | [Aerodrome deployment list](https://github.com/aerodrome-finance/slipstream/blob/f8717faaae6e6717db3c8e3850149c01a79c0603/README.md), [captured ABI provenance](../evidence/abi/slipstream/sources.json) |

Uniswap's factory keys use `uint24 fee` in millionths. Slipstream keys use
`int24 tickSpacing`, and its swap fee can be dynamic. Each quoter's tuple
uses the corresponding key type, producing different function selectors.
Both quote paths are read through `eth_call`. Slipstream's capture also
identifies Gauge Caps and Gauges V3 factory/quoter pairs. The default
registry uses Initial throughout. Keep the pool, factory and quoter from
the same generation. A registry has one Slipstream deployment pair.
[Uniswap V3 capture](../evidence/uniswap-v3.json) ·
[Slipstream capture and ABI differences](../evidence/slipstream.json)

## Default pools

| Pair | Venue | Key | Pool |
| --- | --- | --- | --- |
| WETH / native USDC | Uniswap V3 | Fee 3000 | `0x6c561B446416E1A00E8E93E221854d6eA4171372` |
| WETH / native USDC | Slipstream Initial | CL100 | `0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59` |
| WETH / cbBTC | Uniswap V3 | Fee 500 | `0x7AeA2E8A3843516afa07293a10Ac8E49906dabD1` |
| WETH / cbBTC | Slipstream Initial | CL100 | `0x70aCDF2Ad0bf2402C957154f944c19Ef4e1cbAE1` |

For each WETH pair the Uni selection is the deepest retained pool by the
capture's WETH-equivalent balance metric. The Slipstream selection is
Initial CL100 for each WETH pair. The capture's balance ranking uses common
spot reference rates to compare raw balances. These heuristics select
pools for observation. Actual sized quotes determine executable outputs
under the pinned state. The captures also cover other pools and pairs.
The scanner requires WETH on each leg's pool, with the same intermediate
token and distinct pool addresses, and checks each pool key against its
live factory mapping. A custom registry supports up to 20 unique,
evidence-backed WETH/USDC or WETH/cbBTC pools with preserved onchain token
order. Keep the matching JSON below `src/registry/` for the managed fork
and Forge read permissions. [Registry
contract](ARCHITECTURE.md#settings-and-registry)

## Historical block anchors

The captures below are dated **2026-12-10 UTC**. Each capture file carries
the full block hash and its raw reads. These are deployment and state
captures. CLI smoke, delayed rechecks and fork execution have their own
run evidence.

| Chain evidence | Base block | Facts supported |
| --- | ---: | --- |
| [Chain and fee oracle](../evidence/chain.json) | 68531539 | Chain ID, block tags, predeploys and observed fee methods. [OP Stack ABI sources](../evidence/abi/opstack/SOURCES.md) |
| [Token capture](../evidence/tokens.json) | 68531539 | Token identity, decimals and pinned code. |
| [Morpho capture](../evidence/morpho.json) | 68531539 | Morpho Blue deployment, WETH balance and callback/repayment API. [Verified ABI and source excerpts](../evidence/abi/morpho/README.md) |
| [Uniswap V3 capture](../evidence/uniswap-v3.json) | 68537798 | Factory lookups, pool ranking and read-only quotes. |
| [Slipstream capture](../evidence/slipstream.json) | 68533624 | Generation-specific deployments, factory lookups, pool ranking and read-only quotes. |

Morpho Blue on Base is `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`.
It transfers WETH to the borrower, invokes
`onMorphoFlashLoan(uint256,bytes)` and pulls exactly the principal back
after the callback. The observed balance at 68531539 was
87,503.996931784752475727 WETH. The cap for a scan is the WETH
`balanceOf(Morpho)` at that scan's pinned block. Pool depth and costs
further constrain useful sizes. [Official Morpho deployments](https://docs.morpho.org/developers/contracts/addresses/) ·
[Pinned Morpho implementation](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/Morpho.sol#L422-L432)
