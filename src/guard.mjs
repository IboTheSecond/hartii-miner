// No-leak guard for the Hathor lane.
//
// The Hathor commitment ("Hath" + base hash) lives inside the free 42-byte push of the Quai parent coinbase. By go-quai's code
// that push is never parsed (ExtractSealHash/Height/SignatureTime skip it by length), but a Quai node has NEVER accepted such a
// submit on-chain. If the node refuses real Quai submits because of it, the miner loses Quai income. This guard watches the
// first real submits and switches the Hathor lane off before it can keep costing money.
//
// States
//   trial     jobs alternate: even jobs carry the commitment, odd jobs carry only the pool tag (same layout, same sizes).
//             Both arms are counted. `proveAfter` accepted commitment submits and zero structure rejections -> proven.
//   proven    every job carries the commitment. A structure rejection drops back to suspect.
//   suspect   one commitment submit was refused for a structure reason. Jobs carry no commitment until a control submit is
//             accepted, then one more commitment trial runs.
//   disabled  tripped: a commitment submit was refused for a structure reason AND the control arm was accepted (or a second
//             structure rejection happened). The lane stays off, persisted in the guard file, until `hartii-miner guard reset`.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Classify a node/RPC error message. 'structure' = the block layout/signature/coinbase was refused; the rest are not our fault. */
export function classifyReject(msg) {
  const m = String(msg || '');
  if (/fetch failed|timeout|aborted|ECONN|ENOTFOUND|HTTP 5\d\d|HTTP 429|socket|network/i.test(m)) return 'transport';
  if (/pending block body|stale|already (known|exists)|known block|too old|not (the )?(latest|current|best)|uncle|lower than|older|duplicate|ErrKnown|underpriced|parent.*(unknown|not found)|unknown ancestor|future block/i.test(m)) return 'stale';
  if (/extract|decode|parse|scriptSig|seal ?hash|coinbase|merkle|signature|auxpow|binding|height mismatch|prev out point|too short|payload|invalid (header|transaction|block)|malformed|pow type|must (include|have)|not a valid/i.test(m)) return 'structure';
  return 'other';
}

const blank = () => ({ accepted: 0, structure: 0, stale: 0, other: 0 });

export class HathorGuard {
  /** @param {{file?:string|null, mode?:'ab'|'always'|'off', proveAfter?:number, tripAfter?:number, onEvent?:(e:object)=>void}} o */
  constructor({ file = null, mode = 'ab', proveAfter = 3, tripAfter = 2, onEvent = () => {} } = {}) {
    Object.assign(this, { file, mode, proveAfter, tripAfter, onEvent });
    this.state = mode === 'off' ? 'proven' : 'trial';
    this.commit = blank(); this.control = blank(); this.updatedAt = null; this.trippedAt = null; this.trippedReason = null;
    this.armN = 0;
    this.#load();
  }

  #load() {
    if (!this.file) return;
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8'));
      if (['trial', 'proven', 'suspect', 'disabled'].includes(s.state)) { this.state = s.state; this.commit = { ...blank(), ...s.commit }; this.control = { ...blank(), ...s.control }; this.trippedAt = s.trippedAt ?? null; this.trippedReason = s.trippedReason ?? null; }
    } catch { /* first run */ }
    if (this.mode === 'off' && this.state !== 'disabled') this.state = 'proven';
  }
  #save() {
    this.updatedAt = new Date().toISOString();
    if (!this.file) return;
    try { mkdirSync(dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify(this.toJSON(), null, 1)); } catch { /* best effort */ }
  }
  toJSON() { return { state: this.state, mode: this.mode, commit: this.commit, control: this.control, trippedAt: this.trippedAt, trippedReason: this.trippedReason, updatedAt: this.updatedAt }; }

  /**
   * Should the next Hathor-capable job carry the commitment? In a trial the answer strictly alternates on this guard's OWN counter.
   * (It used to follow the job id, which Scrypt, KawPoW and Hathor refreshes also advance: with a Scrypt lane running, every SHA job could land on the same parity and the A/B trial never ran.)
   */
  armForJob() {
    if (this.state === 'disabled' || this.state === 'suspect') return false;
    if (this.state === 'proven' || this.mode === 'always') return true;
    return this.armN++ % 2 === 0; // trial: alternate
  }
  get laneOn() { return this.state !== 'disabled'; }

  reset() { this.state = this.mode === 'off' ? 'proven' : 'trial'; this.commit = blank(); this.control = blank(); this.trippedAt = null; this.trippedReason = null; this.#save(); }

  /**
   * Record the node's answer to a real Quai submit.
   * @param {{commit:boolean, accepted:boolean, error?:string}} r
   * @returns {{class:string|null, tripped:boolean, state:string, changed:boolean}}
   */
  record({ commit, accepted, error = '' }) {
    const arm = commit ? this.commit : this.control; const before = this.state;
    let cls = null, tripped = false;
    if (accepted) {
      arm.accepted++;
      if (!commit && this.state === 'suspect') this.state = 'trial';
      if (commit && this.state === 'trial' && this.commit.accepted >= this.proveAfter && this.commit.structure === 0) this.state = 'proven';
    } else {
      cls = classifyReject(error); arm[cls === 'transport' ? 'other' : cls]++;
      if (commit && cls === 'structure' && this.state !== 'disabled') {
        if (this.control.accepted > 0 || this.commit.structure >= this.tripAfter) {
          this.state = 'disabled'; tripped = true; this.trippedAt = new Date().toISOString();
          this.trippedReason = `commitment submit refused (${String(error).slice(0, 160)}) while ${this.control.accepted} control submit(s) were accepted and ${this.commit.structure} commitment submit(s) were refused for structure reasons`;
        } else this.state = 'suspect';
      }
    }
    const changed = before !== this.state;
    this.#save();
    if (changed || tripped) this.onEvent({ type: tripped ? 'tripped' : 'state', from: before, to: this.state, reason: this.trippedReason, commit: this.commit, control: this.control });
    return { class: cls, tripped, state: this.state, changed };
  }
}
