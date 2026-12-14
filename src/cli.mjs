#!/usr/bin/env node
// hartii-miner start | status | test | init
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { MinerApp } from './app.mjs';
import { configPath, statusPath, proofsPath, guardPath, loadConfig, writeConfig, EXAMPLE_CONFIG, isQuaiAddress } from './config.mjs';
import { BANNER_LINE, HARTII_HATHOR_ADDRESS, HATHOR_MINER_SHARE_PERCENT, DEFAULT_TEST_QUAI_ADDRESS, DEFAULTS } from './constants.mjs';
import { renderTable } from './ui.mjs';
import { htrBalance } from './hathor/balance.mjs';
import { selftest } from './selftest.mjs';
import { HathorGuard } from './guard.mjs';
import { fetchLiveProfit, renderProfitTable } from './profit.mjs';

const USAGE = `hartii-miner <command> [options]
  init                     write ~/.hartii-miner/config.json (edit quaiAddress!)
  start [options]          run the local pool (SHA-256 :3333, Scrypt :3334, KawPoW GPU :3335)
  status                   show the last status of a running miner + Hartii Hathor address balance
  guard [reset]            show the no-leak guard state of the Hathor lane (reset re-enables a tripped lane)
  proofs                   print the last real network finds from proofs.jsonl
  profit [--sha 100 ...]   live profitability & stale-loss breakdown (SHA, Scrypt, KawPoW, Hathor, RSK, Lockup)
  test                     offline self-test with the bundled CPU miner
options for start:
  --config <file>          config path (default ~/.hartii-miner/config.json)
  --quai <0x address>      your Quai payout address
  --ws <wss://...>         optional Quai WebSocket URL for instant newHeads template refresh
  --port <n> --scrypt-port <n> --kawpow-port <n> --host <ip>
  --goal <n|forever>       stop after n network submissions accepted by Quai/Hathor nodes (default forever)
  --no-hathor  --no-scrypt  --no-kawpow  --dry-run (never submit)  --plain (no screen redraw)`;

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) { a._.push(t); continue; }
    const k = t.slice(2);
    if (['no-hathor', 'no-scrypt', 'no-kawpow', 'dry-run', 'plain', 'json'].includes(k)) a[k] = true; else a[k] = argv[++i];
  }
  return a;
}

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
  if (args.ws) cfg.quaiWs = args.ws;
  if (args['no-hathor']) cfg.hathor = false;
  if (args['no-scrypt']) cfg.scrypt = false;
  if (args['dry-run']) cfg.dryRun = true;
  if (args.goal) cfg.goal = args.goal === 'forever' ? null : Number(args.goal);
  if (!cfg.quaiAddress) { console.error(`No Quai payout address. Run "hartii-miner init" and edit ${file}, or pass --quai 0x...`); process.exit(2); }
  if (!isQuaiAddress(cfg.quaiAddress)) { console.error(`${cfg.quaiAddress} is not a Quai Cyprus-1 address (expected 0x00 followed by a byte below 0x80, 20 bytes).`); process.exit(2); }
  if (cfg.hathor !== false) cfg.hathor = true;
  if (cfg.scrypt !== false) cfg.scrypt = true;
  if (cfg.kawpow !== false) cfg.kawpow = true;

  console.log(`Hartii Miner 0.2.0 (MIT, open source, no pool fee)\n  Quai: your hash earns Quai paid to ${cfg.quaiAddress}\n  ${cfg.hathor ? BANNER_LINE : 'Hathor lane is OFF (Quai only).'}\n  Hathor payout address (Hartii, public): ${HARTII_HATHOR_ADDRESS}; blocks carry your Quai address as the on-chain tag so Hartii can pay your ${HATHOR_MINER_SHARE_PERCENT}%.`);
  cfg.proofsFile ??= proofsPath(); cfg.guardFile ??= guardPath();
  const app = new MinerApp(cfg);
  await app.start();
  const tty = process.stdout.isTTY && !args.plain;
  let n = 0;
  const tick = () => {
    const s = app.snapshot();
    mkdirSync(dirname(statusPath()), { recursive: true }); writeFileSync(statusPath(), JSON.stringify(s));
    const text = renderTable(s);
    if (tty) process.stdout.write('\x1b[2J\x1b[H' + text + '\n'); else if (n++ % 10 === 0) console.log(text + '\n');
  };
  const t = setInterval(tick, 2000); tick();
  const quit = async (why) => { clearInterval(t); console.log(`\nstopping (${why})`); await app.stop(); process.exit(0); };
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
    writeConfig(EXAMPLE_CONFIG, p); console.log(`Wrote ${p}. The default quaiAddress is Hartii's public test address: replace it with yours.`); break;
  }
  case 'start': await start(); break;
  case 'status': await status(); break;
  case 'guard': {
    const g = new HathorGuard({ file: args.config ? null : guardPath() });
    if (args._[1] === 'reset') { g.reset(); console.log('guard reset: the Hathor lane runs its A/B trial again.'); }
    console.log(JSON.stringify(g.toJSON(), null, 1)); break;
  }
  case 'proofs': {
    let t = ''; try { t = readFileSync(proofsPath(), 'utf8'); } catch { /* none yet */ }
    console.log(t ? t.trim().split('\n').slice(-Number(args.n || 20)).join('\n') : 'no proofs yet (a proof is written only when a node answers a real submit).'); break;
  }
  case 'profit': {
    const p = await fetchLiveProfit({
      quaiRpc: loadConfig(args.config || configPath()).quaiRpc || DEFAULTS.quaiRpc,
      shaTHs: Number(args.sha || 100), scryptGHs: Number(args.scrypt || 10), kawpowMHs: Number(args.kawpow || 100),
    });
    console.log(args.json ? JSON.stringify(p, null, 1) : renderProfitTable(p)); break;
  }
  case 'test': { const r = await selftest(); process.exit(r.ok ? 0 : 1); break; }
  default: console.log(USAGE); process.exit(cmd ? 2 : 0);
}
