# Changelog

## 0.4.2 (2026-12-15)

- Fix: LMT tranches on a desk use go-quai's contract-layout lock, where the bonus is applied at the MINT block (state_processor.go: CalculateCoinbaseValueWithLockup before vm.AddNewLock) and fixed: +20.06% for a 12-month lock at 11.62M. 0.4.1 applied the plain-lock redeem-height rule (+14.20%) to every tranche. `lockBonusBps(lockByte, mintHeight, { contractLayout })` now covers both (default: contract layout); `lmt` shows both.

## 0.4.1 (2026-12-15)

- Fix: the LMT module used fixed lock bonuses (+2.88% / +8.23% / +20.58%) taken at the mint height. go-quai applies the lock multiple at the redeem height, so a reward mined at block 11.62M and locked now pays +2.60% / +6.86% / +14.20%, shrinking every block. `lockBonusBps(lockByte, mintHeight)` now computes it from the protocol formula; `lmt` CLI reads the live height (or `--height`) and shows the real lock length in days (~467 days for "12 months").
- Fix: a worker's `lock=` request no longer counts a bonus unless the pool's work really carries that lock (`nodeLockByte`, default 0: the public RPC builds lock-0 work). The status shows such requests as NOT applied.
- Docs: README lock-bonus section, `floor` range (0..3000), `lock=` values and `lmt` flags match the code.

## 0.4.0 (2026-12-14)

Pool mode, on top of 0.3.1. Solo stays the default and behaves as in 0.3.1 (one change that applies to both: SHA and Scrypt share hits use a strict `<`, as the node does).

- New: `mode: "pool"`: the template coinbase is a pool wallet (`poolAddress`), usernames are `<quaiAddress>.<worker>` (checksum-validated, Qi-ledger addresses refused), PPLNS rounds (window 2 workshares) in crash-safe rotating JSONL ledgers (`shares.jsonl`, `rounds.jsonl`), `POOL_FEE_PERCENT = 1` (override `poolFeePercent`, copied into every round).
- New: `scripts/quai-payouts.mjs`: read-only payout list from the on-chain coinbase ETXs, lockup aware; `--csv`, `--json`, `--mark-paid` (local file only).
- New: read-only status page and `/api/status` on 127.0.0.1:3380, `hartii-miner pool-status`, per-worker 1m/15m hashrate, share rate, stale/invalid counts, best share, average share-age factor.
- New: `cleanJobsOn` (`donor` = 0.3.1 rule, `quairoot` = `cleanOnQuaiRoot`, `height` = pool default), pool stale guard (10 s grace, at most 2 Quai heights behind), ban after repeated invalid shares.
- Pool mode uses 0.3.1's address checksum, connection policy, vardiff, notifier and websocket trigger unchanged. The KawPoW and Hathor lanes are off in pool mode (GPU shares cannot be verified without the DAG).
- Docs: README "What you are really mining" and "Run a pool"; lock-bonus and known-limits text now cite go-quai sources; docs/pool-research-2026-12-14.md.
- Still unproven: a real ASIC share accepted by the node, the reward-hash match used by the payout tool, the ASIC's reaction to the job policy.

## 0.3.1 and earlier

See the git history (0.3.1: review passes on payee correctness, endpoint trust, terminal safety, Hathor guard, websocket trigger, share-loss leaks, stratum limits, notifier; 0.3.0: KawPoW lane, LAN pool security, address checksum, CPU lane, Hathor payout modes, doctor, earnings view).
