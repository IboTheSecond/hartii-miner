// proofs.jsonl: one line per real network event (node answers to real submits). Never written for dry runs, never invented.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { printable } from './security.mjs';

export const QUAI_STATUS = { 0: 'sub', 1: 'valid', 2: 'block' }; // go-quai types.Sub / Valid / Block, returned by quai_submit*Block

/** Explorer links. Quaiscan is Blockscout based: /block/<hash> and /address/<addr>. Workshare hashes are not indexed as blocks (see README). */
export const quaiLinks = ({ hash, address }) => [hash && `https://quaiscan.io/block/${hash}`, address && `https://quaiscan.io/address/${address}`].filter(Boolean);
export const hathorLink = (hash) => `https://explorer.hathor.network/transaction/${hash}`;

/** Format a proof entry as a single copy-pasteable verification line: `lane | hash | status | url`. */
export function formatProofLine(e) {
  if (!e || typeof e !== 'object') return '';
  const lane = printable(e.lane || e.kind || 'unknown');
  const hash = printable(e.hash || '-');
  const status = printable(e.outcome === 'accepted'
    ? (e.statusName || (e.status != null ? QUAI_STATUS[e.status] : null) || 'accepted')
    : (e.outcome || e.kind || 'event'));
  const rawUrl = Array.isArray(e.links) && e.links[0]
    ? e.links[0]
    : (lane === 'hathor' && e.hash ? hathorLink(e.hash) : (e.hash ? `https://quaiscan.io/block/${e.hash}` : '-'));
  return `${lane} | ${hash} | ${status} | ${printable(rawUrl)}`;
}

/** Read up to `limit` most recent parsed entries from proofs.jsonl. */
export function readProofEntries(file, limit = 20) {
  let raw = '';
  try { raw = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.trim().split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip torn line */ }
  }
  return limit > 0 ? out.slice(-limit) : out;
}

export class ProofLog {
  constructor(file = null) { this.file = file; this.entries = []; }
  append(entry) {
    const e = { at: new Date().toISOString(), v: 1, ...entry };
    this.entries.push(e); if (this.entries.length > 200) this.entries.shift();
    if (this.file) { try { mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch { /* best effort, the in-memory copy stays */ } }
    return e;
  }
}
