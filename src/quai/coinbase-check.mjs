// Offline mirror of go-quai's coinbase parsing (core/types/auxpow_coinbase_utils.go: ExtractScriptSigFromCoinbaseTx,
// ExtractHeightFromCoinbase, ExtractSealHashFromCoinbase, ExtractSignatureTimeFromCoinbase, ValidatePrevOutPointIndexAndSequenceOfCoinbase).
// Used as a static gate: a job that carries the Hathor commitment must parse to the SAME values as the node's own coinbase,
// and every byte outside the free 42-byte push must be identical. This proves the layout; it does not prove the node accepts it.
const readVar = (b, o) => { const f = b[o]; if (f < 0xfd) return [f, 1]; if (f === 0xfd) return [b.readUInt16LE(o + 1), 3]; if (f === 0xfe) return [b.readUInt32LE(o + 1), 5]; return [Number(b.readBigUInt64LE(o + 1)), 9]; };
const push = (s, o) => { if (o >= s.length) throw new Error('script ends'); const n = s[o]; if (n > 75) throw new Error(`unsupported opcode 0x${n.toString(16)}`); if (o + 1 + n > s.length) throw new Error('push exceeds script'); return [s.subarray(o + 1, o + 1 + n), o + 1 + n]; };

/** @returns {{height:number, sealHash:string, merkleSize:number, signatureTime:number, extraOffset:number, extraLen:number, scriptStart:number, scriptSigLen:number}} */
export function parseCoinbase(tx) {
  let o = 4; const [nin, a] = readVar(tx, o); o += a;
  if (nin !== 1) throw new Error('coinbase must have exactly one input');
  if (tx.subarray(o, o + 32).some((x) => x !== 0)) throw new Error('prev_txid must be zero');
  if (tx.readUInt32LE(o + 32) !== 0xffffffff) throw new Error('prev_vout must be 0xffffffff');
  o += 36; const [len, b] = readVar(tx, o); o += b;
  if (len > tx.length - o) throw new Error('scriptSig length exceeds tx');
  const scriptStart = o, s = tx.subarray(o, o + len);
  if (tx.readUInt32LE(o + len) !== 0xffffffff) throw new Error('sequence must be 0xffffffff');
  let [h, c] = push(s, 0); if (h.length > 5) throw new Error('height push too long');
  let height = 0; for (let i = h.length - 1; i >= 0; i--) height = height * 256 + h[i];
  let p44; [p44, c] = push(s, c);
  if (p44.length !== 44 || !p44.subarray(0, 4).equals(Buffer.from('fabe6d6d', 'hex'))) throw new Error('bad aux commitment push');
  const extraOffset = scriptStart + c + 1; let ex; [ex, c] = push(s, c);
  let st; [st, c] = push(s, c); if (st.length !== 4) throw new Error('bad signature time push');
  return { height, sealHash: p44.subarray(4, 36).toString('hex'), merkleSize: p44.readUInt32LE(36), signatureTime: st.readUInt32LE(0), extraOffset, extraLen: ex.length, scriptStart, scriptSigLen: len };
}

/** Compare a committed coinbase against the node's original. Returns { ok, problems[] }. */
export function compareCoinbases(original, committed) {
  const problems = [];
  let a, b;
  try { a = parseCoinbase(original); } catch (e) { return { ok: false, problems: [`original coinbase does not parse: ${e.message}`] }; }
  try { b = parseCoinbase(committed); } catch (e) { return { ok: false, problems: [`committed coinbase does not parse: ${e.message}`] }; }
  if (original.length !== committed.length) problems.push(`length ${committed.length} != ${original.length}`);
  for (const k of ['height', 'sealHash', 'merkleSize', 'signatureTime', 'extraOffset', 'extraLen', 'scriptSigLen']) if (a[k] !== b[k]) problems.push(`${k} differs`);
  if (a.extraLen !== 42) problems.push(`free push is ${a.extraLen} bytes, expected 42`);
  if (!problems.length) {
    const lo = a.extraOffset, hi = lo + a.extraLen;
    if (!original.subarray(0, lo).equals(committed.subarray(0, lo)) || !original.subarray(hi).equals(committed.subarray(hi))) problems.push('bytes outside the free 42-byte push differ');
  }
  return { ok: problems.length === 0, problems };
}
