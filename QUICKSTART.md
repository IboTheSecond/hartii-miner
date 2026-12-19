# Hartii Miner — One-Screen Quickstart

Run your own local Quai Network stratum pool in under 2 minutes (Node.js 20+, zero npm dependencies, MIT).

## 1. Install & First-Run Setup

**Windows (PowerShell or double-click `start-hartii-miner.bat`):**
```powershell
git clone https://github.com/IboTheSecond/hartii-miner.git
cd hartii-miner
.\scripts\install-windows.ps1
```
Or manually:
```powershell
node src/cli.mjs init
node src/cli.mjs doctor
node src/cli.mjs start
```

**Linux / macOS:**
```bash
git clone https://github.com/IboTheSecond/hartii-miner.git && cd hartii-miner
node src/cli.mjs init
node src/cli.mjs doctor
node src/cli.mjs start
```

- `init` asks for your Cyprus-1 Quai address (`0x00...`, mixed-case checksum validated) and LAN CIDR (e.g. `192.168.1.0/24`), and refuses Hartii's test address.
- **Safe defaults:** `dryRun: true` (verifies shares locally without submitting) and `hathor: false` (Quai-only; Hathor merge-mining stays opt-in via `--hathor` until an on-chain block proves zero leak).

## 2. Point Your Hardware at This PC's LAN IP

Find your LAN IP (`ipconfig` on Windows, `ip addr` on Linux).

| Hardware | Port | Stratum settings |
|---|---|---|
| **Bitaxe** (BM1366/1368/1370) | `3333` | URL `<lan-ip>`, Port `3333`, User `<your-quai-address>.bitaxe1`, Password `x` |
| **Antminer** (S19/S21/etc.) | `3333` | URL `stratum+tcp://<lan-ip>:3333`, Worker `<your-quai-address>.rig1`, Password `x` |
| **Scrypt ASIC** (L7/DG1/etc.) | `3334` | URL `stratum+tcp://<lan-ip>:3334`, Worker `<your-quai-address>.scrypt1`, Password `x` |
| **GPU (KawPoW)** | `3335` | `t-rex -a kawpow -o stratum+tcp://<lan-ip>:3335 -u <your-quai-address>.gpu1 -p x` <br> `lolMiner --algo KAWPOW --pool <lan-ip>:3335 --user <your-quai-address>.gpu1` |
| **CPU (`--cpu-threads`)** | local | **Pipeline verification only** — a CPU will not meet a real SHA-256 Quai workshare target. Optional native SIMD worker: `cargo build --manifest-path native-sha/Cargo.toml --release` (Windows GNU without Visual Studio MSVC: `cd native-sha && cargo +stable-x86_64-pc-windows-gnu build --release`). |

## 3. Go Live & Verify Your First Accepted Workshare

Once your miner shows accepted shares in dry-run mode, go live (keeps the LAN `allow` range saved by `init`, or pass `--allow <your-lan-cidr>` to override):

```powershell
node src/cli.mjs start --live
```
*(Or edit `~/.hartii-miner/config.json` and change `"dryRun": false`.)*

**Exact log line when the Quai node accepts a real counted workshare (`status valid`, or `status block` for a full block):**
```text
Quai sha target hit -> node accepted the submission (status valid, hash 0x...); payment is not confirmed by this client
```
Run `node src/cli.mjs proofs` at any time to print a copy-pasteable proof line (`lane | hash | status | https://quaiscan.io/block/<hash>`).

## Optional: Run a Pool for Other Miners

```powershell
node src/cli.mjs init --pool --pool-address <your-pool-wallet> --pool-fee 1
node src/cli.mjs start --live --allow 192.168.1.0/24
```
Solo mode takes **0% operator fee** (100% of Quai goes to your address). Pool mode defaults to **1%** (`--pool-fee 0..5`), printed in the startup banner and recorded in every PPLNS round ledger.
