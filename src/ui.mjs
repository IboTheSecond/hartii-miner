import { HATHOR_MINER_SHARE_PERCENT } from './constants.mjs';
import { printable } from './security.mjs';

export function fmtHash(h) {
  if (!h) return '0 H/s';
  const u = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s']; let i = 0;
  while (h >= 1000 && i < u.length - 1) { h /= 1000; i++; }
  return `${h.toFixed(h < 10 ? 2 : 1)} ${u[i]}`;
}
const ago = (t, now) => (t ? `${Math.max(0, Math.round((now - t) / 1000))}s ago` : 'never');
const pad = (s, n) => String(s).padEnd(n).slice(0, n);

/** Pool mode: PPLNS window, rounds, worker stats. */
export function renderPool(s) {
  const out = [`Hartii Miner ${printable(s.version || '')} ${printable(s.mode)} mode   uptime ${s.uptimeSec}s   coinbase ${printable(s.quaiAddress)}`, ''];
  out.push(`${pad('WORKER', 14)}${pad('ADDRESS', 14)}${pad('1m', 11)}${pad('15m', 11)}${pad('DIFF', 9)}${pad('SH/MIN', 8)}${pad('TF', 7)}${pad('OK', 7)}${pad('STALE', 7)}${pad('BAD', 6)}LAST`);
  if (!s.workers.length) out.push('(no workers connected)');
  for (const w of s.workers) out.push(`${pad(printable(w.worker), 14)}${pad(printable(w.address || '').slice(0, 10) + '..', 14)}${pad(fmtHash(w.hashrate1m), 11)}${pad(fmtHash(w.hashrate15m), 11)}${pad(+w.diff.toPrecision(3), 9)}${pad(w.sharesPerMin, 8)}${pad(w.avgTimeFactor ?? '-', 7)}${pad(w.accepted, 7)}${pad(w.stale, 7)}${pad(w.invalid, 6)}${ago(w.lastShare, s.at)}`);
  const p = s.pool;
  if (!p) out.push('', 'Solo mode: no pool accounting.');
  else {
    out.push('', `PPLNS: window ${p.windowWorkshares} workshares (${p.windowShares} shares in memory), fee ${p.feePercent}%, rounds recorded ${p.rounds}`);
    for (const x of p.window.slice(0, 10)) out.push(`  ${printable(x.address)}  ${x.pct}%`);
    out.push('Recent rounds (node-accepted workshares):'); for (const r of p.recentRounds.slice(-5)) out.push(`  ${new Date(r.t).toISOString().slice(11, 19)} ${printable(r.lane)} ${r.status === 2 ? 'block' : 'workshare'} height ${r.height} ${printable(r.hash)}`);
  }
  out.push('', 'TF = average share-age factor the node applies (1.00 = no discount; shares older than 3 s against the template signature lose up to 30%).');
  out.push(`Quai SHA: submitted ${s.lanes.quai.submitted}, accepted ${s.lanes.quai.accepted}, rejected ${s.lanes.quai.rejected}; ${printable(s.lanes.quai.last)}`);
  return out.join('\n');
}

/** Plain-text table of a MinerApp.snapshot(). */
export function renderTable(s, { balance } = {}) {
  const now = s.at, L = s.lanes, out = [];
  out.push(`Hartii Miner  uptime ${s.uptimeSec}s   Quai payout ${printable(s.quaiAddress)}`);
  out.push(`SHA-256 stratum :${s.ports.sha}   Scrypt stratum ${s.ports.scrypt ? ':' + s.ports.scrypt : 'off'}   KawPoW (GPU) ${s.ports.kawpow ? ':' + s.ports.kawpow : 'off'}   goal: ${s.goal ? `${s.networkAccepted}/${s.goal} accepted network submissions` : 'forever'}`);
  out.push('');
  out.push(`${pad('WORKER', 16)}${pad('ALGO', 9)}${pad('HASHRATE', 12)}${pad('DIFF', 10)}${pad('ACCEPTED', 10)}${pad('REJECTED', 10)}LAST SHARE`);
  if (!s.workers.length) out.push('(no workers connected yet: point an ASIC at this machine, see README)');
  for (const w of s.workers) out.push(`${pad(printable(w.worker), 16)}${pad(printable(w.algo), 9)}${pad(fmtHash(w.hashrate), 12)}${pad(+w.diff.toFixed(3), 10)}${pad(w.accepted, 10)}${pad(w.rejected, 10)}${ago(w.lastShare, now)}`);
  out.push(`${pad('TOTAL', 16)}${pad('', 9)}${pad(fmtHash(s.shaHashrate + s.scryptHashrate + (s.kawpowHashrate || 0)), 12)}${pad('', 10)}${pad(s.shares.accepted, 10)}${pad(s.shares.rejected, 10)}`);
  out.push('');
  const lane = (name, l, extra = '') => out.push(`${pad(name, 14)}height ${pad(l.height ?? '-', 9)}template ${pad(ago(l.lastTemplateAt, now), 10)}target hits ${pad(l.hits, 4)}submitted ${pad(l.submitted, 4)}accepted ${pad(l.accepted, 4)}rejected ${pad(l.rejected, 4)}${extra}`);
  lane('Quai SHA', L.quai); if (s.ports.scrypt) lane('Quai Scrypt', L.quaiScrypt); if (s.ports.kawpow) lane('Quai KawPoW', L.quaiKawpow, '(Quai only: no merge coin exists for KawPoW)');
  lane('Hathor', L.hathor, s.hathorJob && !s.hathorJob.active && s.hathorJob.skip ? `(off this job: ${s.hathorJob.skip})` : '');
  out.push(`last Quai:   ${printable(L.quai.last)}`); out.push(`last Hathor: ${printable(L.hathor.last)}`);
  out.push('');
  const e = s.est;
  out.push('Expected values (pure luck, not a promise; nothing here confirms any payment):');
  out.push(`  Hathor: ${e.hathorBlocksPerDay == null ? 'no template yet' : `${e.hathorBlocksPerDay.toExponential(2)} blocks/day, ~${e.hathorHtrPerDay.toExponential(2)} HTR/day found; ${s.hathorPayout === 'own' ? 'blocks pay your own Hathor address' : `your ${HATHOR_MINER_SHARE_PERCENT}% is paid in QUAI by Hartii`}`}`);
  out.push(`  Quai:   ${e.quaiTargetHitsPerDay == null ? 'no template yet' : `${e.quaiTargetHitsPerDay.toExponential(2)} target-meeting shares/day (QUAI per share is decided by the network, not computed here)`}`);
  const eg = s.earnings;
  if (eg) {
    const q = (v) => (v == null ? 'n/a' : v < 0.01 ? v.toExponential(2) : v.toFixed(3)), e = (v) => (v == null ? 'n/a' : v.toFixed(2));
    out.push('Estimated earnings per day (hashrate x live targets; lumpy lottery, not a promise):');
    for (const l of eg.lanes) if (l.hashrate) out.push(`  ${pad(l.lane, 34)}${pad(q(l.quaiPerDay) + ' QUAI', 16)}${e(l.eurPerDay)} EUR`);
    out.push(`  ${pad('TOTAL', 34)}${pad(q(eg.totalQuaiPerDay) + ' QUAI', 16)}${e(eg.totalEurPerDay)} EUR${eg.quaiEur ? `   (1 QUAI = ${eg.quaiEur} EUR)` : '   (no price yet)'}`);
    out.push(`  measured: ${eg.rejectPct == null ? 'no shares yet' : `${eg.rejectPct.toFixed(2)}% shares rejected, ${(eg.staleAcceptedPct ?? 0).toFixed(2)}% accepted inside the stale grace`}${eg.networkRejectPct == null ? '' : `; ${eg.networkRejectPct.toFixed(0)}% of network submits refused`}`);
  }
  if (balance) out.push(`  Hartii Hathor address ${balance.address}: ${balance.htr.toFixed(2)} HTR (public explorer, read-only)`);
  if (s.lmt?.activeLockedWorkers || s.lmt?.trancheCount) {
    out.push('');
    out.push(`Liquid Mining Tranches (LMT / UnlockDesk): ${s.lmt.activeLockedWorkers} locked worker(s), ${s.lmt.trancheCount} epoch tranche(s)`);
    for (const w of s.lmt.lockedWorkers) {
      const modeNote = s.lmt.layout === 'desk' ? 'fixed at mint' : 'at redeem';
      out.push(w.bonusApplies
        ? `  worker ${pad(w.worker, 14)} lock ${w.lockMonths}m (~${w.lockDays} days, +${(w.bonusBps / 100).toFixed(2)}% ${modeNote})  break-even <= ${(w.breakEvenDiscountBps / 100).toFixed(2)}%  floor ${w.autoSellFloorBps ? `${(w.autoSellFloorBps / 100).toFixed(2)}%` : 'manual'}`
        : `  worker ${pad(w.worker, 14)} asked lock ${w.lockMonths}m: NOT applied (this pool's work is lock ${s.lmt.appliedLockByte ?? 0}; a lock needs your own go-quai node, config nodeLockByte)`);
    }
  }
  if (s.hashgatePass?.enabled) {
    out.push(`HashGate Pass: ${printable(s.hashgatePass.url)} (${s.hashgatePass.pairedOriginsCount} paired origins, ${s.hashgatePass.totalSolved} solves, ${s.hashgatePass.totalHashes} hashes)`);
  }
  if (s.logs?.length) { out.push(''); out.push(...s.logs.map((l) => printable(l))); }
  return out.join('\n');
}
