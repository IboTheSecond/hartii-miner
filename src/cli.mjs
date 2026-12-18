#!/usr/bin/env node
// hartii-miner start | status | test | init
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { MinerApp } from './app.mjs';
import { configPath, homeDir, statusPath, proofsPath, guardPath, hashgatePassPath, loadConfig, writeConfig, EXAMPLE_CONFIG, EXAMPLE_POOL_CONFIG, isQuaiAddress } from './config.mjs';
import { HashGatePassServer, DEFAULT_HASHGATE_PORT } from './hashgate-pass.mjs';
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
import { isLoopback, parseAllow, printable } from './security.mjs';
import { formatProofLine, readProofEntries } from './proofs.mjs';

const USAGE = `hartii-miner <command> [options]
  init [--pool]            interactive setup wizard (or --non-interactive) writing ~/.hartii-miner/config.json
  start [options]          run the local pool (SHA-256 :3333, Scrypt :3334, KawPoW GPU :3335)
  status                   show the last status of a running miner + latest proof summary
  pool-status              pool mode: workers, PPLNS window, rounds, last submissions (reads the local read-only status page)
  guard [reset]            show the no-leak guard state of the Hathor lane (reset re-enables a tripped lane)
  proofs                   print copy-paste proof lines from proofs.jsonl (lane | hash | status | quaiscan URL)
  lmt                      show LMT (UnlockDesk) lock tiers, break-even discounts & active locked tranches
  profit [--sha 100 ...]   live profitability & stale-loss breakdown (SHA, Scrypt, KawPoW, Hathor, RSK, Lockup)
  doctor                   check Node, your address, ports, Quai node and template freshness
  test                     offline self-test with the bundled CPU miner
options for start:
  --config <file>          config path (default ~/.hartii-miner/config.json)
  --quai <0x address>      your Quai Cyprus-1 payout address
  --unlock-desk <0x...>    optional UnlockDesk contract address for LMT tranche tracking
  --epoch-blocks <n>       blocks per UnlockDesk epoch (default 50000 mainnet, 10 Orchard)
  --ws <wss://...>         optional Quai WebSocket URL for instant newHeads template refresh
  --port <n> --scrypt-port <n> --kawpow-port <n> --host <ip>
  --mode <solo|pool>       solo (default, 0% fee): coinbase = your address. pool: coinbase = --pool-address, PPLNS rounds recorded
  --pool-address <0x...>   the pool wallet (pool mode)   --pool-fee <0..5>  operator fee % in pool mode (default 1)
  --data-dir <dir>         ledgers (default ~/.hartii-miner)   --status-port <n>  read-only status page (pool default 3380)
  --hathor                 opt in to experimental Hathor merged mining (OFF by default until an on-chain block proves zero leak)
  --hathor-payout <own|hartii> --hathor-address <H...>   own: pay your Hathor address. hartii: pooled, you earn 10% in QUAI
  --cpu-threads <n|auto>   also mine with this computer's CPU (default off; proves the pool works, will not meet a real target)
  --allow <cidr,cidr>      only these miners may connect, e.g. 192.168.1.0/24 (required for live 0.0.0.0 unless --allow-any)
  --allow-any              explicitly accept any IP when listening on 0.0.0.0 (not recommended on public networks)
  --max-conns <n>          total connection cap (default 2000, 64 per address)
  --goal <n|forever>       stop after n network submissions accepted by Quai/Hathor nodes (default forever)
  --live                   submit target-meeting shares to mainnet (overrides dryRun: true in config.json)
  --dry-run                never submit to network (default in fresh init config.json)
  --hashgate-pass          start the loopback HashGate Hardware Pass daemon (127.0.0.1:8402, pairing required)
  --hashgate-port <n>      port for --hashgate-pass (default 8402, strictly bound to 127.0.0.1)
  --hashgate-token <tok>   pairing token for --hashgate-pass (or HASHGATE_MINER_TOKEN; random if omitted)
  --hashgate-origin <list> comma-separated pre-approved HTTPS/loopback origins for --hashgate-pass
  --no-hathor  --no-scrypt  --no-kawpow  --plain (no screen redraw)  --non-interactive (for init)
  hashgate-pass [options]  run ONLY the loopback HashGate Hardware Pass daemon (127.0.0.1:8402)`;

const BOOL_FLAGS = new Set([
  'no-hathor', 'hathor', 'no-scrypt', 'no-kawpow', 'dry-run', 'live',
  'allow-any', 'non-interactive', 'plain', 'json', 'pool', 'help', 'version', 'force',
  'hashgate-pass',
]);
const VALUE_FLAGS = new Set([
  'config', 'quai', 'unlock-desk', 'epoch-blocks', 'ws', 'port', 'scrypt-port', 'kawpow-port',
  'host', 'mode', 'pool-address', 'pool-fee', 'data-dir', 'status-port', 'hathor-payout', 'hathor-address',
  'cpu-threads', 'allow', 'max-conns', 'goal', 'n', 'height', 'discount', 'face', 'sha', 'scrypt', 'kawpow',
  'hashgate-port', 'hashgate-token', 'hashgate-origin',
]);

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '-h') { a.help = true; continue; }
    if (t === '-v') { a.version = true; continue; }
    if (!t.startsWith('--')) { a._.push(t); continue; }
    const eq = t.indexOf('=');
    const k = eq >= 0 ? t.slice(2, eq) : t.slice(2);
    const inlineVal = eq >= 0 ? t.slice(eq + 1) : undefined;
    if (BOOL_FLAGS.has(k)) {
      if (inlineVal === undefined || inlineVal === 'true' || inlineVal === '1') a[k] = true;
      else if (inlineVal === 'false' || inlineVal === '0') a[k] = false;
      else { console.error(`Invalid boolean value "${inlineVal}" for --${k} (use true or false)`); process.exit(2); }
      continue;
    }
    if (!VALUE_FLAGS.has(k)) {
      console.error(`Unknown option --${k} (run "hartii-miner --help" for valid options)`);
      process.exit(2);
    }
    const v = inlineVal !== undefined ? inlineVal : argv[++i];
    if (v === undefined || (inlineVal === undefined && v.startsWith('--'))) {
      console.error(`Option --${k} requires a value`);
      process.exit(2);
    }
    a[k] = v;
  }
  return a;
}

function parsePortOpt(val, flagName) {
  const s = String(val).trim();
  const n = Number(s);
  if (!s || !Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`${flagName} must be an integer between 0 and 65535`);
    process.exit(2);
  }
  return n;
}

function parsePosIntOpt(val, flagName) {
  const s = String(val).trim();
  const n = Number(s);
  if (!s || !Number.isInteger(n) || n < 1) {
    console.error(`${flagName} must be a positive integer (>= 1)`);
    process.exit(2);
  }
  return n;
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

if (args.help || cmd === 'help') { console.log(USAGE); process.exit(0); }
if (args.version || cmd === 'version') { console.log(VERSION); process.exit(0); }

async function start() {
  const file = args.config || configPath();
  const cfg = { ...loadConfig(file) };
  if (args.quai) cfg.quaiAddress = args.quai;
  if (args.port !== undefined) cfg.port = parsePortOpt(args.port, '--port');
  if (args['scrypt-port'] !== undefined) cfg.scryptPort = parsePortOpt(args['scrypt-port'], '--scrypt-port');
  if (args['kawpow-port'] !== undefined) cfg.kawpowPort = parsePortOpt(args['kawpow-port'], '--kawpow-port');
  if (args['no-kawpow']) cfg.kawpow = false;
  if (args.host) cfg.host = args.host;
  if (args.mode) cfg.mode = args.mode;
  if (args['pool-address']) cfg.poolAddress = args['pool-address'];
  if (args['pool-fee'] !== undefined) {
    const fee = Number(args['pool-fee']);
    if (!Number.isFinite(fee) || fee < 0 || fee > 5) { console.error('--pool-fee must be a number between 0 and 5 (percent)'); process.exit(2); }
    cfg.poolFeePercent = fee;
  }
  if (args['data-dir']) cfg.dataDir = args['data-dir'];
  if (args['status-port'] !== undefined) cfg.statusPort = parsePortOpt(args['status-port'], '--status-port');
  if (cfg.mode && cfg.mode !== 'solo' && cfg.mode !== 'pool') { console.error('mode must be "solo" or "pool"'); process.exit(2); }
  const pool = cfg.mode === 'pool';
  if (pool) { if (!cfg.poolAddress) { console.error(`Pool mode needs poolAddress (the wallet every reward lands in). Run "hartii-miner init --pool" and edit ${file}, or pass --pool-address 0x...`); process.exit(2); } cfg.quaiAddress = cfg.poolAddress; if (cfg.hathor !== true) cfg.hathor = false; cfg.kawpow = false; }
  if (args['hathor-payout']) cfg.hathorPayout = args['hathor-payout'];
  if (args['hathor-address']) cfg.hathorAddress = args['hathor-address'];
  if (cfg.hathorPayout && !['hartii', 'own'].includes(cfg.hathorPayout)) { console.error('hathorPayout must be "hartii" or "own"'); process.exit(2); }
  if (args.allow !== undefined) cfg.allow = String(args.allow).split(',').map((x) => x.trim()).filter(Boolean);
  if (Array.isArray(cfg.allow) && cfg.allow.length) {
    try { parseAllow(cfg.allow); } catch (e) { console.error(e.message); process.exit(2); }
  }
  if (args['max-conns'] !== undefined) cfg.limits = { ...(cfg.limits || {}), maxConnections: parsePosIntOpt(args['max-conns'], '--max-conns') };
  if (args.ws) cfg.quaiWs = args.ws;
  if (args['unlock-desk']) cfg.unlockDesk = args['unlock-desk'];
  if (args['epoch-blocks'] !== undefined) cfg.epochBlocks = parsePosIntOpt(args['epoch-blocks'], '--epoch-blocks');
  if (args.hathor !== undefined) cfg.hathor = Boolean(args.hathor);
  if (args['no-hathor']) cfg.hathor = false;
  if (args['no-scrypt']) cfg.scrypt = false;
  if (args['dry-run'] !== undefined) cfg.dryRun = Boolean(args['dry-run']);
  if (args.live) cfg.dryRun = false;
  if (args['hashgate-pass'] !== undefined) cfg.hashgatePass = Boolean(args['hashgate-pass']);
  if (args['hashgate-port'] !== undefined) cfg.hashgatePort = parsePortOpt(args['hashgate-port'], '--hashgate-port');
  if (args['hashgate-token'] !== undefined) cfg.hashgateToken = String(args['hashgate-token']);
  if (args['hashgate-origin'] !== undefined) cfg.hashgateOrigins = String(args['hashgate-origin']).split(',').map((x) => x.trim()).filter(Boolean);
  if (args.goal !== undefined) cfg.goal = args.goal === 'forever' ? null : parsePosIntOpt(args.goal, '--goal');
  if (!cfg.quaiAddress) { console.error(`No Quai payout address. Run "hartii-miner init" and edit ${file}, or pass --quai 0x...`); process.exit(2); }
  const addr = checkQuaiAddress(cfg.quaiAddress);
  if (!addr.ok) { console.error(`${cfg.quaiAddress}: ${addr.reason}.${addr.suggestion ? `\n  Use this spelling instead (the Quai RPC rejects other letter case): ${addr.suggestion}` : ''}`); process.exit(2); }
  if (isTestPayee(cfg.quaiAddress) && !cfg.dryRun) { console.error(`${cfg.quaiAddress} is Hartii's public test address: every Quai reward would go to Hartii, not to you. Set your own address in ${file} or pass --quai 0x...`); process.exit(2); }
  cfg.hathor = cfg.hathor === true;
  if (cfg.hathor && cfg.hathorPayout === 'own') { const h = checkHathorAddress(cfg.hathorAddress); if (!h.ok) { console.error(`hathorPayout "own" needs a valid hathorAddress: ${h.reason}`); process.exit(2); } }
  if (cfg.scrypt !== false) cfg.scrypt = true;
  if (cfg.kawpow !== false) cfg.kawpow = true;
  const effectiveHost = cfg.host || DEFAULTS.host;
  if (!isLoopback(effectiveHost) && !(cfg.allow || []).length && !cfg.dryRun && !args['allow-any']) {
    console.error(`Refusing to start LIVE on ${effectiveHost} with no allowlist.\n  Pass --allow 192.168.1.0/24 (your LAN CIDR), bind --host 127.0.0.1, or pass --allow-any to accept any IP.`);
    process.exit(2);
  }

  const own = cfg.hathorPayout === 'own';
  const feePct = pool ? (cfg.poolFeePercent ?? POOL_FEE_PERCENT) : 0;
  const dryLine = cfg.dryRun ? '\n  DRY RUN: shares are verified locally, NOTHING is submitted to mainnet. Pass --live (or set "dryRun": false) when ready.' : '';
  const hathorLines = !cfg.hathor ? 'Hathor lane: OFF (default, Quai-only; pass --hathor to opt in).' : own ? `Hathor payout mode: OWN. Hathor blocks you find pay ${cfg.hathorAddress} directly (your own address; no ${HATHOR_MINER_SHARE_PERCENT}% payout from Hartii, you keep variance).` : `${BANNER_LINE}\n  Hathor payout mode: HARTII (pooled). Address (Hartii, public): ${HARTII_HATHOR_ADDRESS}; blocks carry your Quai address as the on-chain tag so Hartii can pay your ${HATHOR_MINER_SHARE_PERCENT}%.`;
  if (pool) console.log(`Hartii Miner ${VERSION} POOL MODE (MIT, open source, operator fee ${feePct}%)\n  Every reward lands in the pool wallet ${cfg.poolAddress}; miners connect as <their Quai address>.<worker> and are paid by the operator from the round ledger.\n  Not proven on mainnet until a real ASIC share is accepted by the node. Rewards are locked on-chain for about 18 days (lock 0).${dryLine}`);
  else console.log(`Hartii Miner ${VERSION} SOLO MODE (MIT, open source, 0% operator fee: 100% of your Quai goes to you)\n  Quai: your hash earns Quai paid to ${cfg.quaiAddress}\n  ${hathorLines}${dryLine}`);
  cfg.proofsFile ??= proofsPath(); cfg.guardFile ??= guardPath(); cfg.prices ??= true;
  if (cfg.hashgatePass) cfg.hashgatePassFile ??= hashgatePassPath();
  let app;
  try { app = new MinerApp(cfg); } catch (e) { console.error(e.message); process.exit(2); }
  try {
    await app.start();
  } catch (e) {
    await app.stop().catch(() => {});
    if (e?.code === 'EADDRINUSE') {
      const pm = /:(\d+)\s*$/.exec(String(e.message || ''));
      const portLabel = e.port ?? (pm ? pm[1] : 'configured port');
      console.error(`Port ${portLabel} is already in use: is Hartii Miner already running?\n  Stop the other instance or pass --port / --scrypt-port / --kawpow-port / --status-port / --hashgate-port.`);
      process.exit(2);
    }
    console.error(`Failed to start miner: ${printable(e?.message || String(e))}`);
    process.exit(2);
  }
  if (app.hashgatePass) {
    console.log(`HashGate Hardware Pass listening on ${app.hashgatePass.url} (loopback only, pairing required)`);
    console.log(`  Pairing token: ${app.hashgatePass.pairingToken}`);
  }
  let cpu = null, cpuStop = false;
  const cpuThreads = args['cpu-threads'] ?? cfg.cpuThreads;
  if (cpuThreads) {
    const rawN = cpuThreads === 'auto' ? cpus().length : Number(cpuThreads);
    const n = Number.isInteger(rawN) && rawN >= 1 ? Math.min(cpus().length * 2, rawN) : 0;
    if (!n) { console.error('--cpu-threads needs a positive integer or auto'); await app.stop().catch(() => {}); process.exit(2); }
    const launch = () => { cpu = spawn(process.execPath, [fileURLToPath(new URL('./miner.mjs', import.meta.url)), '--pool', `127.0.0.1:${app.sha.port}`, '--user', `${cfg.quaiAddress}.cpu`, '--pass', 'd=0.001', '--threads', String(n), '--minutes', '525600'], { stdio: 'ignore' }); cpu.on('exit', () => { if (!cpuStop) setTimeout(launch, 5000).unref(); }); };
    launch(); app.log(`CPU lane: ${n} thread${n > 1 ? 's' : ''} mining into the local SHA-256 pool`);
  }
  const tty = process.stdout.isTTY && !args.plain;
  let n = 0, warnedStatusErr = null;
  const tick = () => {
    let s;
    try { s = app.snapshot(); } catch { return; }
    try {
      const sp = statusPath();
      mkdirSync(dirname(sp), { recursive: true });
      const tmpFile = `${sp}.tmp.${process.pid}`;
      writeFileSync(tmpFile, JSON.stringify(s));
      try {
        renameSync(tmpFile, sp);
      } catch {
        try { unlinkSync(tmpFile); } catch { /* ignore */ }
        writeFileSync(sp, JSON.stringify(s));
      }
      warnedStatusErr = null;
    } catch (e) {
      try { unlinkSync(`${statusPath()}.tmp.${process.pid}`); } catch { /* ignore */ }
      const code = e?.code || e?.message || 'error';
      if (warnedStatusErr !== code) {
        warnedStatusErr = code;
        app.log(`status.json write skipped (${code}); mining continues`);
      }
    }
    try {
      const text = renderTable(s);
      if (tty) process.stdout.write('\x1b[2J\x1b[H' + text + '\n'); else if (n++ % 10 === 0) console.log(text + '\n');
    } catch { /* ignore broken stdout pipe */ }
  };
  const t = setInterval(tick, 2000); tick();
  let quitting = null;
  const quit = (why) => {
    if (quitting) return quitting;
    quitting = (async () => {
      clearInterval(t); cpuStop = true; cpu?.kill(); console.log(`\nstopping (${why})`);
      await app.stop(); process.exit(0);
    })();
    return quitting;
  };
  app.on('goal', () => quit('goal reached'));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(sig, () => quit(sig === 'SIGINT' ? 'Ctrl+C' : sig));
  }
}

async function status() {
  let s = null;
  try { s = JSON.parse(readFileSync(statusPath(), 'utf8')); } catch { /* not running */ }
  const cfg = loadConfig(args.config || configPath());
  const proofs = readProofEntries(proofsPath(), 20);
  const lastAccepted = [...proofs].reverse().find((e) => e.outcome === 'accepted') || null;
  let balance = null, balErr = null;
  if (cfg.hathor === true) {
    try { balance = await htrBalance(HARTII_HATHOR_ADDRESS, { explorer: cfg.hathorExplorer || DEFAULTS.hathorExplorer }); } catch (e) { balErr = e.message; }
  }
  if (args.json) return console.log(JSON.stringify({ running: !!s && Date.now() - s.at < 10_000, status: s, lastProof: lastAccepted, hartiiHathorBalance: balance, balanceError: balErr }, null, 1));
  if (!s) console.log('Hartii Miner is not running (no status file). Start it with: hartii-miner start');
  else if (Date.now() - s.at > 10_000) console.log(`Last status is ${Math.round((Date.now() - s.at) / 1000)}s old: the miner is probably stopped.\n`), console.log(renderTable(s, { balance }));
  else console.log(renderTable(s, { balance }));
  console.log(lastAccepted
    ? `\nLatest accepted mainnet proof:\n  ${formatProofLine(lastAccepted)}`
    : '\nLatest accepted mainnet proof: none yet (only recorded when a node accepts a live submit).');
  if (cfg.hathor === true && (!s || !balance)) console.log(balance ? `\nHartii Hathor address ${balance.address}: ${balance.htr.toFixed(2)} HTR (unlocked ${balance.unlocked.toFixed(2)}, locked ${balance.locked.toFixed(2)}), read from the public Hathor explorer.` : `\nHathor balance unavailable: ${balErr}`);
}

async function initCommand() {
  const p = args.config || configPath();
  if (existsSync(p) && !args.force) { console.log(`${p} already exists, not overwriting (pass --force to overwrite).`); return; }
  const isPool = Boolean(args.pool);
  const cfg = structuredClone(isPool ? EXAMPLE_POOL_CONFIG : EXAMPLE_CONFIG);
  const supplied = isPool ? args['pool-address'] : args.quai;
  if (args.allow) {
    cfg.allow = String(args.allow).split(',').map((x) => x.trim()).filter(Boolean);
    try { parseAllow(cfg.allow); } catch (e) { console.error(e.message); process.exit(2); }
  }
  if (args['pool-fee'] !== undefined && isPool) {
    const fee = Number(args['pool-fee']);
    if (!Number.isFinite(fee) || fee < 0 || fee > 5) { console.error('--pool-fee must be between 0 and 5'); process.exit(2); }
    cfg.poolFeePercent = fee;
  }
  const validateAddr = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { ok: false, reason: 'address cannot be empty' };
    const chk = checkQuaiAddress(trimmed);
    const resolved = chk.ok ? chk.address : chk.suggestion || null;
    if (!chk.ok && !resolved) return { ok: false, reason: chk.reason };
    if (isTestPayee(resolved)) return { ok: false, reason: 'that is Hartii\'s public test address — enter your own Cyprus-1 address' };
    return { ok: true, address: resolved, fixedCase: !chk.ok && Boolean(chk.suggestion) };
  };
  if (supplied) {
    const v = validateAddr(supplied);
    if (!v.ok) { console.error(`${supplied}: ${v.reason}`); process.exit(2); }
    if (isPool) cfg.poolAddress = v.address; else cfg.quaiAddress = v.address;
    writeConfig(cfg, p);
    console.log(`Wrote ${p} (${isPool ? 'pool' : 'solo'} mode, dryRun: true, hathor: false).${v.fixedCase ? ` Normalized address checksum to ${v.address}.` : ''}`);
    console.log('Next: run "node src/cli.mjs doctor", test in dry-run, then run "node src/cli.mjs start --live --allow 192.168.1.0/24".');
    return;
  }
  if (process.stdin.isTTY && !args['non-interactive']) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`Hartii Miner ${VERSION} first-run setup (${isPool ? 'pool' : 'solo'} mode)`);
      let chosen = null;
      while (!chosen) {
        const ans = await rl.question(`Your Cyprus-1 Quai ${isPool ? 'pool wallet ' : ''}address (starts 0x00...): `);
        const v = validateAddr(ans);
        if (!v.ok) { console.log(`  Invalid: ${v.reason}`); continue; }
        if (v.fixedCase) console.log(`  Normalized mixed-case checksum -> ${v.address}`);
        chosen = v.address;
      }
      if (isPool) cfg.poolAddress = chosen; else cfg.quaiAddress = chosen;
      if (!cfg.allow.length) {
        const cidr = (await rl.question('Allowed LAN CIDR for your miners [192.168.1.0/24, enter to accept]: ')).trim();
        cfg.allow = [cidr || '192.168.1.0/24'];
      }
      if (isPool && args['pool-fee'] === undefined) {
        const f = (await rl.question(`Pool operator fee % (0-5) [${POOL_FEE_PERCENT}]: `)).trim();
        if (f) {
          const n = Number(f);
          if (Number.isFinite(n) && n >= 0 && n <= 5) cfg.poolFeePercent = n;
        }
      }
    } finally { rl.close(); }
    writeConfig(cfg, p);
    console.log(`\nSaved ${p} (dryRun: true, hathor: false).`);
    console.log('1) Check setup:  node src/cli.mjs doctor');
    console.log('2) Dry-run test: node src/cli.mjs start');
    console.log('3) Go live:      node src/cli.mjs start --live');
    return;
  }
  writeConfig(cfg, p);
  if (isPool) console.log(`Wrote ${p} (pool mode, dryRun: true, hathor: false). Set poolAddress to the wallet that should receive every reward; it is empty on purpose.`);
  else console.log(`Wrote ${p} (solo mode, dryRun: true, hathor: false). quaiAddress is empty: put YOUR Quai address in it (the miner refuses to start without one).`);
}

switch (cmd) {
  case 'init': await initCommand(); break;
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
    const entries = readProofEntries(proofsPath(), Number(args.n || 20));
    if (args.json) { console.log(JSON.stringify(entries, null, 2)); break; }
    if (!entries.length) {
      console.log('No mainnet accepted proof yet (proofs are written only when a node answers a real live submit; dry-run never writes proofs).');
      break;
    }
    const accepted = entries.filter((e) => e.outcome === 'accepted');
    console.log('lane | hash | status | url');
    for (const e of entries) console.log(formatProofLine(e));
    if (!accepted.length) console.log('\nNote: no accepted mainnet submission recorded yet.');
    break;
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
        console.log(`  epoch=${tr.epoch} miner=${printable(tr.miner)} lock=${tr.lockMonths}m applied=${tr.bonusApplies ? 'yes' : 'no'} shares=${tr.shares} hits=${tr.networkHits} faceWei=${printable(tr.estimatedFaceWei)}`);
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
    const loaded = loadConfig(file);
    const cfg = { ...DEFAULTS, ...loaded, hathorAddress: loaded.hathorPayout === 'own' && loaded.hathorAddress ? loaded.hathorAddress : HARTII_HATHOR_ADDRESS };
    if (args.quai) cfg.quaiAddress = args.quai;
    if (args.host) cfg.host = args.host;
    if (args['unlock-desk']) cfg.unlockDesk = args['unlock-desk'];
    if (args.mode) cfg.mode = args.mode;
    if (args['pool-address']) cfg.poolAddress = args['pool-address'];
    if (args['data-dir']) cfg.dataDir = args['data-dir'];
    if (args['status-port'] !== undefined) cfg.statusPort = parsePortOpt(args['status-port'], '--status-port');
    if (args.allow !== undefined) cfg.allow = String(args.allow).split(',').map((x) => x.trim()).filter(Boolean);
    if (args.hathor !== undefined) cfg.hathor = Boolean(args.hathor);
    if (args['no-hathor']) cfg.hathor = false;
    if (args['hathor-payout']) cfg.hathorPayout = args['hathor-payout'];
    if (args['hathor-address']) cfg.hathorAddress = args['hathor-address'];
    if (cfg.mode && cfg.mode !== 'solo' && cfg.mode !== 'pool') { console.error('mode must be "solo" or "pool"'); process.exit(2); }
    const pool = cfg.mode === 'pool';
    if (pool) { if (!cfg.poolAddress) { console.error(`Pool mode needs poolAddress (the wallet every reward lands in). Run "hartii-miner init --pool" and edit ${file}, or pass --pool-address 0x...`); process.exit(2); } cfg.quaiAddress = cfg.poolAddress; if (cfg.hathor !== true) cfg.hathor = false; cfg.kawpow = false; }
    if (!cfg.quaiAddress) { console.error('No Quai address: run init and edit the config, or pass --quai 0x...'); process.exit(2); }
    const r = await runDoctor(cfg, { homeDir: homeDir() });
    console.log(args.json ? JSON.stringify(r, null, 1) : renderDoctor(r)); process.exitCode = r.ok ? 0 : 1; break;
  }
  case 'hashgate-pass': {
    const file = args.config || configPath();
    const loaded = loadConfig(file);
    const port = args['hashgate-port'] !== undefined
      ? parsePortOpt(args['hashgate-port'], '--hashgate-port')
      : (loaded.hashgatePort ?? DEFAULT_HASHGATE_PORT);
    const allowedOrigins = args['hashgate-origin'] !== undefined
      ? String(args['hashgate-origin']).split(',').map((x) => x.trim()).filter(Boolean)
      : (loaded.hashgateOrigins || []);
    let pass;
    try {
      pass = new HashGatePassServer({
        host: '127.0.0.1',
        port,
        pairingToken: args['hashgate-token'] ?? loaded.hashgateToken,
        allowedOrigins,
        stateFile: hashgatePassPath(),
      });
      await pass.listen();
    } catch (e) {
      if (e?.code === 'EADDRINUSE') {
        console.error(`Port ${port} is already in use: pass --hashgate-port <n>.`);
        process.exit(2);
      }
      console.error(`Failed to start HashGate Hardware Pass: ${printable(e?.message || String(e))}`);
      process.exit(2);
    }
    console.log(`Hartii Miner ${VERSION} HashGate Hardware Pass listening on ${pass.url} (loopback only, pairing required)`);
    console.log(`  Pairing token:    ${pass.pairingToken}`);
    console.log(`  Approved origins: ${pass.approvedOrigins.size ? [...pass.approvedOrigins].join(', ') : '(none yet — pair via POST /pair)'}`);
    let closing = false;
    const quitPass = async (why) => {
      if (closing) return;
      closing = true;
      console.log(`\nstopping HashGate Hardware Pass (${why})`);
      await pass.close();
      process.exit(0);
    };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
      process.on(sig, () => quitPass(sig === 'SIGINT' ? 'Ctrl+C' : sig));
    }
    break;
  }
  case 'test': { const r = await selftest(); process.exit(r.ok ? 0 : 1); break; }
  default: console.log(USAGE); process.exit(cmd ? 2 : 0);
}
