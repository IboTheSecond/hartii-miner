// Quai address handling. The Quai RPC rejects addresses whose letter case is not the EIP-55 style checksum ("could not coalesce error"),
// so a lowercase paste would silently produce a miner that never gets a template. We check it up front and offer the fixed spelling.
import { keccak256 } from './lib/keccak.mjs';
import { DEFAULT_TEST_QUAI_ADDRESS } from './constants.mjs';

export const toChecksum = (addr) => {
  const lower = String(addr).replace(/^0x/i, '').toLowerCase();
  const h = keccak256(Buffer.from(lower, 'ascii')).toString('hex');
  let out = '0x';
  for (let i = 0; i < lower.length; i++) out += parseInt(h[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
};

/** @returns {{ok:boolean, address?:string, reason?:string, suggestion?:string}} */
export function checkQuaiAddress(a) {
  const s = typeof a === 'string' ? a.trim() : '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return { ok: false, reason: 'not 0x followed by 40 hex characters' };
  if (!/^0x00[0-7]/i.test(s)) return { ok: false, reason: 'not a Cyprus-1 Quai address (expected 0x00 followed by a byte below 0x80)' };
  const good = toChecksum(s);
  if (s !== good) return { ok: false, reason: /[A-F]/.test(s.slice(2)) && /[a-f]/.test(s.slice(2)) ? 'mixed-case but the checksum does not match (typo?)' : 'the Quai RPC needs the checksummed spelling', suggestion: good };
  return { ok: true, address: good };
}

/** True when `a` is Hartii's public test/treasury address (any letter case). A miner must never be pointed at it by default. */
export const isTestPayee = (a) => String(a || '').trim().toLowerCase() === DEFAULT_TEST_QUAI_ADDRESS.toLowerCase();
