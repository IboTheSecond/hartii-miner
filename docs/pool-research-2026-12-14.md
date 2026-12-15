# Quai SOAP pool research (2026-12-14)

Every claim below names its source: a go-quai file and function (main branch, read 2026-12-14), or a field the public Quai RPC
(`https://rpc.quai.network/cyprus1`, mainnet, zone Cyprus-1) returned on that day. Where something could not be verified it says so.
Nothing here was submitted to mainnet: only read-only RPC calls were made.

## 1. What `target` in the template means

- `quai_getBlockTemplate` (`quai_api.go`, `MarshalAuxPowTemplate`) fills `target` with `common.GetTargetInHex(wo.WorkObjectHeader().ShaDiffAndCount().Difficulty())`
  for SHA, the same with `ScryptDiffAndCount()` for Scrypt. It is **not** the donor chain's `bits` target (`bits` is returned separately).
- The node classifies a submission in `HeaderChain.UncleWorkShareClassification` (`core/headerchain.go`): for SHA and Scrypt it computes
  `workShareTarget = 2^256 / ShaDiffAndCount().Difficulty()` (resp. Scrypt) and returns `Valid` when `powHash < workShareTarget` (strict). It never returns
  `Block` for SHA or Scrypt. `Slice.ReceiveWorkShare` (`core/slice.go`) repeats the check and answers "workshare does not satisfy the target" otherwise.
- So the template `target` **is** the workshare threshold, and a submission is status 1 ("valid", a counted workshare), never 2, never 0, on these two lanes.
  Every hash below `target` is worth submitting; nothing above it is. There is no separate "block tier" to chase on SHA or Scrypt.
- Live check: `quai_getMiningInfo` returned `shaDifficulty = 129895383062795628`; `2^256 / shaDifficulty` = `0x8e0327...`, the template target was `0x8e0500...`:
  the template rounds up by about 0.005%, so about 1 in 20,000 target-meeting hashes is refused by the node. Harmless (one refused RPC call).
  The pool compares with strict `<` like the node.
- One workshare costs on average `shaDifficulty` hashes (1.30e17 that day) = 3.0e7 stratum difficulty (stratum diff 1 = 2^32 hashes). A 200 TH/s rig finds one about every
  11 minutes. The share difficulty handed to a worker is capped at that value (`diffCap`), so every workshare is also a counted pool share.

## 2. What a workshare pays, and what discounts it

- Base reward per workshare = `(baseBlockReward + 2 * avgTxFees) / (ExpectedWorksharesPerBlock + 1)` (`quai_api.go` `GetMiningInfo`; `consensus/misc/rewards.go`
  `CalculateWorkShareRewardBase`, no algorithm argument: SHA and Scrypt pay the same per workshare). Live `workshareReward` = 6.71 QUAI; a coinbase ETX in a live
  block carried `0x5d20e2c01cde6516` = 6.71 QUAI.
- `core/worker.go` (reward loop): the SHA/Scrypt reward is multiplied by `Count / validCount` of the lane (an uncle-rate correction).
- Age discount (`core/headerchain.go` `CalculateTimeDiscountedShareReward`, params `NewShareLivenessTimeForSha = 30`, `ShareLivenessTime = 18`,
  `NoPenaltyTimeThreshold = 3`, `UnlivelySharePenalty = 70`): with `age = share ntime - signature time in the template coinbase`, the reward factor is 100% up to 3 s,
  70% at 30 s (SHA) or 18 s (Scrypt), linear in between. The pool reads the signature time from every template (`ExtractSignatureTimeFromCoinbase`, mirrored in
  `src/quai/coinbase-check.mjs`), records the factor in `proofs.jsonl` and shows a per-worker average on the status page (`TF`).
- Measured live (8 samples 1.5 s apart): the signature time (`curtime`) ticks every 3 s.

## 3. Stale shares: what the node still accepts

- `Core.SubmitBlock` (`core/core.go`) finds the pending block body by `keccak(sealHash, signatureTime)` in an LRU of 1000 bodies (`core/worker.go`
  `pendingBlockBodyLimit`), so a share on an older template is looked up successfully for a long time.
- The share is only **included** if its parent is within the inclusion depth of the including block: `HeaderChain.WorkShareDistance` (`core/headerchain.go`),
  `WorkSharesInclusionDepth = 3`, `NewWorkSharesInclusionDepth = 4` from prime block `InclusionDepthChangeBlock = 1,330,000` (live prime terminus 2.57M, so 4).
  Working through the ancestor loop, a share whose template parent is more than 3 Quai blocks behind the tip is refused for inclusion.
  The pool therefore keeps old jobs submittable only while they are at most 2 Quai heights behind (one block of margin) and at most 10 s after a flush.
- Measured live (8 samples, 1.5 s apart, same Quai height): `quairoot` (the seal hash) changed in almost every sample, `coinb1`/`merkleroot` with it, while `curtime` ticked
  every 3 s. The seal hash moves whenever the node's pending header changes (new workshares are included in it), about once a second, far more often than a Quai
  block (about 6.0 s measured, `avgBlockTime`). A pool that flushes the ASIC (`clean_jobs=true`) on every `quairoot` change therefore flushes about every second for no
  benefit: shares on the previous seal hash remain valid. The 0.3.1 solo rule (clean only when the donor prevhash changes; `cleanOnQuaiRoot` restores flush-on-seal-hash) already avoids that. Pool mode defaults to `cleanJobsOn: "height"` (flush on a new Quai block,
  a non-flushing refresh on each new signature time, nothing for seal-hash-only changes).
  **Unproven on a real ASIC**: whether an ASIC pays a switching penalty per flush is firmware dependent and was not measured.
- The WebSocket trigger (`quai_subscribe newHeads`, `src/quai/ws-trigger.mjs`) fires per Quai block (about 6 s). With the rules above it only matters for
  the flush moment; the 400 ms poll already catches every 3 s signature tick. It stays optional.

## 4. Where the reward appears on-chain, and the lockup

- A workshare included in block N is paid by a **coinbase ETX** in a later block of the zone: `outboundEtxs`, `etxType 0x1`, `to` = the share's coinbase (the address
  given in `quai_getBlockTemplate`), `value` = the reward, `input` = 1 lockup byte + the 32-byte workshare hash (`core/worker.go`, the `1+common.HashLength` data layout;
  verified on live block 0xb1541d: the ETX hash matched a workshare listed three blocks earlier).
- `quai_getCoinbaseTxForWorkShareHash(hash)` exists (`quai_api.go`) but the public endpoint answered "no block found for workshare hash" for every hash tried.
  `scripts/quai-payouts.mjs` tries it first and falls back to scanning the blocks after each round for the ETX whose hash matches the `hash` the node returned from the submit.
  **Unproven**: that the `hash` returned by `quai_submitShaBlock` (`wo.Hash()`) equals the hash inside the ETX needs one real accepted share to confirm. Unmatched rounds are
  reported as `not-found`, never guessed.
- The reward is locked: a Quai-ledger coinbase with data `lockup byte + hash` has receipt status `Locked`, and `RedeemLockedQuai` (`core/state_processor.go`) releases it
  `params.LockupByteToBlockDepth[lockupByte]` blocks after the block that carries the ETX: byte 0 = `ConversionLockPeriod` = 2 weeks = 241,920 blocks (14 days at the protocol's 5 s
  constant, about 17 days at the measured 6.0 s). A pool pays from float or waits.
- Lockup bonus: bytes 1..3 lock for 3, 6, 12 months and multiply the redeemed value by `LockupByteToRewardsMultiple` (first year 103,500 / 110,000 / 125,000 per 100,000, decaying linearly to
  100,218 / 100,625 / 101,562 over years 1..5, `params.CalculateLockupByteRewardsMultiple`; none before block `2 * BlocksPerMonth`).
  At block 11,621,428 that is +2.81% / +8.03% / +20.06%, and it shrinks every day. Correction (2026-12-15): go-quai applies the multiple at the REDEEM height, so those figures are what locks maturing at 11.6M receive; a reward mined at 11.62M and locked now pays +2.60% / +6.86% / +14.20% at redeem (`lockBonusBps` in `src/pool/lmt.mjs`) (`lockupBonusPct` in `src/quai/rewards.mjs`, tested against these numbers).
- **Not selectable through `quai_getBlockTemplate`.** `BlockTemplateRequest` has no lock field and `GetBlockTemplate` calls `GetPendingHeader(powId, coinbase, []byte{}, 0)`; with
  `lock == 0` `Slice.GetPendingHeader` keeps the pending header's own lock, which comes from the serving node's configuration (`worker.go` `coinbaseLockup`). Live workshares
  all showed `lock: 0x0`. A `lock` option would be a lie on the public RPC, so none was added. The bonus is only reachable by running your own go-quai node with a lockup configured.

## 5. Payout accounting design

- Share weight = difficulty * hashes-per-difficulty / hashes-per-workshare, i.e. "expected workshares of work", which makes SHA and Scrypt shares comparable.
- PPLNS: when the node accepts a workshare, the reward is split over the newest shares totalling `pplnsWindowWorkshares` (default 2) workshares of work. Two is the usual
  rule of thumb for PPLNS (a window of about twice the work needed per reward event); it is a convention, not a derived optimum.
- The fee is `POOL_FEE_PERCENT` (1) unless `poolFeePercent` is set; it is copied into every round, so history cannot be rewritten by a later config change.
- Worth saying plainly: at ASIC scale a solo miner already earns workshares often (200 TH/s: about 130 a day), so a pool smooths little there; it helps small rigs
  (1 TH/s: one workshare per ~36 h). A pool cannot raise expected income per hash above solo mining: the protocol sets it; the fee only subtracts.

## 6. Not verified

- No real ASIC share has been accepted by the node through this code. Status values, the ETX hash match (section 4), the ASIC reaction to the job policy (section 3) and ASIC ntime rolling
  behaviour (section 2) are all code-read or measured on templates only.
- Whether the Scrypt template also merge-mines Dogecoin was not checked; do not count on it. A donor-chain block (a hash that also meets the BCH or LTC network target) is not
  submitted anywhere by this code; the parent coinbase outputs are part of the template the Quai network signs and re-checks (`core/core.go` SubmitBlock, `VerifySignature`).

## 7. KawPoW (GPU) lane: why it is not pooled

- Template `target` for KawPoW is `GetTargetInHex(CalculateKawpowShareDiff(header))` (`quai_api.go` `MarshalAuxPowTemplate`), where
  `kawpowShareTarget = (8 * 2^32 + 2^32) - min(shaCount, shaTarget) - min(scryptCount, scryptTarget)` and the share difficulty is
  `difficulty * 2^32 / kawpowShareTarget`, discounted when Quai's difficulty nears Ravencoin's (`core/headerchain.go`). It moves with the SHA and Scrypt share counts, not only with
  the block difficulty.
- The classification differs from SHA and Scrypt (`CheckIfValidWorkShare`, `core/poem.go`): `Valid` when `powHash <= 2^256 / CalculateKawpowShareDiff` (non-strict), `Sub` (status 0) when it only meets the
  lower `WorkShareThreshold`, and a full block (status 2) via `VerifySeal`. So KawPoW has all three statuses, SHA and Scrypt only status 1.
- Same weight model would fit (`2^256 / (target + 1)` hashes per workshare), but **shares cannot be trusted**: the pool cannot recompute the KawPoW mix hash without the multi-GB DAG, so
  the "share hash" it accounts is `final(header, nonce, claimed mix)` and a miner can choose the mix freely. PPLNS on that would pay for work nobody did. Only a chain-target hit is
  verified (by the node). The lane is therefore solo-only; in pool mode it is switched off. A KawPoW pool would need a DAG-holding verifier (sampled full verification of shares), which is not built.

## 8. Reconciliation with the 0.3.1 code base (2026-12-14)

| Topic | 0.3.1 said or did | Sourced finding | Result |
|---|---|---|---|
| Template `target` | README: "relationship is not documented" | It is the workshare threshold, strict `<` on SHA/Scrypt (section 1) | README fixed; stratum server now uses `<`; KawPoW (`<=`) left to its own lane |
| Share age | not mentioned | Reward factor 100% to 3 s, 70% at 30 s / 18 s (section 2) | recorded per share and per worker, documented |
| Clean jobs | clean only when the donor prevhash changes; `cleanOnQuaiRoot` opts back in | Seal hash changes about once a second (section 3); flushing on it is waste | 0.3.1's rule agrees with the finding and stays the solo default; pool defaults to `height` |
| Lock bonus | README: "figures not verified", no lock option | Not selectable via `quai_getBlockTemplate`; bonus formula and today's numbers (section 4) | README keeps its position and now cites the source and the formula |
| Stale loss model | labelled an upper bound | Agrees: shares up to 3 blocks old still count (section 3) | unchanged |
| Address checksum, stratum limits, vardiff, notifier, websocket trigger, earnings view | implemented in 0.3.1 | n/a | 0.3.1's implementations are used as they are; pool mode only adds hooks |
