# Other SHA-256 merge-mined coins: researched, not added (2026-12-14, mainnet)

Question: can Hartii Miner stack more merge-mined coins on the same hash, next to Quai (parent, SOAP SHA
template from the public Quai RPC) and Hathor, **without running any node of our own**?

Answer: **no, not today.** Hathor is the only auxiliary chain whose public mainnet node exposes merged mining.
The coins below would accept a Quai SHA parent in principle, but none of them has a public endpoint that hands
out or accepts merged-mining work, and together they are worth about +0.03% of a BTC-only rig.

## Can a Quai SHA parent carry it? Is there a public endpoint?

| Coin | Accepts a non-Bitcoin parent header? | Public merged-mining endpoint (no own node, no sign-up)? | Checked |
|---|---|---|---|
| Hathor (HTR) | Yes, already used by this miner | Yes: `node1.mainnet.hathor.network/v1a/get_block_template?capabilities=mergedmining` returned a template | 2026-12-14 |
| Namecoin (NMC) | Yes: `auxpow.cpp` checks the parent PoW and the merkle branch, with no link to the Bitcoin chain | No public `getauxblock`/`createauxblock` | 2026-12-14 |
| Fractal Bitcoin (FB) | Yes: same AuxPoW code, strict chain ID. Only about 1 block in 3 is merge-mined (`nPowTargetSpacingAuxPow` = 90 s) | No | 2026-12-14 |
| Syscoin (SYS) | Yes: chain ID 16, strict | No | 2026-12-14 |
| Elastos (ELA) | Probably: docs say Namecoin-style merged mining, chain ID 1224. Parent checks not read in source | No: `api.elastos.io/ela` answers `createauxblock` with "Method not allowed"; docs say you need your own node with RPC on | 2026-12-14 |
| Rootstock (RSK) | Probably; the validation code was not read. Open question: whether a Quai coinbase meets RSK's "tag in the last output" rule | No: `public-node.rsk.co` says `mnr_getWork` is not available; `rpc.mainnet.rootstock.io` needs an API key | 2026-12-14 |

## What they are worth (USD/day per 100 TH/s, average of 5 cross-checked passes, 2026-12-14)

| Coin | USD/day per 100 TH/s |
|---|---|
| BTC (for scale) | 2.170 |
| QUAI, SHA lane (this miner) | 2.22 (range 0.58 to 2.80, depending on block time and hashrate source) |
| FB | 0.000415 |
| HTR | 0.000165 |
| NMC | 0.0000563 |
| RSK (fees only) | 0.0000467 |
| ELA | 0.0000136 |
| SYS | 0.0000005 |
| **All six auxiliary coins** | **0.000697 (about +0.03% over BTC)** |

Inputs (prices, network hashrate, rewards) came from CoinGecko, miningboard, mempool.space, mempool.fractalbitcoin.io,
Kryptex, blockchair, WhatToMine, quaiscan, the Hathor mainnet node and the Syscoin status API, read on 2026-12-14.
Sources that disagreed by more than 10% are flagged and averaged; the NMC CoinGecko price was stale and replaced.
Prices move. Re-run `node src/cli.mjs profit` for live Quai and Hathor numbers.

## What this means for the design

- The real income on the same hash is **the Quai SHA lane itself**, about as much per TH as Bitcoin. Every other
  merge-mined SHA coin combined is a rounding error next to a pool fee.
- Adding NMC, FB, SYS, ELA or RSK would require running each chain's full node, so this repository does not add them.
  If a public merged-mining endpoint appears for one of them, add it the way the Hathor lane works: a
  commitment in the Quai coinbase free push, submitted only when a share meets that chain's own target.
  Stacking several AuxPoW chains needs one merged-mining merkle root and each chain's chain ID. The coinbase
  scriptSig is limited to 100 bytes, and Hathor's tag already uses part of it.
