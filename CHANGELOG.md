# Changelog

## 0.11.0 (2026-12-18)

- Live UnlockDesk v2 pin (`src/quai/ledger-advisor.mjs`): updated `LIVE_UNLOCK_DESK_ADDRESS` to Cyprus-1 `UnlockDesk` v2 (`0x0073d63dF79E11AF570C08E83ac7F59d995582bF`, block `11,671,310`, `13,051` bytes, `keccak256 0x67229faad011ba4ffe3830bc23bf44eb0faa3753c98b4340d52bb119e173e734`). Deprecated v1 hash (`0x20ad7c1e...a607`) moved to `LEGACY_UNLOCK_DESK_CODE_HASHES` so `verifyUnlockDeskCode()` warns cleanly (`status: 'unlockdesk-legacy'`) while still rejecting arbitrary stubs.
- Hardware Pass midstate SHA-256d + non-blocking solver (`src/hashgate-pass.mjs`): switched `quai/sha256d-v1` to `HeaderScanner` midstate + top-32-bit pre-filter (4-5x faster than per-nonce `node:crypto`, zero BigInt churn on misses), added top-32-bit filter for Scrypt, and made `#solveNative()` yield cooperatively via `setImmediate` so `GET /status` and `POST /pair` stay responsive mid-solve.
- WebSocket silent-drop watchdog (`src/quai/ws-trigger.mjs`): added `idleTimeoutMs` (default `90 s`) resetting on every frame and forcing reconnect if a remote WS node silently drops TCP without sending FIN.
- Multi-lane `/health`, Prometheus metrics & status dashboard (`src/status-server.mjs`): `/health` now checks every enabled lane (`quai`, `quaiScrypt`, `quaiKawpow`); added `hartii_miner_shares_efficiency_ratio`, `hartii_miner_best_diff`, and `hartii_miner_hashgate_active_solves` to `/metrics`; updated read-only dashboard HTML with Lane Health, Efficiency %, and HashGate Hardware Pass status.

## 0.10.0 (2026-12-18)

- HashGate Hardware Pass (`src/hashgate-pass.mjs`, `src/app.mjs`, `src/cli.mjs`, `src/ui.mjs`, `src/status-server.mjs`): added opt-in `--hashgate-pass` (and standalone `hartii-miner hashgate-pass`) running a zero-dependency loopback Hardware Pass daemon on `127.0.0.1:8402` (`--hashgate-port`, `--hashgate-token`, `--hashgate-origin`), implementing `POST /pair`, `GET /status`, and `POST /solve` for `quai/scrypt-v1` (Node `crypto.scryptSync`, `N=1024,r=1,p=1`) and `quai/sha256d-v1`.
- Hardware Pass security guardrails: strict loopback-only bind (`127.0.0.1` / `::1` / `localhost`), DNS-rebinding `Host` header check, strict HTTPS/loopback `Origin` allowlist, ZERO wildcard CORS (`Access-Control-Allow-Origin: *` never emitted), constant-time pairing token validation with brute-force rate limiting, origin-scoped HMAC grants, single-flight solve lock, per-origin and global rate/hash budgets, per-solve iteration caps, and hard solve timeouts. Runtime state is written to `~/.hartii-miner/hashgate-pass.json` (`0600`) and removed on exit; pairing tokens are never logged or leaked in `status.json`.
- HashGate Scrypt Stratum `:3334` integration (`test/v0100-hashgate.test.mjs`): verified end-to-end compatibility for HashGate-style Scrypt Stratum clients (`mining.subscribe`, `mining.authorize`, `mining.set_difficulty`, `mining.notify`, `mining.submit`) solving live `:3334` jobs through the Hardware Pass bridge and forwarding qualifying candidates to `quai_submitScryptBlock`.

## 0.9.0 (2026-12-18)

- Pool DoS & O(n) PPLNS startup (`src/pool/server.mjs`, `src/pool/accounting.mjs`, `src/pool/ledger.mjs`, `src/pool/lmt.mjs`): enforced `minDifficulty` floor on fixed `d=` passwords in pool mode, on Scrypt, and for non-loopback connections (blocking `d=1e-6` zero-work share floods), bounded `LmtTrancheBook` size, and replaced `O(n^2)` PPLNS `Array.shift()` + full-file tail re-summing with `O(1)` head-pointer window trimming and 256 KiB reverse-chunked `readLedgerTail` (80k-share window startup drops from ~58 s to sub-second).
- Multi-worker payee accuracy (`src/pool/server.mjs`, `src/app.mjs`): tracked authorized workers per connection (`s.workers`) and resolved `mining.submit` `params[0]` so proxy/multi-worker sockets credit the exact wallet that submitted each share and reject unauthorized worker names with Stratum error `24`.
- Scrypt lane protocol fixes (`src/constants.mjs`, `src/app.mjs`, `src/pool/server.mjs`): added dedicated `scryptStartDifficulty: 32768` and `scryptMinDifficulty: 16` defaults so Scrypt ASICs do not flood past `200 msg/s` before vardiff retargets, and stopped granting BIP320 `version-rolling` on the Scrypt lane (`go-quai` signs the full Scrypt `AuxTemplate` version).
- Money, payouts & UnlockDesk guards (`scripts/quai-payouts.mjs`, `scripts/hathor-payouts.mjs`, `src/quai/rewards.mjs`, `src/pool/lmt.mjs`, `src/quai/ledger-advisor.mjs`): per-round stop-on-hit scanning + `rewards.jsonl` cache + `unscanned` state in `quai-payouts` (eliminating the >4000-block cutoff), ETX `to == round.coinbase` payee verification (`wrong-payee`), 33/53/73-byte coinbase ETX parsing (`locked-in-contract`) + plain-lock redeem bonus splitting, `hathor-payouts` node-array URL normalization & failover, `LmtTrancheBook` plain vs desk bonus layout selection, pinned Cyprus-1 `UnlockDesk` (`0x0059B80b1c593Df5D51131e05c695908b30f0660`) runtime bytecode `keccak256` verification, `ConversionLockPeriod` (`241,920`) maturity alignment, and explicit `lockByte=0` refusal/warnings when a lockup contract is configured.
- Reliability, security & CLI UX (`src/app.mjs`, `src/cli.mjs`, `src/pool/ledger.mjs`, `src/lib/upstream.mjs`, `src/quai/client.mjs`, `src/status-server.mjs`, `src/doctor.mjs`, `src/security.mjs`, `src/miner.mjs`): guarded atomic 2 s `status.json` writes, fd reset/reopen on failed ledger rotation (`0 EBADF`), WebSocket `newHeads` poll coalescing across SHA/Scrypt/KawPoW, JSON-RPC read error failover & primary endpoint recovery after backoff, `/health` `503` template-staleness detection & Prometheus template-age gauges, source+sink ANSI/control-escape stripping and hex submit-hash validation, `--flag=value` / `--help` / `NaN` numeric guards / friendly `EADDRINUSE` exit, `doctor` allowlist + status-port checks, and Windows GNU `cargo` build docs for `native-sha`.

## 0.8.0 (2026-12-18)

- Safer shippable defaults: `hathor: false` by default in `DEFAULTS` and `EXAMPLE_CONFIG` (opt in with `--hathor` until an on-chain Quai acceptance proves zero leak), `dryRun: true` in fresh `init` configs (pass `--live` or set `"dryRun": false` once your worker shows accepted shares), and live non-loopback startup requires `--allow <cidr>` (or explicit `--allow-any`).
- Interactive first-run `init` wizard on TTY (`--quai` / `--pool-address` / `--non-interactive` supported): validates mixed-case Cyprus-1 checksums, normalizes lowercase addresses, refuses Hartii's public test address, and configures LAN allowlist.
- Windows turnkey onboarding: added `start-hartii-miner.bat`, `scripts/install-windows.ps1`, one-screen `QUICKSTART.md`, and upgraded `.github/workflows/release.yml` to package and upload `hartii-miner-pool-vX.Y.Z.zip` + `.sha256` alongside `hartii-sha` binaries.
- Proof verification & explicit operator fee: `proofs` and `status` now output copy-pasteable `lane | hash | status | url` verification lines (and explicitly state when no mainnet acceptance exists yet); added `--pool-fee <0..5>` printed clearly in the startup banner (0% solo, 1% pool default).

## 0.7.0 (2026-12-16)

- Upgrade (`native-sha`): rewrote `shani.rs` to use full hardware `SHA256MSG1` / `SHA256MSG2` / `SHA256RNDS2` XMM message-schedule registers and a register-resident `scan_midstate_shani` hot loop (`Block 1 -> Block 2` kept in XMM with 1-cycle `movd` + `bswap` top-32-bit filter, ~3.6x faster than 0.6.0 and ~35x faster than JS).
- New (`native-sha`): added 8-way vertical SIMD AVX2 (`__m256i` `u32x8`) midstate SHA-256d scanner (`avx2.rs`) for pre-SHA-NI x86-64 CPUs, bit-exact cross-engine unit tests (`sha-ni == avx2-8way == scalar`), and a persistent preemptible JSON-lines `hartii-sha worker` mode.
- Wire: `src/sha256d-worker.mjs` and `hartii-miner doctor` auto-discover and run compiled `hartii-sha` workers with defense-in-depth 256-bit target verification and seamless pure-JS fallback when unbuilt.
- Safety & economics (`src/quai/ledger-advisor.mjs`): added `verifyUnlockDeskCode` (`quai_getCode` on-chain bytecode verification in `doctor` to prevent `go-quai --node.lockup-contract-address` empty-address coinbase burns), Cyprus-1 tranche gas-efficiency floor (`>= 1,000 QUAI` face), and `evaluateLedgerChoice` (unlocked QUAI vs whole-`qit`-floored Qi cubic-slip conversion vs Lock-3 LMT instant-sell), surfaced in `hartii-miner lmt`.
- Fix: `hartii-miner doctor --mode pool` missing `poolAddress` error path (`ReferenceError: file is not defined`), synced `package.json` version (`0.7.0`), ignored `native-sha/target/`, and upgraded CI + Release workflows to build & test `native-sha` on Linux and Windows and publish prebuilt `hartii-sha` binaries.

## 0.6.0 (2026-12-15)

- New (`native-sha`): initial standalone pure-Rust `hartii-sha` midstate SHA-256d crate (`info`, `test`, `bench`).

## 0.5.0 (2026-12-15)

- New: `/health` and Prometheus `/metrics` endpoints on `StatusServer`, plus `KawServer` case-insensitive duplicate-nonce rejection, bounded `job.seen` memory cap, and `eth_submitHashrate` tracking.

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
