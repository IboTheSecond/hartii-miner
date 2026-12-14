# Hartii Miner

Open source (MIT), zero dependencies, Node 20+. It is a small mining pool that runs on your own machine. Your SHA-256 ASICs on the LAN connect to it, and it mines two chains with the same hash:

- **Quai**, through SOAP SHA work from the public Quai RPC. Block rewards go to **your** Quai address.
- **Hathor (HTR)**, merge-mined by putting the Hathor commitment in the same coinbase.
- Bonus lane: Scrypt work for Quai (port 3334), no merge coin.

> **Hathor merge-mined to Hartii; you earn 10% of the Hathor your machines find, paid in QUAI.**

## The deal, in plain words (nothing hidden)

- Quai: no fee. The `coinbase` of the Quai template is your address.
- Hathor: every client mines Hathor to ONE built-in Hartii address, `HS7GBbGjgXMgkqZ9Jhb8deSfNkuiv1QuQK`. Each Hathor block your machines find carries your Quai address in its public `data` field (`hm1` + the 20 address bytes). Anyone can read who found a block on-chain.
- You earn 10% of the HTR your own blocks found, paid in QUAI by Hartii at the HTR/QUAI price at payout time. The percentage is one constant: `HATHOR_MINER_SHARE_PERCENT` in `src/constants.mjs`. The payout is a manual, owner-signed transfer: no automatic payments exist in this code.
- Be realistic: the Hathor bonus is a tiny lottery at today's prices. A Hathor block needs about 7e20 hashes; even a rented 200 TH/s rig has roughly a 1% chance in 10 hours, and at about 0.002 USD per HTR the expected bonus is worth almost nothing. Quai is the real lane.
- A laptop CPU earns nothing. The built-in CPU miner exists only to test the pool.
- The Hathor lane has not been exercised on mainnet. Everything is verified against hathor-core's rules in tests and against the live templates, but no live block was submitted. The Quai submit path is also unproven on mainnet (the free-push coinbase edit is code-read, not tested by a real accepted block).
- The client never claims payment. It reports "node accepted the submission" only.

## Install and run

```
node --version          # 20 or newer
git clone <this repo> && cd hartii-miner
node src/cli.mjs init   # writes ~/.hartii-miner/config.json
# edit quaiAddress (a Quai Cyprus-1 address, 0x00...), then:
node src/cli.mjs start
node src/cli.mjs status # last status + Hartii Hathor address balance (read-only)
node src/cli.mjs test   # offline self-test: pool + bundled CPU miner, nothing sent anywhere
node --test test/*.test.mjs
```

(`npm i -g .` also gives the `hartii-miner` command.)

## Connect an ASIC

| Setting | Value |
|---|---|
| URL | `stratum+tcp://<this-machine-LAN-ip>:3333` (SHA-256) or `:3334` (Scrypt) |
| Worker | `<your Quai address>.<name>` e.g. `0x00...abcd.rig1` |
| Password | `d=<difficulty>` for a fixed difficulty, or anything (`x`) for automatic vardiff |

Open the port in your firewall for your LAN only. Do not expose it to the internet. The pool pays to the address in your config; the worker address is only a label.

## Config (`~/.hartii-miner/config.json`)

```json
{
  "quaiAddress": "0x00...",
  "quaiRpc": "https://rpc.quai.network/cyprus1",
  "hathorNode": "https://node1.mainnet.hathor.network/v1a",
  "port": 3333,
  "scryptPort": 3334,
  "startDifficulty": 1024,
  "hathor": true,
  "scrypt": true,
  "goal": null,
  "notify": { "command": ["node", "/path/to/notify.mjs"] }
}
```

- `goal`: stop after N network submissions accepted by the Quai or Hathor node. `null` or `--goal forever` runs until Ctrl+C.
- `notify.command` is off by default. When set, it is run (no shell) with `title body tada` whenever a Quai submit or a Hathor block is accepted, with an explorer link in the body.
- `--dry-run` never submits anything.

## What it does under the hood

- Stratum v1 server with the conventions of go-quai's own stratum (prevhash word swap, `%08x` fields, diff 1 = 2^32 hashes for SHA). Vardiff or a fixed `d=`. BIP320 version rolling. Every share is checked locally and accepted or rejected with a reason.
- Quai: polls `quai_getBlockTemplate` with `rules: ["sha"]` (the algorithm goes inside `rules`; a top-level `powType` is ignored by the node and returns a KawPoW template). When a share's hash is below the template `target`, it submits header + coinbase to `quai_submitShaBlock` (`quai_submitScryptBlock` for Scrypt).
- Hathor: reads `get_block_template?capabilities=mergedmining`, puts `Hath` + the Hathor base block hash into the 42-byte free push of the Quai coinbase (extranonce1 2 bytes, extranonce2 4 bytes), recomputes the merkle root, and when a share is also below the Hathor target, posts the merged-mined block to `submit_block`. Only genuine target-meeting shares are ever submitted.
- Hathor blocks accept a free `data` field up to 100 bytes (`BLOCK_DATA_MAX_SIZE`); we use 23 bytes for the tag.

## Payout list (for the owner)

`node scripts/hathor-payouts.mjs [--csv]` is read-only. It lists merge-mined blocks paid to the Hartii address, reads each tag, and prints per Quai address: HTR found, 10% of it, the QUAI equivalent at the HTR/QUAI price read from CoinGecko (prices and time recorded in the output), and the block ids. It never signs or sends.

## Other merge-mined coins (researched, not added)

Namecoin, Fractal Bitcoin, Syscoin, Elastos and Rootstock were researched on 2026-12-14 for mainnet. None has a public
endpoint for merged-mining work (each needs its own full node), and together they add about +0.03% of income per TH.
Hathor stays the only extra lane. Details, endpoints checked and numbers: [docs/aux-chains-research-2026-12-14.md](docs/aux-chains-research-2026-12-14.md).

## Known limits

- The relationship between the template `target` and Quai's workshare/block tiers is not documented; we submit when the hash meets `target` and let the node classify it.
- The Scrypt lane runs on the same logic but has never seen a real Scrypt ASIC.
- No KawPoW lane yet.
- Share window, hashrate and the "expected values" in the table are estimates, not promises.

MIT, Hartii Labs.
