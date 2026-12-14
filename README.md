# Hartii Miner

Open source (MIT), zero dependencies, Node 20+. A small mining pool that runs on your own machine. Your ASICs and GPUs connect to it and it feeds them Quai work straight from the public Quai RPC. You do not need to run a Quai node and nothing in Quai has to be forked.

| Your hardware | Port | What the hash earns |
|---|---|---|
| SHA-256 ASIC (Antminer, Bitaxe, ...) | 3333 | Quai workshares and blocks, plus a free Hathor (HTR) lottery ticket on the same hash |
| Scrypt ASIC | 3334 | Quai workshares and blocks. No merge coin |
| GPU (KawPoW) | 3335 | Quai workshares and blocks. No merge coin exists for KawPoW |
| CPU (`--cpu-threads`) | local | Only proves the pool works. A CPU will not meet a real target |

> **Hathor merge-mined to Hartii; you earn 10% of the Hathor your machines find, paid in QUAI.** (Or mine Hathor to your own address, see `hathorPayout` below.)
>
> In plain numbers: **Quai: 100% of what your hash earns goes to your own Quai address, Hartii takes nothing from it.** Hathor (SHA-256 only, `hathorPayout: "hartii"`): Hartii keeps 90% of the Hathor your hash finds and pays you 10% in QUAI. If you do not want that trade, use `"own"` or `--no-hathor`; your Quai income is the same either way.

## Quick start

You need [Node.js 20 or newer](https://nodejs.org) and your Quai Cyprus-1 address (starts `0x00`, mixed upper/lower case exactly as your wallet shows it: the Quai RPC rejects an all-lowercase address, and the miner tells you the right spelling).

**Windows (PowerShell)**
```
node --version
git clone <this repo>; cd hartii-miner
node src/cli.mjs init
notepad $HOME\.hartii-miner\config.json     # set quaiAddress (init leaves it empty; the miner will not start without it)
node src/cli.mjs doctor
node src/cli.mjs start --allow 192.168.1.0/24
```

**Linux and macOS**
```
node --version
git clone <this repo> && cd hartii-miner
node src/cli.mjs init
${EDITOR:-nano} ~/.hartii-miner/config.json   # set quaiAddress
node src/cli.mjs doctor
node src/cli.mjs start --allow 192.168.1.0/24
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

`--cpu-threads 4` or `--cpu-threads auto` (every core) starts the bundled miner against your own pool. It uses a JS midstate double-SHA-256 that measured about 4-5x faster than node:crypto on this code base (the first 64 bytes of the header never change; node:crypto's per-call cost dominates for such small inputs). WebAssembly was not built: no toolchain is allowed in this repo and the JS version already beats node:crypto. Honest expectation: a CPU is a few MH/s, a real target needs tens of TH; the CPU lane will not earn anything.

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

## Lock bonus (coinbase lockup)

go-quai pays a bonus when a coinbase is locked for 3, 6 or 12 months (multipliers 1.035, 1.10 and 1.25 in the first-year parameters; the current decaying figures can be lower and are not verified here). The lock byte is chosen **by the node when it builds the block body**. The public `quai_getBlockTemplate` calls the node with lock 0 hard-coded; only go-quai's built-in stratum passes a per-worker `lock=` from the password. A miner using the public RPC cannot set it, so Hartii Miner does not offer per-worker `lock=N`. To use it you need your own go-quai node started with `--node.coinbase-lockup` (and a lockup contract address), and then to point `quaiRpc` at that node. No claim of a bonus is made anywhere else in this program.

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
  "hathor": true, "scrypt": true, "kawpow": true,
  "hathorPayout": "hartii",
  "hathorGuard": "ab",
  "allow": ["192.168.1.0/24"],
  "cpuThreads": null,
  "notify": { "command": "node /path/to/notify.mjs" },
  "goal": null
}
```

Lists (`quaiRpc`, `hathorNode`) are tried in order with exponential backoff; a block is always submitted to the node that issued the template. `--dry-run` never submits. `--goal N` stops after N accepted network submissions. Jobs are marked clean only when the donor chain's previous hash changes; a new Quai block refreshes work without discarding it (`cleanOnQuaiRoot: true` restores the stricter old rule).

## Under the hood

- Stratum v1 with go-quai's conventions (prevhash word swap, `%08x` fields, diff 1 = 2^32 hashes for SHA, 2^16 for Scrypt), BIP320 version rolling, ntime window of the job time (or now) plus 30 s, 3 s stale grace after a clean job, hashrate-based vardiff (retarget after 3 shares or 20 s, at most 16x per step).
- Quai: `quai_getBlockTemplate` with the algorithm inside `rules` (a top-level powType is ignored by the node and returns a KawPoW template), submit to `quai_submitShaBlock`, `quai_submitScryptBlock` or `quai_submitKawpowBlock`.
- Hathor: `get_block_template?capabilities=mergedmining`, `Hath` + base block hash in the free coinbase push, the merged-mined block posted to `submit_block` when a share also meets the Hathor target.

## Payout list (for the owner)

`node scripts/hathor-payouts.mjs [--csv]` is read-only: it lists merge-mined blocks paid to the Hartii address, reads each tag, and prints per Quai address the HTR found, 10% of it, the QUAI equivalent and the block ids. It never signs or sends.

## Other merge-mined coins (researched, not added)

Namecoin, Fractal Bitcoin, Syscoin, Elastos and Rootstock were researched on 2026-12-14 for mainnet. None has a public
endpoint for merged-mining work (each needs its own full node), and together they add about +0.03% of income per TH.
Hathor stays the only extra lane. Details, endpoints checked and numbers: [docs/aux-chains-research-2026-12-14.md](docs/aux-chains-research-2026-12-14.md).

## Known limits

- The Quai payee is whatever the RPC node puts in the template (see Trust above); the client cannot check it offline.
- If a submit's first answer is lost and the retry meets "already known", the log says the node already had it (we cannot tell which tier it was).
- Never seen: a real Scrypt ASIC, a real KawPoW GPU, or an accepted mainnet block with the Hathor commitment.
- The relationship between the template `target` and Quai's workshare/block tiers is not documented; we submit when the hash meets `target` and let the node classify it.

MIT, Hartii Labs.
