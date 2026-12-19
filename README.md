# Hartii Miner

Open source (MIT), zero dependencies, Node 20+. Since 0.4.0 it can also run as a **pool for other miners** (`mode: "pool"`, see "Run a pool"); solo stays the default. A small mining pool that runs on your own machine. Your ASICs and GPUs connect to it and it feeds them Quai work straight from the public Quai RPC. You do not need to run a Quai node and nothing in Quai has to be forked.

| Your hardware | Port | What the hash earns |
|---|---|---|
| SHA-256 ASIC (Bitaxe, Antminer, ...) | 3333 | Quai workshares and blocks (100% yours in solo mode; optional `--hathor` opt-in lane is OFF by default) |
| Scrypt ASIC | 3334 | Quai workshares and blocks. No merge coin |
| GPU (KawPoW) | 3335 | Quai workshares and blocks. No merge coin exists for KawPoW |
| CPU (`--cpu-threads`) | local | Only proves the pool works. A CPU will not meet a real target |

> **Safe defaults (v0.10.0):** Fresh configs start in **`dryRun: true`** and **`hathor: false`** (Quai-only) with **0% operator fee** in solo mode (100% of your Quai goes to your own Cyprus-1 address). Optional pool mode defaults to a **1% operator fee** (`--pool-fee 0..5`). Experimental Hathor merged mining stays OFF until you opt in with `--hathor` (because no Quai mainnet block carrying the Hathor commitment has been proven on-chain yet). Opt-in **HashGate Hardware Pass** (`--hashgate-pass`) binds strictly to `127.0.0.1:8402` with pairing-token authentication and zero wildcard CORS.

## Quick start (see also [QUICKSTART.md](QUICKSTART.md))

You need [Node.js 20 or newer](https://nodejs.org) and your Quai Cyprus-1 address (starts `0x00`, mixed upper/lower case exactly as your wallet shows it: the Quai RPC rejects an all-lowercase address, and `init` normalizes/checks the spelling for you).

**Windows (PowerShell or double-click `start-hartii-miner.bat`)**
```powershell
git clone https://github.com/IboTheSecond/hartii-miner.git; cd hartii-miner
.\scripts\install-windows.ps1
# Dry-run verify first, then go live once your ASIC shows accepted shares:
node src/cli.mjs start --live --allow 192.168.1.0/24
```

**Linux and macOS**
```bash
git clone https://github.com/IboTheSecond/hartii-miner.git && cd hartii-miner
node src/cli.mjs init
node src/cli.mjs doctor
node src/cli.mjs start                       # dry-run verify
node src/cli.mjs start --live --allow 192.168.1.0/24
```

`init` writes an empty `quaiAddress` on purpose, and the miner refuses Hartii's public test address (`0x00606E...1237`) for a real run, so a forgotten edit can never send your Quai rewards to someone else. Replace `192.168.1.0/24` with your own LAN range. `doctor` checks Node, your address spelling, free ports, that the Quai and Hathor nodes answer, and how fresh the template is. `node src/cli.mjs test` runs an offline self-test with the bundled CPU miner (nothing is sent anywhere). `npm i -g .` gives the `hartii-miner` command.

## Connect an ASIC (SHA-256)

Find this computer's LAN IP (`ipconfig` or `ip addr`). Then:

**Antminer (S19, S21, ...)**: Miner Configuration, Pool 1:
- URL `stratum+tcp://<lan-ip>:3333`
- Worker `<your Quai address>.rig1`
- Password `x`

**Bitaxe (BM1366/1368, 0.5 to 2 TH/s)**: Settings, Pool:
- Stratum URL `<lan-ip>`, port `3333`
- Stratum user `<your Quai address>.bitaxe1`, password `x`

Leave the password as `x` and difficulty adjusts itself (from a 0.5 TH/s Bitaxe up to 300 TH/s machines; it is capped at the chain's own workshare difficulty, so every hash that meets the network target is also a counted share). `d=<number>` as password fixes a difficulty. The worker address is only a label, payouts go to the address in your config. Version rolling is supported. Scrypt machines use port 3334 the same way.

## Connect a GPU (KawPoW) rig

Port 3335 speaks the same stratum dialect as go-quai's own KawPoW stratum, so kawpowminer, T-Rex, lolMiner, TeamRedMiner and similar work:

```
t-rex -a kawpow -o stratum+tcp://<lan-ip>:3335 -u <your Quai address>.gpu1 -p x
lolMiner --algo KAWPOW --pool <lan-ip>:3335 --user <your Quai address>.gpu1
```

Be straight about what this is: **there is no merge coin for KawPoW**, a GPU earns Quai only. The pool cannot recompute the KawPoW mix hash (it would need the multi-GB DAG), so GPU share statistics are taken from what the miner claims; only a hash that meets the chain target matters, and the Quai node verifies those fully when we submit them. The local final-hash check is ported from go-quai but has not yet been checked against a real GPU share (no KawPoW workshare was available to test with). Templates for the GPU lane are fetched only while a GPU is connected.

## CPU lane (off by default)

`--cpu-threads 4` or `--cpu-threads auto` (every core) starts the bundled miner against your own pool. When `native-sha` is compiled (`cargo build --manifest-path native-sha/Cargo.toml --release` on Linux, or `cd native-sha && cargo +stable-x86_64-pc-windows-gnu build --release` on Windows without MSVC Visual Studio Build Tools — zero external crates — or pointed to via `HARTII_SHA_BIN`), `src/sha256d-worker.mjs` automatically spawns the persistent `hartii-sha worker` engine (register-resident hardware Intel/AMD `SHA-NI` `SHA256RNDS2/MSG1/MSG2`, falling back to 8-way `AVX2` vertical SIMD, then scalar); if unbuilt, it falls back seamlessly to the pure-JS midstate scanner (`src/lib/sha256d-fast.mjs`, ~4-5x faster than `node:crypto`). Run `node src/cli.mjs doctor` and `hartii-sha bench` to measure your CPU's exact rate. Honest expectation: even with hardware SHA-NI, a real Quai SHA-256 workshare target needs ~1.3e17 hashes, so the CPU lane is for verifying your pool and Stratum pipeline locally — use `hartii-randomx` (`hartii-hub`) to earn real revenue on a CPU.

## What the 10% Hathor share means

On a SHA-256 job the same hash also tries to solve a Hathor block. With the default `hathorPayout: "hartii"`:

- Every client mines Hathor to ONE Hartii address, `HG4Frrn5xoZw93d3ZRoB6rfKnaqJoEiKz1`. A block you find carries your Quai address in its public `data` field (`hm1` + the 20 address bytes), so anyone can read who found it.
- You earn 10% of the HTR your own blocks found, **paid in QUAI by Hartii** at the HTR/QUAI price at payout time. The payout is a manual, owner-signed transfer: no automatic payments exist in this code. The percentage is `HATHOR_MINER_SHARE_PERCENT` in `src/constants.mjs`.
- Pooling the Hathor reward smooths the variance: a Hathor block needs about 7e20 hashes, far too rare for one small miner.

With `"hathorPayout": "own"` and `"hathorAddress": "H..."` (format and checksum are validated) Hathor blocks you find pay your own Hathor address directly. There is no 10% payout from Hartii in that mode; you keep all of the reward and all of the variance. The startup banner says which mode is active. In `hartii` mode any `hathorAddress` in the config is ignored on purpose.

## The no-leak guard (Hathor lane safety)

The Hathor commitment sits in a free 42-byte push of the Quai coinbase. By code-reading go-quai it is invisible to Quai's checks, but **no Quai block with the commitment has ever been accepted on-chain**, so the miner proves it on your own hardware before trusting it:

- A/B trial: alternate SHA jobs (counted by the guard itself, not by the shared job id) carry the commitment or a plain control with the same layout. After enough accepted submits on both arms the lane is marked proven.
- If Quai refuses a commitment submit for a structural reason (not a stale one) while control submits are accepted, the Hathor lane is switched off automatically, the whole pool keeps mining Quai-only, a loud log line and a push notification are sent, and the state survives restarts. `hartii-miner guard` shows the state and `hartii-miner guard reset` re-enables the trial. Config: `hathorGuard: "ab" | "always" | "off"`.
- Every job that carries a commitment is also checked offline: its coinbase must parse exactly like the plain one (same seal hash, height and signature time).
- A Hathor node that is down, slow or hanging only switches the Hathor lane off for new jobs (the cached template is dropped after `hathorMaxStaleMs`, 25 s); Quai templates are polled on their own loop and are never delayed by it. A Hathor template whose reward script does not pay the address we asked for (Hartii's pinned address, or your own in `own` mode) is refused and the next node is tried.

## Proofs and notifications

Every real answer from a Quai or Hathor node is appended to `~/.hartii-miner/proofs.jsonl` (hash, status, links, whether the Hathor commitment was in it). Quai statuses are `sub` (a workshare), `valid` and `block`. `hartii-miner proofs` prints the last ones. Links go to `https://quaiscan.io/block/<hash>` and `https://explorer.hathor.network/transaction/<hash>`; a workshare hash is not indexed by quaiscan as a block, look for it in its parent block's workshare list or on your address page.

Set `notify.command` (a program and its arguments, run without a shell as `command title body tag`; a string is split on spaces outside double quotes, an array is used as is; a failing command is logged) to get a message for every accepted Quai submit at any tier and every Hathor block. Bursts are batched (at most one message a minute); a Hathor block or a guard trip always goes out immediately.

## Earnings view

The status table shows, per lane, an estimate in QUAI and EUR per day from your measured hashrate and the live targets, the reward of one workshare (read from the latest block), public prices (CoinGecko, read-only, nothing about you is sent) and your measured reject rate and stale-accepted share. `hartii-miner profit` prints a longer live profitability breakdown. Everything there is an estimate: the QUAI paid per workshare is read from the latest block (largest type-1 ETX, an unverified heuristic) or falls back to a stated default, the Hathor line is YOUR share (10%, or 100% in `own` mode), no lock bonus is counted, and the template-lag percentage is a model (detection lag over block time), not a measurement.

## What can and cannot be merge-mined on Quai SOAP

Facts below come from reading the Quai docs and go-quai source; check the cited files, they are the authority.

- **Parent-coin rewards are not yours.** In SOAP the parent chain rewards (BCH, LTC, DOGE, RVN) go 100% to the protocol and are burned as QUAI (quai-docs `learn/advanced-introduction/soap.mdx`). A Quai miner never earns the parent coin in addition to QUAI.
- **A proxy to a public parent pool (ViaBTC and similar) cannot produce Quai workshares.** Quai needs a coinbase with committee-signed outputs and the Quai commitment; a parent pool's coinbase has neither (go-quai `core/types/auxpow.go`).
- **Namecoin-style merged mining (NMC, SYS, ELA, Fractal) needs the `fabe6d6d` merged-mining slot.** Quai requires the merkle root in that slot to equal the seal hash on SHA, and a fixed two-leaf DOGE+Quai tree on Scrypt (go-quai `core/types/auxpow_coinbase_utils.go`, `headerchain_validation.go`). Adding those chains would need a go-quai change, and the same goes for Bellscoin and Pepecoin on Scrypt.
- **What works without a fork:** Hathor on SHA-256, because it uses a free push in the coinbase that Quai does not look at (this is what the no-leak guard above double checks on real hardware). Rootstock has been described as possible only barely (about 41 bytes of room); it is not implemented here.

## Lock bonus & Liquid Mining Tranches (LMTs)

go-quai pays a bonus when a coinbase is locked for 3, 6 or 12 months (`params.CalculateLockupByteRewardsMultiple`: first-year multiples `1.035` / `1.10` / `1.25`, decaying linearly to `1.00218` / `1.00625` / `1.01562` over chain years 1 to 5). There are two lock paths (`core/state_processor.go`). **Locked under a lockup contract** (e.g. the LMT Desk, node flag `--node.lockup-contract-address`): the multiple is applied at the **mint** block and fixed there, so a reward mined at 11.62M gets **+2.80% / +8.02% / +20.06%** and it cannot decay afterwards. **Plain lock** (no contract): the multiple is applied at the **redeem** height (checked on mainnet 2026-12-14), so the same reward gets **+2.60% / +6.86% / +14.20%**. Either way, the multiple for NEW rewards shrinks every block. Lock lengths are counted in blocks that assume 5 s, so with real ~6.2-6.4 s blocks a "12-month" lock lasts about 15 months (~467 days). Because the public `quai_getBlockTemplate` builds lock-0 work (`GetPendingHeader(powId, coinbase, []byte{}, 0)`), a lock needs your own go-quai node started with `--node.coinbase-lockup N`; set `nodeLockByte` to N in the config only in that case.

**Built-in LMT Tranche Tracking & CLI (`src/pool/lmt.mjs`):**
Workers connected to ports `3333` (SHA-256), `3334` (Scrypt), or `3335` (KawPoW) can advertise their lockup tranche and auto-sell floor in their Stratum password:

```text
-p d=65536,lock=3,floor=800
```

- `lock=0|1|2|3` (or `lock=3m|6m|12m`): the lock a worker asks for. It is applied only when it equals `nodeLockByte` (the lock the pool's work really carries); otherwise the status shows the request as NOT applied and counts no bonus.
- `floor=<bps>` (optional, `0..3000`): maximum discount in basis points (`800` = `8%`) a miner will accept when auto-selling locked tranches into open `UnlockDesk` instant-liquidity bids.
- `node src/cli.mjs lmt [--height N] [--json]`: the bonus a reward mined now (or at block N) gets at its redeem height per lock tier, the real lock length in days, and the break-even sell discount.
- Pool status (`status` / `app.mjs`) computes epoch numbers (config `epochBlocks`, default `50000`) and tracks open worker shares per `(quaiAddress, lockByte, epoch)` bucket against `--unlock-desk`. No claim of a lockup bonus is made when mining on a lock-0 public RPC.

## What this program contacts (and what it sends)

The full list. A test (`test/review1.test.mjs`) fails if the source mentions any other host.

| Host | Why | What it sees |
|---|---|---|
| `rpc.quai.network` (or your `quaiRpc` list) | Quai templates and block submits | your IP and your Quai payout address (the template request carries it), your finds |
| `node1/node2.mainnet.hathor.network` (or your `hathorNode` list) | Hathor templates and merged-mined block submits | your IP and the Hathor address (Hartii's, or yours in `own` mode); a found block carries your Quai address as its on-chain tag |
| `explorer-service.mainnet.hathor.network` | `status` shows the Hartii Hathor balance | your IP |
| `api.coingecko.com` | public prices for the earnings view and `profit` | your IP, nothing else |
| `api.blockchain.info`, `api.blockchair.com`, `public-node.rsk.co` | only `hartii-miner profit` baselines | your IP |
| `quaiscan.io`, `explorer.hathor.network` | only printed as links, never fetched | nothing |
| your `--ws` URL (optional) | instant new-block trigger | your IP; nothing is sent except `quai_subscribe` |
| your `notify.command` (optional) | runs a local program, no shell | it receives title, body and tag as three arguments |

Nothing about your workers, hashrate or config is sent anywhere. There is no telemetry and no Hartii server.

**Trust:** the Quai payout address is chosen by the RPC node that builds the template, and it cannot be verified offline (it is inside the sealed header). Whoever answers your `quaiRpc` decides who is paid, so use the default, your own node, or a provider you trust. Plain `http://` is refused for endpoints outside loopback and private networks, because anyone on the path could change the payee. Every template request carries your address; compare the address on `hartii-miner status` and on quaiscan after your first accepted find.

## LAN pool security

- Bind address: `--host 127.0.0.1` for this computer only; `0.0.0.0` (default, ASICs need it) logs a warning unless an allowlist is set. `--allow 192.168.1.0/24,10.0.0.5` lets only those addresses connect (a typo in the list stops startup instead of opening the pool).
- Limits (config `limits`): total connections (2000), per address (64), line size (4096 bytes), messages per second (200), idle (15 min) and a 30 s deadline for authorizing. Violations drop the connection.
- Duplicate-share memory is capped per job, a client that never reads its socket is dropped, fixed `d=` difficulties are clamped, and each GPU session gets its own extranonce byte.
- Every stratum field is validated for type, length and hex shape; worker names are restricted to `A-Za-z0-9_.-`. Input is only ever treated as data: nothing is evaluated, no files are touched on request, no remote commands exist.
- Never forward these ports on your router. There is no authentication in stratum v1 beyond the allowlist.

## Honest profitability

- A laptop CPU earns nothing. The Hathor bonus is a tiny lottery at today's prices (about 7e20 hashes per block; a rented 200 TH/s rig has roughly a 1% chance in 10 hours).
- Quai workshares are the real income and scale with your hashrate. One SHA-256 workshare needs on the order of 1e17 hashes at the time of writing (about 22 minutes at 100 TH/s, about 5 hours at 7 TH/s, and a Bitaxe at 1 TH/s waits about a day and a half); Scrypt and KawPoW workshares are far cheaper. `doctor` prints the live figure for each. A Bitaxe sees a counted workshare rarely and a rack sees them often. Income is lumpy; do not read a single day.
- The reward per workshare, the QUAI price and the Hathor price move; every number in the status table is an estimate, never a promise. The client reports "node accepted the submission" only; it never claims a payment arrived.
- Tests ran on a laptop, where nothing can meet a real target. The Quai and Hathor submit paths are verified against recorded real templates and the nodes' documented rules, not by an accepted mainnet block with the commitment.

## Config (`~/.hartii-miner/config.json`)

```json
{
  "quaiAddress": "0x00...",
  "quaiRpc": ["https://rpc.quai.network/cyprus1"],
  "hathorNode": ["https://node1.mainnet.hathor.network/v1a", "https://node2.mainnet.hathor.network/v1a"],
  "port": 3333, "scryptPort": 3334, "kawpowPort": 3335,
  "mode": "solo", "dryRun": true, "hathor": false, "scrypt": true, "kawpow": true,
  "hathorPayout": "own", "poolFeePercent": 0,
  "hathorGuard": "ab",
  "allow": ["192.168.1.0/24"],
  "cpuThreads": null,
  "notify": { "command": "node /path/to/notify.mjs" },
  "goal": null
}
```

Lists (`quaiRpc`, `hathorNode`) are tried in order with exponential backoff; a block is always submitted to the node that issued the template. `--dry-run` never submits. `--goal N` stops after N accepted network submissions. Jobs are marked clean only when the donor chain's previous hash changes; a new Quai block refreshes work without discarding it (`cleanOnQuaiRoot: true` restores the stricter old rule). Pool mode uses `cleanJobsOn: "height"` instead (see "What you are really mining").

## Under the hood

- Stratum v1 with go-quai's conventions (prevhash word swap, `%08x` fields, diff 1 = 2^32 hashes for SHA, 2^16 for Scrypt), BIP320 version rolling, ntime window of the job time (or now) plus 30 s, 3 s stale grace after a clean job (pool mode: 10 s, but never more than 2 Quai heights behind), hashrate-based vardiff (retarget after 3 shares or 20 s, at most 16x per step).
- Quai: `quai_getBlockTemplate` with the algorithm inside `rules` (a top-level powType is ignored by the node and returns a KawPoW template), submit to `quai_submitShaBlock`, `quai_submitScryptBlock` or `quai_submitKawpowBlock`.
- Hathor: `get_block_template?capabilities=mergedmining`, `Hath` + base block hash in the free coinbase push, the merged-mined block posted to `submit_block` when a share also meets the Hathor target.

## Payout list (for the owner)

`node scripts/hathor-payouts.mjs [--csv]` is read-only: it lists merge-mined blocks paid to the Hartii address, reads each tag, and prints per Quai address the HTR found, 10% of it, the QUAI equivalent and the block ids. It never signs or sends.

## What you are really mining

Read this before you point hash at it. Sources are go-quai files (main branch, read 2026-12-14) and live RPC fields from the same day; details and the numbers are in [docs/pool-research-2026-12-14.md](docs/pool-research-2026-12-14.md).

- The "sha" template is a **Bitcoin Cash format block** (live height about 981,700 = the BCH height, the coinbase carries the `fabe6d6d` aux-PoW marker) and the "scrypt" template a **Litecoin format block**
  (`quai_api.go` `GetBlockTemplate`: rules `sha` selects `SHA_BCH`, `scrypt` selects `Scrypt`; `core/core.go` `SubmitBlock` decodes the 80-byte BCH or LTC header). This is Quai's SOAP: hash done on a donor-chain format is
  counted by Quai as a **workshare**.
- You earn **QUAI**, not BCH, LTC or DOGE. The parent-chain coinbase outputs are part of the template Quai signs and re-checks on submit, so they cannot be pointed at you. This code never submits a donor-chain block.
  Whether the Scrypt template also merge-mines Dogecoin was not verified here.
- The template `target` is the **workshare threshold** itself (`core/headerchain.go` `UncleWorkShareClassification`: `powHash < 2^256 / difficulty`). Every hash below it is a counted workshare (submit status 1);
  SHA and Scrypt submissions are never "blocks". There is nothing above it to chase. Live: one workshare needs about 1.3e17 hashes (a 200 TH/s rig: one every ~11 minutes) and pays about 6.7 QUAI.
- **The reward is locked.** A workshare is paid by a coinbase ETX a few blocks after inclusion and released by the protocol `ConversionLockPeriod` = 241,920 blocks later (about 17 days at the measured 6 s block time) for the default
  lockup byte 0 (`core/state_processor.go` `RedeemLockedQuai`). A pool operator pays out of float or waits.
- **Share age costs money.** The node scales a share's reward by its age against the template's signature time: full up to 3 s, 70% at 30 s (SHA) or 18 s (Scrypt) (`CalculateTimeDiscountedShareReward`). The signature time ticks every ~3 s.
  The pool records the factor of every accepted node submission in `proofs.jsonl` and averages it per worker (`TF` column).
- **Stale shares:** the node still accepts and includes shares built on a template up to 3 Quai blocks old (`WorkShareDistance`, inclusion depth 3, 4 after prime block 1,330,000), so a flush is rarely needed. Measured live, the
  template's seal hash changes about once a second inside one Quai block. Solo already refreshes without flushing (clean only when the donor prevhash changes; `cleanOnQuaiRoot` restores the flush-on-every-seal-hash rule), which agrees with this. Pool mode defaults to `cleanJobsOn: "height"`: flush on a new Quai block, at most one non-flushing refresh per signature tick, nothing for seal-hash-only changes.
- **Lockup bonus (at block 11.62M: +20.06% for a 12-month lock under a lockup contract, fixed at mint; +14.20% for a plain 12-month lock, paid at redeem) cannot be chosen through the public RPC**: see "Lock bonus" below. There is no `lock` option here on purpose.
- **Not proven on mainnet until a real ASIC share is accepted by the node.** Everything above was verified by reading go-quai and by read-only calls to the public RPC; no share from this code has been accepted yet, so the submit path,
  the hash returned by the node (used to find the reward), the ASIC's reaction to the job policy and its ntime behaviour are open.

## Run a pool

Pool mode lets other people point their ASICs at your machine. Read the risks first: **you hold the miners' money.** Every reward lands in one wallet (`poolAddress`), locked for about 17 days, and you pay the miners by hand.
Nothing in this code signs or sends a transaction.

```
node src/cli.mjs init --pool           # writes ~/.hartii-miner/config.json with an EMPTY poolAddress on purpose (KawPoW and Hathor lanes are off in pool mode)
# edit poolAddress (a Quai Cyprus-1 address you control), poolFeePercent if you want to change the 1% default
node src/cli.mjs start --mode pool
node src/cli.mjs pool-status           # workers, PPLNS window, rounds, last submissions (read-only)
node scripts/quai-payouts.mjs          # who is owed what (read-only); add --csv or --json
```

- **Miners** connect to `stratum+tcp://<your-host>:3333` (SHA-256) or `:3334` (Scrypt) with the username `<their Quai address>.<worker>` (password `x` for automatic difficulty). A username without a valid Cyprus-1
  Quai-ledger address is refused (a Qi-ledger address would be paid in Qi; a mixed-case address with a wrong checksum is a typo and is refused too). The worker name is cut to letters, digits, `-` and `_`.
- **Accounting:** every accepted pool share is appended to `shares.jsonl` (weight in "workshare equivalents": SHA and Scrypt shares are comparable). When the node accepts a workshare (status 1) a **round** is appended to `rounds.jsonl`
  (fsynced) with each address's part of the newest `pplnsWindowWorkshares` (default 2) workshares of work, and the fee in force. Files rotate by size (64 MiB, nothing is deleted), survive a crash (a torn last line is skipped) and
  are replayed on restart, so accepted work is never lost and a workshare hash is never paid twice.
- **Fee:** `POOL_FEE_PERCENT` in `src/constants.mjs` (1), overridable with `poolFeePercent`. It is copied into each round.
- **Payouts:** `node scripts/quai-payouts.mjs` reads the rounds, finds each workshare's real reward on-chain (the coinbase ETX that carries the workshare hash), and prints per address the QUAI owed after the fee, split into redeemable and
  still locked, with the block at which it unlocks. Rounds whose reward it cannot find are listed as `pending` or `not-found` and are never guessed (`--assume-reward` exists and labels its numbers ASSUMED; `--no-chain` prints shares only).
  `--mark-paid [--tx <hash>] [--include-locked] [--min <QUAI>]` appends to a local `paid.jsonl` only, so a pair is not listed twice; it never touches the chain.
- **What to expect:** a pool does not raise expected income per hash. A 200 TH/s rig already earns about 130 workshares a day alone; the pool helps smaller rigs (1 TH/s: one workshare per ~36 hours) by smoothing luck, and costs the fee.
- **Safety in pool mode:** the limits of "LAN pool security" apply (allowlist, caps, line size, message rate, idle and unauthenticated deadlines), with 16 connections per IP instead of 64. On top: an IP with 100 invalid shares in a minute is banned for 10 minutes (`banInvalidShares`), fixed `d=` difficulties are capped at the chain's workshare difficulty, and jobs more than 2 Quai heights behind (`maxJobHeightLag`) are stale. The status page (`127.0.0.1:3380`) is read-only (GET only, host-header checked, strict CSP); there is no remote admin. Use `--allow` when only known machines should connect.
- **KawPoW (GPU) is solo-only.** The pool cannot recompute a KawPoW mix hash without the DAG, so a GPU share's difficulty is whatever the miner claims and a miner can grind the claimed mix for cheap fake shares; paying PPLNS on that would pay for work nobody did. The lane is off in pool mode. Its target is also a different number (`CalculateKawpowShareDiff`, a workshare is `<=` that target, and a status-0 `sub` tier exists there): docs/pool-research-2026-12-14.md section 7.
- **First run checklist:** (1) run solo with one ASIC until `hartii-miner proofs` shows a node-accepted workshare (status "valid") and note its `hash`; (2) a few blocks later look for a coinbase ETX whose `input` ends with that hash
  in `quai_getBlockByNumber(<height>.., true).outboundEtxs` (this is the link `quai-payouts` relies on and it is unverified); (3) run pool mode with only your own ASIC under a second address, check `quai-payouts` finds the reward;
  (4) only then take outside miners.

Config keys (all optional unless noted): `mode` (`solo` | `pool`), `poolAddress` (pool, required), `poolFeePercent`, `pplnsWindowWorkshares`, `dataDir`, `statusHost` / `statusPort`, `cleanJobsOn` (`donor` = the solo default, `quairoot`, `height` = the pool default), `minJobIntervalMs`, `staleGraceMs` (pool: 10 s), `maxJobHeightLag` (2), `banInvalidShares`, and the existing `allow` / `limits`. For an own Quai node, put it first in `quaiRpc` and set `quaiWs`.

## HashGate Hardware Pass (`--hashgate-pass`) & Scrypt Stratum (`:3334`)

`hartii-miner` v0.10.0 adds an opt-in loopback **HashGate Hardware Pass** daemon (`127.0.0.1:8402`) and verifies full Stratum compatibility with HashGate gateways (`--stratum tcp://127.0.0.1:3334`):

```bash
# Run alongside the local Quai Stratum pool:
node src/cli.mjs start --hashgate-pass

# Or run standalone without the Stratum pool:
node src/cli.mjs hashgate-pass --hashgate-port 8402
```

- **Endpoints:** `POST /pair`, `GET /status`, `POST /solve` (`quai/scrypt-v1` via Node `crypto.scryptSync(N=1024,r=1,p=1)` and `quai/sha256d-v1`).
- **Security:** strictly bound to loopback (`127.0.0.1` / `::1` / `localhost`), DNS-rebinding `Host` header check, strict HTTPS/loopback `Origin` allowlist, ZERO wildcard CORS (`Access-Control-Allow-Origin: *` is never emitted), constant-time pairing token validation with brute-force rate limiting, origin-scoped HMAC grants, single-flight solve lock, per-origin/global hash & solve rate budgets, per-solve iteration caps, and hard solve timeouts.
- **Scrypt Stratum `:3334`:** a HashGate gateway pointed at `--stratum tcp://127.0.0.1:3334` receives live Quai Scrypt templates (`mining.notify`, 4-byte `extraNonce1`) and submits solved visitor PoW shares directly via `mining.submit`.

## Other merge-mined coins (researched, not added)

Namecoin, Fractal Bitcoin, Syscoin, Elastos and Rootstock were researched on 2026-12-14 for mainnet. None has a public
endpoint for merged-mining work (each needs its own full node), and together they add about +0.03% of income per TH.
Hathor stays the only extra lane. Details, endpoints checked and numbers: [docs/aux-chains-research-2026-12-14.md](docs/aux-chains-research-2026-12-14.md).

## Known limits

- The Quai payee is whatever the RPC node puts in the template (see Trust above); the client cannot check it offline.
- If a submit's first answer is lost and the retry meets "already known", the log says the node already had it (we cannot tell which tier it was).
- Never seen: a real Scrypt ASIC, a real KawPoW GPU, or an accepted mainnet block with the Hathor commitment.
- The SHA and Scrypt template `target` is the workshare threshold itself (strict `<`, status 1, never a block): go-quai `core/headerchain.go` `UncleWorkShareClassification` and `core/slice.go` `ReceiveWorkShare`. The node refuses about 1 in 20,000 target hits because it rounds the target up slightly. KawPoW differs (`<=` against `CalculateKawpowShareDiff`, a `sub` tier below it); see docs/pool-research-2026-12-14.md.
- Pool mode and its payout tool have never seen a real ASIC share or a real reward ETX; see the first-run checklist under "Run a pool".

MIT, Hartii Labs.
