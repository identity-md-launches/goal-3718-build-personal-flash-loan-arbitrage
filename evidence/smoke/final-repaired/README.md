# Base smoke check, 2026-12-10 UTC

The repaired source was checked on trunk base `02e6633537a5de0c69f7bb08ce217a93210dac0d`. The SHA-256 for every tested file under `src/` is in `src.sha256`. The checkout denied Git's index lock, so the repairs and evidence were left in the working tree for collection.

The four CLI commands in `commands.log` used Node.js 26.5.0, Foundry 1.9.0, Solidity 0.8.30, and the public Base endpoint `https://mainnet.base.org`. The run used the shipped configuration with only the journal destination redirected into scratch. Each JSON file contains the corresponding command's standard output. The CSV and JSON report were generated before the fork command, and the JSONL files include the complete four-command journal.

Preflight was ready at block 68566921, hash `0xf455d2baf21aa3e1c59aec50847c2a4082863cf1ac6d8be075f9f9f34ee478e4`. Its pinned L1 bound and operator fee probes passed. Preflight cannot measure full execution gas or a transaction envelope.

The scan pinned block 68566961, hash `0x066a6101fab69370f17e4e90aab95581b4e5a28791701fd0ff0e7afbfa46983a`. The 12 quotes at 0.1, 0.5, and 1 WETH all returned less WETH than principal before execution costs. There were zero qualifying quotes and zero delayed rechecks. The CLI reported 18, 32, 0, and 113 upstream RPC attempts for preflight, scan, report, and fork-test respectively. The operator's RPC price was unset, so spend for the 163 attempts remains unpriced.

The selected 0.1 WETH local-fork route reverted at the second swap's minimum-output check. The observed second-leg output was 99584483970128465 wei, equal to the selected quote. The required minimum was 101000000000000000 wei. The journal contains one reverted simulation with no post-repayment balance, measured gas, or net profit. Realized live trades and live profit were both zero.

## Offline compiler and command setup

Use the official solc-bin distribution. The Darwin distribution under `macosx-amd64` is universal and ran natively on arm64.

```sh
mkdir -p test/scratch/final-repaired
dist=https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages
compiler=test/scratch/solc-0.8.30
curl -fsSL "$dist/macosx-amd64/solc-macosx-amd64-v0.8.30+commit.73712a01" -o "$compiler"
digest=738dcdc6afddeb505ee4e4ef24f1c1fdba2b8c924e614cbbf5801a5b062dd683
test "$(openssl dgst -sha256 "$compiler" | awk '{print $NF}')" = "$digest" &&
  chmod +x "$compiler" &&
  "$compiler" --version
export FOUNDRY_SOLC="$PWD/$compiler"
export BASE_RPC_URL=https://mainnet.base.org
node --input-type=module -e '
  import fs from "node:fs";
  const config = JSON.parse(fs.readFileSync("config/config.example.json"));
  config.dataDirectory = "test/scratch/final-repaired/journal";
  fs.writeFileSync("test/scratch/final-repaired/config.json", JSON.stringify(config, null, 2) + "\n");
'
npm test
forge build --offline --extra-output storageLayout
forge test --offline
```

On Linux x86-64, use `linux-amd64/solc-linux-amd64-v0.8.30+commit.73712a01` with SHA-256 `f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7`. Verify the digest before setting the override. The Linux digest was read from the official manifest. The binary exercised here was Darwin. [Darwin manifest](https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/macosx-amd64/list.json) · [Linux manifest](https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/list.json)

For a fresh smoke run, start with an empty scratch journal, run the commands in `commands.log`, and select an ID from that run's quote JSONL for the fork command. To reproduce the historical fork with the archived quote, use the setup above and the commands below with a fresh journal directory. The endpoint must still serve archive state for the pinned block.

```sh
mkdir -p test/scratch/final-repaired/journal
cp evidence/smoke/final-repaired/quote-2026-12-10.jsonl test/scratch/final-repaired/journal/
node bin/flashscan.mjs fork-test --config test/scratch/final-repaired/config.json \
  --quote-id 5173b7108c92aa25bf7d6776aec0c240869b934b03f89e8445b1b76451a70a0e
```
