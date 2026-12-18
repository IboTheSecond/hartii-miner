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
    this.closed = false; this.rotateBackoffUntil = 0; this.rotateErrors = 0; this.lastError = null;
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
    if (this.closed) throw new Error('ledger closed');
    if (this.fd == null) this.#open();
    const out = { at: new Date(this.now()).toISOString(), ...rec };
    const line = JSON.stringify(out) + '\n';
    const bytes = Buffer.byteLength(line);
    if (this.size > 0 && this.size + bytes > this.maxBytes && this.now() >= this.rotateBackoffUntil) this.rotate();
    if (this.fd == null) this.#open();
    writeSync(this.fd, line);
    this.size += bytes; this.dirty = true;
    if (sync) this.flush();
    return out;
  }

  flush() { if (this.fd != null && this.dirty) { try { fsyncSync(this.fd); } catch { /* best effort */ } this.dirty = false; } }

  rotate() {
    this.flush();
    if (this.fd != null) { closeSync(this.fd); this.fd = null; }
    const ts = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    let target;
    do {
      const seq = String(++this.seq).padStart(6, '0');
      target = join(this.dir, `${this.name}-${ts}-${seq}.jsonl`);
    } while (existsSync(target));
    try {
      renameSync(this.file, target);
      this.rotateBackoffUntil = 0;
    } catch (e) {
      // Transient Windows file lock (EBUSY/EPERM) or target error: reopen live file in append mode so mining continues without EBADF
      this.rotateErrors++;
      this.lastError = e.code || e.message;
      this.rotateBackoffUntil = this.now() + 5000;
      this.#open();
      return false;
    }
    this.#open();
    return true;
  }

  close() { this.closed = true; clearInterval(this.timer); if (this.fd != null) { this.flush(); try { closeSync(this.fd); } finally { this.fd = null; } } }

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

/**
 * Read records newest first in reverse 256 KiB chunks until `wantMoreAfter(picked, newestRec)` returns false.
 * Avoids reading/parsing entire multi-MB ledger files when only the tail window is needed.
 */
export function readLedgerTail(dir, name, wantMoreAfter) {
  const files = ledgerFiles(dir, name).reverse();
  const picked = [];
  const CHUNK = 256 * 1024;
  for (const f of files) {
    let fd = null;
    try {
      fd = openSync(f, 'r');
      let end = fstatSync(fd).size;
      let carry = Buffer.alloc(0);
      while (end > 0) {
        const len = Math.min(CHUNK, end);
        const pos = end - len;
        const buf = Buffer.allocUnsafe(len);
        const got = readSync(fd, buf, 0, len, pos);
        const slice = got === len ? buf : buf.subarray(0, got);
        const combined = carry.length ? Buffer.concat([slice, carry]) : slice;
        let parseBuf = combined;
        if (pos > 0) {
          const nl = combined.indexOf(0x0a);
          if (nl < 0) { carry = combined; end = pos; continue; }
          carry = combined.subarray(0, nl);
          parseBuf = combined.subarray(nl + 1);
        } else {
          carry = Buffer.alloc(0);
        }
        const lines = parseBuf.toString('utf8').split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (!line) continue;
          let rec;
          try { rec = JSON.parse(line); } catch { continue; }
          picked.push(rec);
          if (!wantMoreAfter(picked, rec)) return picked.reverse();
        }
        end = pos;
      }
    } finally {
      if (fd != null) try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return picked.reverse();
}

export const fileSize = (f) => { try { return statSync(f).size; } catch { return 0; } };
