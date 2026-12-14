// proofs.jsonl: one line per real network event (node answers to real submits). Never written for dry runs, never invented.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const QUAI_STATUS = { 0: 'sub', 1: 'valid', 2: 'block' }; // go-quai types.Sub / Valid / Block, returned by quai_submit*Block

/** Explorer links. Quaiscan is Blockscout based: /block/<hash> and /address/<addr>. Workshare hashes are not indexed as blocks (see README). */
export const quaiLinks = ({ hash, address }) => [hash && `https://quaiscan.io/block/${hash}`, address && `https://quaiscan.io/address/${address}`].filter(Boolean);
export const hathorLink = (hash) => `https://explorer.hathor.network/transaction/${hash}`;

export class ProofLog {
  constructor(file = null) { this.file = file; this.entries = []; }
  append(entry) {
    const e = { at: new Date().toISOString(), v: 1, ...entry };
    this.entries.push(e); if (this.entries.length > 200) this.entries.shift();
    if (this.file) { try { mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch { /* best effort, the in-memory copy stays */ } }
    return e;
  }
}
