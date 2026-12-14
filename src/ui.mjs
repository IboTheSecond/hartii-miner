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

/** Plain-text table of a MinerApp.snapshot(). */
export function renderTable(s, { balance } = {}) {
  const now = s.at, L = s.lanes, out = [];
  out.push(`Hartii Miner  uptime ${s.uptimeSec}s   Quai payout ${s.quaiAddress}`);
  out.push(`SHA-256 stratum :${s.ports.sha}   Scrypt stratum ${s.ports.scrypt ? ':' + s.ports.scrypt : 'off'}   KawPoW (GPU) ${s.ports.kawpow ? ':' + s.ports.kawpow : 'off'}   goal: ${s.goal ? `${s.networkAccepted}/${s.goal} accepted network submissions` : 'forever'}`);
  out.push('');
  out.push(`${pad('WORKER', 16)}${pad('ALGO', 9)}${pad('HASHRATE', 12)}${pad('DIFF', 10)}${pad('ACCEPTED', 10)}${pad('REJECTED', 10)}LAST SHARE`);
  if (!s.workers.length) out.push('(no workers connected yet: point an ASIC at this machine, see README)');
  for (const w of s.workers) out.push(`${pad(w.worker, 16)}${pad(w.algo, 9)}${pad(fmtHash(w.hashrate), 12)}${pad(+w.diff.toFixed(3), 10)}${pad(w.accepted, 10)}${pad(w.rejected, 10)}${ago(w.lastShare, now)}`);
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
  if (s.logs?.length) { out.push(''); out.push(...s.logs.map((l) => printable(l))); }
  return out.join('\n');
}
