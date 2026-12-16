#!/usr/bin/env node
// hartii-miner start | status | test | init
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { MinerApp } from './app.mjs';
import { configPath, homeDir, statusPath, proofsPath, guardPath, loadConfig, writeConfig, EXAMPLE_CONFIG, EXAMPLE_POOL_CONFIG, isQuaiAddress } from './config.mjs';
import { BANNER_LINE, HARTII_HATHOR_ADDRESS, HATHOR_MINER_SHARE_PERCENT, DEFAULT_TEST_QUAI_ADDRESS, DEFAULTS, POOL_FEE_PERCENT } from './constants.mjs';
import { renderTable, renderPool } from './ui.mjs';
import { htrBalance } from './hathor/balance.mjs';
import { selftest } from './selftest.mjs';
import { checkQuaiAddress, isTestPayee } from './address.mjs';
import { runDoctor, renderDoctor } from './doctor.mjs';
import { checkHathorAddress } from './hathor/address.mjs';
import { HathorGuard } from './guard.mjs';
import { fetchLiveProfit, renderProfitTable } from './profit.mjs';
import { LOCK_MONTHS, lockBonusBps, lockDays, breakEvenDiscountBps } from './pool/lmt.mjs';
import { evaluateLedgerChoice, evaluateTrancheGasEfficiency, MIN_GAS_EFFICIENT_FACE_QUAI } from './quai/ledger-advisor.mjs';

const USAGE = `hartii-miner <command> [options]
  init [--pool]            write ~/.hartii-miner/config.json (edit quaiAddress, or poolAddress with --pool)
  start [options]          run the local pool (SHA-256 :3333, Scrypt :3334, KawPoW GPU :3335)
  status                   show the last status of a running miner + Hartii Hathor address balance
  pool-status              pool mode: workers, PPLNS window, rounds, last submissions (reads the local read-only status page)
  guard [reset]            show the no-leak guard state of the Hathor lane (reset re-enables a tripped lane)
  proofs                   print the last real network finds from proofs.jsonl
  lmt                      show LMT (UnlockDesk) lock tiers, break-even discounts & active locked tranches
  profit [--sha 100 ...]   live profitability & stale-loss breakdown (SHA, Scrypt, KawPoW, Hathor, RSK, Lockup)
  doctor                   check Node, your address, ports, Quai/Hathor nodes and template freshness
  test                     offline self-test with the bundled CPU miner
options for start:
  --config <file>          config path (default ~/.hartii-miner/config.json)
  --quai <0x address>      your Quai payout address
  --unlock-desk <0x...>    optional UnlockDesk contract address for LMT tranche tracking
  --epoch-blocks <n>       blocks per UnlockDesk epoch (default 50000 mainnet, 10 Orchard)
  --ws <wss://...>         optional Quai WebSocket URL for instant newHeads template refresh
  --port <n> --scrypt-port <n> --kawpow-port <n> --host <ip>
  --mode <solo|pool>       solo (default): coinbase = your address. pool: coinbase = --pool-address, PPLNS rounds are recorded (KawPoW and Hathor lanes off)
  --pool-address <0x...>   the pool wallet (pool mode)   --data-dir <dir>  ledgers (default ~/.hartii-miner)   --status-port <n>  read-only status page (pool default 3380)
  --hathor-payout <hartii|own> --hathor-address <H...>   hartii (default): pooled, you earn 10% in QUAI. own: Hathor blocks pay your own address, no 10%
  --cpu-threads <n|auto>   also mine with this computer's CPU (default off; auto = every core; a CPU will not meet a real target, it only proves the pool works)
  --allow <cidr,cidr>      only these miners may connect, e.g. 192.168.1.0/24 (strongly recommended with --host 0.0.0.0)
  --max-conns <n>          total connection cap (default 2000, 64 per address)
  --goal <n|forever>       stop after n network submissions accepted by Quai/Hathor nodes (default forever)
  --no-hathor  --no-scrypt  --no-kawpow  --dry-run (never submit)  --plain (no screen redraw)`;

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) { a._.push(t); continue; }
    const k = t.slice(2);
    if (['no-hathor', 'no-scrypt', 'no-kawpow', 'dry-run', 'plain', 'json', 'pool'].includes(k)) a[k] = true; else a[k] = argv[++i];
  }
  return a;
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

async function start() {
  const file = args.config || configPath();
  const cfg = { ...loadConfig(file) };
  if (args.quai) cfg.quaiAddress = args.quai;
  if (args.port) cfg.port = Number(args.port);
  if (args['scrypt-port']) cfg.scryptPort = Number(args['scrypt-port']);
  if (args['kawpow-port']) cfg.kawpowPort = Number(args['kawpow-port']);
  if (args['no-kawpow']) cfg.kawpow = false;
  if (args.host) cfg.host = args.host;
  if (args.mode) cfg.mode = args.mode;
  if (args['pool-address']) cfg.poolAddress = args['pool-address'];
  if (args['data-dir']) cfg.dataDir = args['data-dir'];
  if (args['status-port']) cfg.statusPort = Number(args['status-port']);
  if (cfg.mode && cfg.mode !== 'solo' && cfg.mode !== 'pool') { console.error('mode must be "solo" or "pool"'); process.exit(2); }
  const pool = cfg.mode === 'pool';
  if (pool) { if (!cfg.poolAddress) { console.error(`Pool mode needs poolAddress (the wallet every reward lands in). Run "hartii-miner init --pool" and edit ${file}, or pass --pool-address 0x...`); process.exit(2); } cfg.quaiAddress = cfg.poolAddress; if (cfg.hathor !== true) cfg.hathor = false; cfg.kawpow = false; }
  if (args['hathor-payout']) cfg.hathorPayout = args['hathor-payout'];
  if (args['hathor-address']) cfg.hathorAddress = args['hathor-address'];
  if (cfg.hathorPayout && !['hartii', 'own'].includes(cfg.hathorPayout)) { console.error('hathorPayout must be "hartii" or "own"'); process.exit(2); }
  if (cfg.hathorPayout === 'own') { const h = checkHathorAddress(cfg.hathorAddress); if (!h.ok) { console.error(`hathorPayout "own" needs a valid hathorAddress: ${h.reason}`); process.exit(2); } }
  if (args.allow) cfg.allow = String(args.allow).split(',').map((x) => x.trim()).filter(Boolean);
  if (args['max-conns']) cfg.limits = { ...(cfg.limits || {}), maxConnections: Number(args['max-conns']) };
  if (args.ws) cfg.quaiWs = args.ws;
  if (args['unlock-desk']) cfg.unlockDesk = args['unlock-desk'];
  if (args['epoch-blocks']) cfg.epochBlocks = Number(args['epoch-blocks']);
  if (args['no-hathor']) cfg.hathor = false;
  if (args['no-scrypt']) cfg.scrypt = false;
  if (args['dry-run']) cfg.dryRun = true;
  if (args.goal) cfg.goal = args.goal === 'forever' ? null : Number(args.goal);
  if (!cfg.quaiAddress) { console.error(`No Quai payout address. Run "hartii-miner init" and edit ${file}, or pass --quai 0x...`); process.exit(2); }
  const addr = checkQuaiAddress(cfg.quaiAddress);
  if (!addr.ok) { console.error(`${cfg.quaiAddress}: ${addr.reason}.${addr.suggestion ? `\n  Use this spelling instead (the Quai RPC rejects other letter case): ${addr.suggestion}` : ''}`); process.exit(2); }
  if (isTestPayee(cfg.quaiAddress) && !cfg.dryRun) { console.error(`${cfg.quaiAddress} is Hartii's public test address: every Quai reward would go to Hartii, not to you. Set your own address in ${file} or pass --quai 0x...`); process.exit(2); }
  if (cfg.hathor !== false) cfg.hathor = true;
  if (cfg.scrypt !== false) cfg.scrypt = true;
  if (cfg.kawpow !== false) cfg.kawpow = true;

  const own = cfg.hathorPayout === 'own';
  const hathorLines = !cfg.hathor ? 'Hathor lane is OFF (Quai only).' : own ? `Hathor payout mode: OWN. Hathor blocks you find pay ${cfg.hathorAddress} directly (your own address; no ${HATHOR_MINER_SHARE_PERCENT}% payout from Hartii, you keep variance).` : `${BANNER_LINE}\n  Hathor payout mode: HARTII (pooled). Address (Hartii, public): ${HARTII_HATHOR_ADDRESS}; blocks carry your Quai address as the on-chain tag so Hartii can pay your ${HATHOR_MINER_SHARE_PERCENT}%.`;
  if (pool) console.log(`Hartii Miner ${VERSION} POOL MODE (MIT, open source)\n  Every reward lands in the pool wallet ${cfg.poolAddress}; miners connect as <their Quai address>.<worker> and are paid by the operator from the round ledger (fee ${cfg.poolFeePercent ?? POOL_FEE_PERCENT}%).\n  Not proven on mainnet until a real ASIC share is accepted by the node. Rewards are locked on-chain for about 17 days (see README).`);
  else console.log(`Hartii Miner ${VERSION} (MIT, open source, no fee on Quai: 100% of your Quai goes to you)\n  Quai: your hash earns Quai paid to ${cfg.quaiAddress}\n  ${hathorLines}`);
  cfg.proofsFile ??= proofsPath(); cfg.guardFile ??= guardPath(); cfg.prices ??= true;
  let app;
  try { app = new MinerApp(cfg); } catch (e) { console.error(e.message); process.exit(2); }
  await app.start();
  let cpu = null, cpuStop = false;
  const cpuThreads = args['cpu-threads'] ?? cfg.cpuThreads;
  if (cpuThreads) {
    const n = cpuThreads === 'auto' ? cpus().length : Math.max(1, Math.min(cpus().length * 2, Number(cpuThreads) || 0));
    if (!n) { console.error('--cpu-threads needs a number or auto'); process.exit(2); }
    const launch = () => { cpu = spawn(process.execPath, [fileURLToPath(new URL('./miner.mjs', import.meta.url)), '--pool', `127.0.0.1:${app.sha.port}`, '--user', `${cfg.quaiAddress}.cpu`, '--pass', 'd=0.001', '--threads', String(n), '--minutes', '525600'], { stdio: 'ignore' }); cpu.on('exit', () => { if (!cpuStop) setTimeout(launch, 5000).unref(); }); };
    launch(); app.log(`CPU lane: ${n} thread${n > 1 ? 's' : ''} mining into the local SHA-256 pool`);
  }
  const tty = process.stdout.isTTY && !args.plain;
  let n = 0;
  const tick = () => {
    const s = app.snapshot();
    mkdirSync(dirname(statusPath()), { recursive: true }); writeFileSync(statusPath(), JSON.stringify(s));
    const text = renderTable(s);
    if (tty) process.stdout.write('\x1b[2J\x1b[H' + text + '\n'); else if (n++ % 10 === 0) console.log(text + '\n');
  };
  const t = setInterval(tick, 2000); tick();
  const quit = async (why) => { clearInterval(t); cpuStop = true; cpu?.kill(); console.log(`\nstopping (${why})`); await app.stop(); process.exit(0); };
  app.on('goal', () => quit('goal reached'));
  process.on('SIGINT', () => quit('Ctrl+C'));
}

async function status() {
  let s = null;
  try { s = JSON.parse(readFileSync(statusPath(), 'utf8')); } catch { /* not running */ }
  let balance = null, balErr = null;
  try { balance = await htrBalance(HARTII_HATHOR_ADDRESS, { explorer: loadConfig().hathorExplorer || DEFAULTS.hathorExplorer }); } catch (e) { balErr = e.message; }
  if (args.json) return console.log(JSON.stringify({ running: !!s && Date.now() - s.at < 10_000, status: s, hartiiHathorBalance: balance, balanceError: balErr }, null, 1));
  if (!s) console.log('Hartii Miner is not running (no status file). Start it with: hartii-miner start');
  else if (Date.now() - s.at > 10_000) console.log(`Last status is ${Math.round((Date.now() - s.at) / 1000)}s old: the miner is probably stopped.\n`), console.log(renderTable(s, { balance }));
  else console.log(renderTable(s, { balance }));
  if (!s || !balance) console.log(balance ? `\nHartii Hathor address ${balance.address}: ${balance.htr.toFixed(2)} HTR (unlocked ${balance.unlocked.toFixed(2)}, locked ${balance.locked.toFixed(2)}), read from the public Hathor explorer.` : `\nHathor balance unavailable: ${balErr}`);
}

switch (cmd) {
  case 'init': {
    const p = args.config || configPath();
    if (existsSync(p)) { console.log(`${p} already exists, not overwriting.`); break; }
    if (args.pool) { writeConfig(EXAMPLE_POOL_CONFIG, p); console.log(`Wrote ${p} (pool mode). Set poolAddress to the wallet that should receive every reward; it is empty on purpose.`); break; }
    writeConfig(EXAMPLE_CONFIG, p); console.log(`Wrote ${p}. quaiAddress is empty: put YOUR Quai address in it (the miner refuses to start without one).`); break;
  }
  case 'start': await start(); break;
  case 'status': await status(); break;
  case 'pool-status': {
    const c = loadConfig(args.config || configPath()); const port = Number(args['status-port'] || c.statusPort || 3380);
    let s = null;
    try { s = await (await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(3000) })).json(); } catch { /* not running, or the status page is off */ }
    if (!s) { try { s = JSON.parse(readFileSync(statusPath(), 'utf8')); console.log(`(status page not reachable on 127.0.0.1:${port}; showing the last status file, ${Math.round((Date.now() - s.at) / 1000)}s old)\n`); } catch { console.log(`Not running: no status page on 127.0.0.1:${port} and no status file. Start it with: hartii-miner start --mode pool`); process.exit(1); } }
    console.log(args.json ? JSON.stringify(s, null, 1) : renderPool(s)); break;
  }
  case 'guard': {
    const g = new HathorGuard({ file: args.config ? null : guardPath() });
    if (args._[1] === 'reset') { g.reset(); console.log('guard reset: the Hathor lane runs its A/B trial again.'); }
    console.log(JSON.stringify(g.toJSON(), null, 1)); break;
  }
  case 'proofs': {
    let t = ''; try { t = readFileSync(proofsPath(), 'utf8'); } catch { /* none yet */ }
    console.log(t ? t.trim().split('\n').slice(-Number(args.n || 20)).join('\n') : 'no proofs yet (a proof is written only when a node answers a real submit).'); break;
  }
  case 'lmt': {
    let s = null;
    try { s = JSON.parse(readFileSync(statusPath(), 'utf8')); } catch { /* not running */ }
    let height = Number(args.height);
    if (!Number.isFinite(height) || height <= 0) {
      try {
        const pc = loadConfig(args.config || configPath());
        const r = await fetch((Array.isArray(pc.quaiRpc) ? pc.quaiRpc[0] : pc.quaiRpc) || DEFAULTS.quaiRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'quai_blockNumber', params: [] }), signal: AbortSignal.timeout(10_000) });
        height = Number((await r.json()).result);
      } catch { height = NaN; }
    }
    if (!Number.isFinite(height) || height <= 0) { console.log('Could not read the current Quai block height. Pass --height <block>.'); process.exitCode = 1; break; }
    const tiers = [1, 2, 3].map((b) => ({
      lockByte: b,
      months: LOCK_MONTHS[b],
      days: lockDays(b),
      bonusBps: lockBonusBps(b, height),
      plainBonusBps: lockBonusBps(b, height, { contractLayout: false }),
      breakEvenDiscountBps: breakEvenDiscountBps(b, height),
    }));
    const discountBps = Number(args.discount ?? 700);
    const batchBaseQuai = Number(args.face ?? 5000);
    const gasModel = evaluateTrancheGasEfficiency({ baseQuai: batchBaseQuai, lockByte: 3, mintHeight: height, discountBps });
    const ledger = evaluateLedgerChoice({ mintHeight: height, deskDiscountBps: discountBps, batchBaseQuai });
    if (args.json) {
      console.log(JSON.stringify({ height, tiers, gasEfficiency: gasModel, ledgerAdvisor: ledger, live: s?.lmt ?? null }, null, 2));
      break;
    }
    console.log(`Lock bonus for a reward mined now (block ${height}). Desk (contract-layout) locks fix it at mint; plain locks get it at redeem:`);
    for (const t of tiers) {
      console.log(`  lock=${t.lockByte} (${t.months} mo, ~${t.days} days at 6.4 s blocks)  desk tranche +${(t.bonusBps / 100).toFixed(2)}% (fixed at mint)  plain lock +${(t.plainBonusBps / 100).toFixed(2)}% (at redeem)  break-even sell discount <= ${(t.breakEvenDiscountBps / 100).toFixed(2)}%`);
    }
    console.log(`  Cyprus-1 tranche gas floor: >= ${MIN_GAS_EFFICIENT_FACE_QUAI} QUAI face (~${gasModel.lifecycleGasQuai} QUAI lifecycle gas at ~40.5k gwei). At ${batchBaseQuai} QUAI base & ${(discountBps / 100).toFixed(2)}% desk discount: net ${gasModel.netCashQuai} QUAI (${gasModel.netGainVsUnlockedBps >= 0 ? '+' : ''}${(gasModel.netGainVsUnlockedBps / 100).toFixed(2)}% instant vs unlocked; recommended ledger: ${ledger.recommended}).`);
    console.log('  The bonus shrinks every block. Through the public RPC the work is lock 0: a lock needs your own go-quai node (--node.coinbase-lockup N, config nodeLockByte).');
    if (s?.lmt) {
      console.log(`\nLive pool LMTs: ${s.lmt.activeLockedWorkers} locked worker(s), ${s.lmt.trancheCount} tranche(s), applied lock ${s.lmt.appliedLockByte ?? 0}`);
      for (const tr of s.lmt.tranches) {
        console.log(`  epoch=${tr.epoch} miner=${tr.miner} lock=${tr.lockMonths}m applied=${tr.bonusApplies ? 'yes' : 'no'} shares=${tr.shares} hits=${tr.networkHits} faceWei=${tr.estimatedFaceWei}`);
      }
    } else {
      console.log('\nPool status not running yet.');
    }
    break;
  }
  case 'profit': {
    const pc = loadConfig(args.config || configPath());
    const p = await fetchLiveProfit({
      quaiRpc: pc.quaiRpc || DEFAULTS.quaiRpc, hathorSharePct: pc.hathorPayout === 'own' ? 100 : undefined,
      shaTHs: Number(args.sha || 100), scryptGHs: Number(args.scrypt || 10), kawpowMHs: Number(args.kawpow || 100),
    });
    console.log(args.json ? JSON.stringify(p, null, 1) : renderProfitTable(p)); break;
  }
  case 'doctor': {
    const file = args.config || configPath();
    const cfg = { ...DEFAULTS, ...loadConfig(file), hathorAddress: HARTII_HATHOR_ADDRESS };
    if (args.quai) cfg.quaiAddress = args.quai;
    if (args.host) cfg.host = args.host;
    if (args['unlock-desk']) cfg.unlockDesk = args['unlock-desk'];
    if (args.mode) cfg.mode = args.mode;
    if (args['pool-address']) cfg.poolAddress = args['pool-address'];
    if (args['data-dir']) cfg.dataDir = args['data-dir'];
    if (args['status-port']) cfg.statusPort = Number(args['status-port']);
    if (cfg.mode && cfg.mode !== 'solo' && cfg.mode !== 'pool') { console.error('mode must be "solo" or "pool"'); process.exit(2); }
    const pool = cfg.mode === 'pool';
    if (pool) { if (!cfg.poolAddress) { console.error(`Pool mode needs poolAddress (the wallet every reward lands in). Run "hartii-miner init --pool" and edit ${file}, or pass --pool-address 0x...`); process.exit(2); } cfg.quaiAddress = cfg.poolAddress; if (cfg.hathor !== true) cfg.hathor = false; cfg.kawpow = false; }
    if (!cfg.quaiAddress) { console.error('No Quai address: run init and edit the config, or pass --quai 0x...'); process.exit(2); }
    const r = await runDoctor(cfg, { homeDir: homeDir() });
    console.log(args.json ? JSON.stringify(r, null, 1) : renderDoctor(r)); process.exitCode = r.ok ? 0 : 1; break;
  }
  case 'test': { const r = await selftest(); process.exit(r.ok ? 0 : 1); break; }
  default: console.log(USAGE); process.exit(cmd ? 2 : 0);
}
