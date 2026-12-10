Morpho Blue evidence for **Base mainnet, chain ID 8453**. The capture is in
[`../../morpho.json`](../../morpho.json); this directory supplies only the requested
flash-loan ABI entries and their provenance. Node.js 22+ can check the saved data
offline, using built-in modules only:

```sh
node --test evidence/abi/morpho/verify.mjs
```

The recorded block is **68531539**, hash
`0xeb1542dcf2acb00dd44f659e2c9dbb98e20105cfed3bd891b4e4dece94bb3b07`,
timestamp **2026-12-10T09:58:03Z**. It was selected using `finalized`. Contract
reads were captured on **2026-12-10T10:19:38.937Z–10:19:45.489Z**, following
`eth_chainId = 0x2105`. Every state read used the same EIP-1898
`{blockHash, requireCanonical: true}` reference. Header checks by hash and by
number agreed. This is historical evidence; a scanner must capture fresh state
for each candidate.

| File | Contents | Verified source |
| --- | --- | --- |
| [Morpho.json](Morpho.json) | `flashLoan(address,uint256,bytes)` and `FlashLoan(address,address,uint256)` only | [Base Morpho verified source and ABI](https://basescan.org/address/0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb#code), `src/Morpho.sol:422–432`, `src/libraries/EventsLib.sol:123–127` |
| [IMorphoFlashLoanCallback.json](IMorphoFlashLoanCallback.json) | `onMorphoFlashLoan(uint256,bytes)` only | [Base Morpho verified source](https://basescan.org/address/0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb#code), `src/interfaces/IMorphoCallbacks.sol:44–52` |

Both files are standard JSON ABI arrays. The first is a subset of the explorer's
verified ABI. The callback ABI is transcribed from its verified Solidity
interface; it has no return value and is nonpayable. Neither ABI contains
ERC-3156 functions. The `FlashLoan` event is nonanonymous; `caller` and `token`
are indexed, while `assets` is in the event data. Selectors and the event topic
are saved in the main evidence and recomputed by the offline check.

[Morpho's official deployment table](https://docs.morpho.org/developers/contracts/addresses/)
links this Base address and the official `v1.0.0` source tag. The tag resolved to
`55d2d99304fb3fb930c688462ae2ccabb1d533ad`. Source excerpts in
`morpho.json.sourceEvidence` preserve file names, verified-source line numbers,
verbatim text, full source-file SHA-256 digests and immutable GitHub URLs.

| Claim | Verified-source location | Official immutable source |
| --- | --- | --- |
| Full flash-loan implementation | `src/Morpho.sol:422–432` | [Lines 422–432](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/Morpho.sol#L422-L432) |
| Zero fee and whole-contract balance limit | `src/interfaces/IMorpho.sol:262–272` | [Corresponding lines 263–273](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/interfaces/IMorpho.sol#L263-L273) |
| Borrower callback interface | `src/interfaces/IMorphoCallbacks.sol:44–52` | [Lines 44–52](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/interfaces/IMorphoCallbacks.sol#L44-L52) |
| Event signature and indexing | `src/libraries/EventsLib.sol:123–127` | [Lines 123–127](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/libraries/EventsLib.sol#L123-L127) |
| Repayment ERC-20 transfer | `src/libraries/SafeTransferLib.sol:28–35` | [Lines 28–35](https://github.com/morpho-org/morpho-blue/blob/55d2d99304fb3fb930c688462ae2ccabb1d533ad/src/libraries/SafeTransferLib.sol#L28-L35) |

Morpho's 15,623-byte runtime from the pinned block matched the explorer's
deployed bytecode exactly. The four cited implementation/callback/event/transfer
files matched the official tag byte-for-byte. The full `IMorpho.sol` interface
has unrelated NatSpec differences from the tag; the cited flash-loan section
matches exactly with the one-line offset shown above. The implementation excerpt
retains its upstream BUSL-1.1 attribution; interfaces and library excerpts are
from files marked GPL-2.0-or-later. The complete upstream license is available
in the [official repository](https://github.com/morpho-org/morpho-blue/tree/55d2d99304fb3fb930c688462ae2ccabb1d533ad).

The API is `function flashLoan(address token, uint256 assets, bytes calldata data)
external`. The borrower receives the assets and implements
`function onMorphoFlashLoan(uint256 assets, bytes calldata data) external` with
no return value. The borrower must approve **Morpho as WETH spender**, from the
borrower's own WETH balance, for at least `assets` before the callback returns.
It may grant this allowance before starting the loan or during the callback.
Morpho then pulls exactly the principal with `transferFrom`; repayment failure
reverts the operation. Authenticating Morpho as the callback sender and keeping
the active token/loan context are the borrower's responsibility.

The decisive verified-source lines are:

```solidity
// src/Morpho.sol:427
IERC20(token).safeTransfer(msg.sender, assets);
// src/Morpho.sol:429
IMorphoFlashLoanCallback(msg.sender).onMorphoFlashLoan(assets, data);
// src/Morpho.sol:431
IERC20(token).safeTransferFrom(msg.sender, address(this), assets);
// src/interfaces/IMorpho.sol:266–267
/// - `flashFee` is zero.
/// - `maxFlashLoan` is the token's balance of this contract.
```

`flashLiquidityWei` is **87503996931784752475727**, from canonical Base WETH's
`balanceOf(Morpho)`. WETH has 18 decimals, so this is
**87503.996931784752475727 WETH** at the pinned block. This whole-contract balance
is the limit for one positive flash-loan principal from that state, including
collateral and donations across markets. It is not reserved liquidity.

Two discrepancies are retained in `missing` with explanations. The callback
NatSpec says it runs only for nonempty data, but the verified implementation
calls it unconditionally. WETH's Base explorer bytecode and onchain code have
identical 1,989-byte executable portions but different 32-byte Swarm metadata
digests; both 52-byte metadata trailers are retained, and full-bytecode equality
is not claimed for WETH. Base's own mainnet contract list and pinned getters
independently confirm WETH's identity. `feeRecipient()` actually returned the
zero address; the raw zero return word is retained as evidence of that unset
field.

All required facts were verified for Base. Nothing here relies on an
Ethereum-only deployment. The zero flash-loan fee does not remove swap or
execution costs. No flash loan, swap, deployment or signed transaction was
executed; this capture establishes no profitability and realized live profit
is zero. The offline checks validate internal consistency and byte encodings;
they do not independently authenticate the RPC provider or source website.
