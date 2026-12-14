// Hathor mainnet address format: base58check over [version(1) + hash160(20) + checksum(4)], checksum = first 4 bytes of sha256d(version+hash).
// Version 0x28 -> starts with "H" (P2PKH), 0x64 -> "h" (multisig P2SH).
import { createHash } from 'node:crypto';
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();

export function checkHathorAddress(a) {
  const s = typeof a === 'string' ? a.trim() : '';
  if (!/^[1-9A-HJ-NP-Za-km-z]{34}$/.test(s)) return { ok: false, reason: 'a Hathor mainnet address is 34 base58 characters starting with H' };
  let n = 0n; for (const c of s) n = n * 58n + BigInt(ALPHA.indexOf(c));
  const raw = Buffer.from(n.toString(16).padStart(50, '0'), 'hex');
  if (raw.length !== 25) return { ok: false, reason: 'wrong length after decoding' };
  if (raw[0] !== 0x28 && raw[0] !== 0x64) return { ok: false, reason: 'not a Hathor mainnet address (wrong version byte; testnet addresses start with W or w)' };
  if (!sha256d(raw.subarray(0, 21)).subarray(0, 4).equals(raw.subarray(21))) return { ok: false, reason: 'checksum mismatch (typo?)' };
  return { ok: true, address: s, kind: raw[0] === 0x28 ? 'P2PKH' : 'P2SH' };
}
