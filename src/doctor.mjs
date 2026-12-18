// `hartii-miner doctor`: one command that says what is wrong before a miner is pointed at the pool.
import net from 'node:net';
import { existsSync, mkdirSync, accessSync, constants as fsc } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cpus } from 'node:os';
import { checkQuaiAddress, isTestPayee } from './address.mjs';
import { quaiTag } from './hathor/client.mjs';
import { QuaiClient } from './quai/client.mjs';
import { HathorClient } from './hathor/client.mjs';
import { verifyUnlockDeskCode, validateLockupContractConfig } from './quai/ledger-advisor.mjs';
import { discoverNativeShaBin } from './sha256d-worker.mjs';
import { targetToHashes } from './earnings.mjs';
import { isLoopback, unsafeEndpoint, parseAllow, printable } from './security.mjs';

const portFree = (host, port) => new Promise((res) => { const s = net.createServer(); s.once('error', (e) => res(e.code || 'error')); s.listen(port, host, () => s.close(() => res(null))); });
const ms = async (fn) => { const t = Date.now(); const v = await fn(); return [v, Date.now() - t]; };

function probeNativeSha() {
  const bin = discoverNativeShaBin();
  if (!bin) return { active: false, detail: 'JS midstate fallback (build native-sha with cargo build --release for ~35x faster SHA-NI/AVX2)' };
  try {
    const raw = execFileSync(bin, ['info', '--json'], { encoding: 'utf8', timeout: 2000 });
    const info = JSON.parse(raw.trim());
    return { active: true, detail: `hartii-sha v${info.version} active (${info.tier} hardware SIMD)` };
  } catch {
    return { active: true, detail: `${bin} detected` };
  }
}

/** @returns {Promise<{checks:{name:string,status:'ok'|'warn'|'fail',detail:string}[], ok:boolean}>} */
export async function runDoctor(cfg, { quai = new QuaiClient({ rpc: cfg.quaiRpc }), hathor = new HathorClient({ node: cfg.hathorNode }), now = () => Date.now(), nodeVersion = process.versions.node, homeDir = null, portProbe = portFree, allowedDeskCodeHashes = undefined } = {}) {
  const checks = []; const add = (name, status, detail) => checks.push({ name, status, detail });
  const major = Number(nodeVersion.split('.')[0]);
  add('Node.js', major >= 20 ? 'ok' : 'fail', major >= 20 ? `v${nodeVersion}` : `v${nodeVersion} is too old, Hartii Miner needs Node 20 or newer`);
  const nativeSha = probeNativeSha();
  add('CPU & SHA engine', 'ok', `${cpus().length} logical cores; ${nativeSha.detail}`);

  const a = checkQuaiAddress(cfg.quaiAddress);
  add('Quai address', a.ok ? 'ok' : 'fail', a.ok ? a.address : `${a.reason}${a.suggestion ? `. Use ${a.suggestion}` : ''}`);
  if (a.ok && isTestPayee(cfg.quaiAddress) && !cfg.allowTestAddress) add('Payout is not yours', 'fail', "this is Hartii's public test address: every Quai reward would go to Hartii. Set your own address");
  for (const [what, list, ws] of [['quaiRpc', cfg.quaiRpc], ['hathorNode', cfg.hathorNode], ['quaiWs', cfg.quaiWs, true]]) for (const u of [].concat(list ?? [])) { const why = unsafeEndpoint(u, { ws }); if (why) add(`Endpoint ${what}`, 'fail', why); }
  if (cfg.hathor && a.ok) { try { quaiTag(cfg.quaiAddress); add('Hathor tag', 'ok', 'your address is embedded in every Hathor block you find (the 10% share is paid to it)'); } catch (e) { add('Hathor tag', 'fail', e.message); } }
  else add('Hathor lane', 'ok', 'OFF (default, Quai-only; pass --hathor to opt in)');

  if (cfg.unlockDesk) {
    const desk = await verifyUnlockDeskCode(quai, cfg.unlockDesk, allowedDeskCodeHashes ? { allowedCodeHashes: allowedDeskCodeHashes } : {});
    add('UnlockDesk contract', desk.ok ? 'ok' : 'fail', desk.ok ? `${desk.address} matches UnlockDesk runtime bytecode (${desk.codeBytes} bytes, hash ${desk.codeHash.slice(0, 14)}...)` : desk.reason);
    const lbCheck = validateLockupContractConfig({ lockupContract: cfg.unlockDesk, lockByte: cfg.nodeLockByte ?? 0 });
    if (!lbCheck.ok) {
      add('UnlockDesk lock byte', cfg.dryRun === false ? 'fail' : 'warn', lbCheck.reason);
    } else {
      add('UnlockDesk lock byte', 'ok', `nodeLockByte=${lbCheck.lockByte} (valid 1..3 lock tier for UnlockDesk)`);
    }
  }

  if (homeDir) { try { mkdirSync(homeDir, { recursive: true }); accessSync(homeDir, fsc.W_OK); add('Home folder', 'ok', `${homeDir} is writable (proofs.jsonl, guard.json, status.json)`); } catch (e) { add('Home folder', 'fail', `${homeDir}: ${e.message}`); } }

  if (Array.isArray(cfg.allow) && cfg.allow.length) {
    try {
      parseAllow(cfg.allow);
      add('Allowlist', 'ok', `${cfg.allow.map((x) => printable(x)).join(', ')}`);
    } catch (e) {
      add('Allowlist', 'fail', printable(e.message));
    }
  }

  const effStatusPort = cfg.statusPort === undefined ? (cfg.mode === 'pool' ? 3380 : null) : cfg.statusPort;
  const ports = [
    ['SHA-256 ASIC', cfg.host, cfg.port],
    cfg.scrypt ? ['Scrypt ASIC', cfg.host, cfg.scryptPort] : null,
    cfg.kawpow ? ['KawPoW GPU', cfg.host, cfg.kawpowPort] : null,
    effStatusPort != null && effStatusPort !== false ? ['Status HTTP', cfg.statusHost || '127.0.0.1', effStatusPort] : null,
  ].filter(Boolean);
  for (const [label, pHost, p] of ports) {
    const r = await portProbe(pHost, p);
    add(`Port ${p} (${label})`, r ? 'warn' : 'ok', r ? `${r}: already in use. If Hartii Miner is already running that is fine, otherwise pick another port` : 'free');
  }
  const hasAllow = Array.isArray(cfg.allow) && cfg.allow.length > 0;
  add('Bind address', isLoopback(cfg.host) || hasAllow ? 'ok' : 'warn', isLoopback(cfg.host) ? `${cfg.host} (this computer only)` : hasAllow ? `${cfg.host} restricted to allowlist (${cfg.allow.map((x) => printable(x)).join(', ')})` : `${cfg.host} exposes the pool to your network. Use --allow 192.168.1.0/24 (your LAN) so only your own miners can connect; never forward these ports on your router`);

  for (const [pow, label] of [['sha', 'SHA-256'], ['scrypt', 'Scrypt'], ['kawpow', 'KawPoW']]) {
    if ((pow === 'scrypt' && !cfg.scrypt) || (pow === 'kawpow' && !cfg.kawpow)) continue;
    try {
      const [t, rtt] = await ms(() => quai.getTemplate(pow, cfg.quaiAddress));
      const age = Math.round(now() / 1000 - Number(t.curtime));
      const hashes = targetToHashes(t.target);
      add(`Quai ${label} template`, rtt > 2000 || Math.abs(age) > 30 ? 'warn' : 'ok', `height ${t.height}, ${rtt} ms from ${t.endpoint}, template time ${age >= 0 ? `${age}s old` : `${-age}s ahead (check your clock)`}, a workshare needs about ${hashes ? (hashes / 1e12).toFixed(2) : '?'} TH`);
    } catch (e) { add(`Quai ${label} template`, pow === 'sha' ? 'fail' : 'warn', e.message); }
  }
  if (cfg.hathor && a.ok) {
    try { const [t, rtt] = await ms(() => hathor.getTemplate({ address: cfg.hathorAddress, tag: quaiTag(cfg.quaiAddress) })); add('Hathor node', 'ok', `${rtt} ms from ${t.endpoint}, height ${t.height ?? '?'}, ${t.parents?.length ?? '?'} parents`); }
    catch (e) { add('Hathor node', 'warn', `${e.message}. Quai mining is unaffected; the Hathor lane stays off until a node answers`); }
  }
  if (cfg.notify?.command) add('Notify command', existsSync(String(cfg.notify.command).split(/\s+/)[0]) || !/[\\/]/.test(String(cfg.notify.command)) ? 'ok' : 'warn', String(cfg.notify.command));
  else add('Notify command', 'warn', 'not set: accepted finds are only logged and written to proofs.jsonl. Set notify.command in config.json to get a message');
  return { checks, ok: !checks.some((c) => c.status === 'fail') };
}

export const renderDoctor = (r) => r.checks.map((c) => `${{ ok: ' OK  ', warn: ' WARN', fail: ' FAIL' }[c.status]} ${c.name.padEnd(24)} ${c.detail}`).join('\n') + `\n\n${r.ok ? 'No blocking problems found.' : 'Fix the FAIL lines above, then run doctor again.'}`;
