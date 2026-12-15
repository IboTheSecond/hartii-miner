// Append-only JSONL ledger: crash-safe enough for money records, with size-based rotation. Node built-ins only.
//  - one JSON object per line, written with a single write() to an O_APPEND descriptor;
//  - data hits the OS immediately (a process crash or restart loses nothing); fsync runs every `syncMs` and on close,
//    and immediately for records appended with { sync: true } (rounds). A power cut can lose at most the last `syncMs` of shares;
//  - on open, a file that does not end in a newline (torn last line) gets one, so the torn fragment can never glue onto a new record;
//  - the reader skips lines that do not parse (the torn fragment) and says how many it skipped;
//  - rotation renames the live file to <name>-<timestamp>.jsonl and starts a new one. Nothing is ever deleted.
import { openSync, writeSync, fsyncSync, closeSync, readSync, readFileSync, readdirSync, renameSync, statSync, mkdirSync, existsSync, fstatSync } from 'node:fs';
import { join } from 'node:path';

export class JsonlLedger {
  /** @param {string} dir  @param {string} name base name, e.g. 'shares' -> shares.jsonl, shares-<ts>.jsonl */
  constructor(dir, name, { maxBytes = 64 * 1024 * 1024, syncMs = 1000, now = () => Date.now() } = {}) {
    Object.assign(this, { dir, name, maxBytes, syncMs, now });
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${name}.jsonl`);
    this.fd = null; this.size = 0; this.dirty = false; this.timer = null; this.seq = 0;
    this.#open();
    if (syncMs > 0) { this.timer = setInterval(() => this.flush(), syncMs); this.timer.unref?.(); }
  }

  #open() {
    this.fd = openSync(this.file, 'a');
    this.size = fstatSync(this.fd).size;
    if (this.size > 0) { // torn last line? isolate it
      const tail = Buffer.alloc(1); const rfd = openSync(this.file, 'r');
      try { readSync(rfd, tail, 0, 1, this.size - 1); } finally { closeSync(rfd); }
      if (tail[0] !== 0x0a) { writeSync(this.fd, '\n'); this.size += 1; }
    }
  }

  /** Append one record. Returns the record as written (with its `at` ISO time). */
  append(rec, { sync = false } = {}) {
    if (this.fd == null) throw new Error('ledger closed');
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), ...rec }) + '\n';
    if (this.size > 0 && this.size + Buffer.byteLength(line) > this.maxBytes) this.rotate();
    writeSync(this.fd, line);
    this.size += Buffer.byteLength(line); this.dirty = true;
    if (sync) this.flush();
    return JSON.parse(line);
  }

  flush() { if (this.fd != null && this.dirty) { try { fsyncSync(this.fd); } catch { /* best effort */ } this.dirty = false; } }

  rotate() {
    this.flush(); closeSync(this.fd);
    const ts = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    let target;
    do {
      const seq = String(++this.seq).padStart(6, '0');
      target = join(this.dir, `${this.name}-${ts}-${seq}.jsonl`);
    } while (existsSync(target));
    renameSync(this.file, target);
    this.#open();
  }

  close() { clearInterval(this.timer); if (this.fd != null) { this.flush(); closeSync(this.fd); this.fd = null; } }

  /** Rotated files oldest first, then the live file. */
  files() { return ledgerFiles(this.dir, this.name); }
}

export function ledgerFiles(dir, name) {
  if (!existsSync(dir)) return [];
  const live = `${name}.jsonl`;
  const rotated = readdirSync(dir).filter((f) => f.startsWith(`${name}-`) && f.endsWith('.jsonl')).sort(); // ISO timestamps sort by time
  return [...rotated, ...(existsSync(join(dir, live)) ? [live] : [])].map((f) => join(dir, f));
}

/** Read every record of every file of a ledger, oldest first. Unparseable lines are counted, not thrown. */
export function readLedger(dir, name) {
  const out = []; let skipped = 0;
  for (const f of ledgerFiles(dir, name)) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { skipped++; }
    }
  }
  return { records: out, skipped };
}

/** Read records newest first until `stop(record)` returns true for the accumulated set (used to rebuild the PPLNS window). */
export function readLedgerTail(dir, name, wantMoreAfter) {
  const files = ledgerFiles(dir, name).reverse(); const picked = [];
  for (const f of files) {
    const recs = [];
    for (const line of readFileSync(f, 'utf8').split('\n')) { if (!line) continue; try { recs.push(JSON.parse(line)); } catch { /* torn line */ } }
    for (let i = recs.length - 1; i >= 0; i--) { picked.push(recs[i]); if (!wantMoreAfter(picked)) return picked.reverse(); }
  }
  return picked.reverse();
}

export const fileSize = (f) => { try { return statSync(f).size; } catch { return 0; } };
