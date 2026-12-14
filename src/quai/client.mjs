// Quai public RPC: template reads and block submission. SOAP doc: go-quai doc/soap.md.
// The algorithm goes inside `rules` (a top-level powType is ignored by the node and returns a KawPoW template).
import { DEFAULTS } from '../constants.mjs';
import { varint } from '../lib/btc.mjs';

export const SUBMIT_METHOD = { sha: 'quai_submitShaBlock', scrypt: 'quai_submitScryptBlock' };

export class QuaiClient {
  constructor({ rpc = DEFAULTS.quaiRpc, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) { Object.assign(this, { rpc, fetchImpl, timeoutMs }); this.id = 1; }

  async call(method, params) {
    const r = await this.fetchImpl(this.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({ jsonrpc: '2.0', id: this.id++, method, params }) });
    if (!r.ok) throw new Error(`Quai RPC HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`Quai RPC ${method}: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }

  /** @param {'sha'|'scrypt'} powType */
  async getTemplate(powType, coinbase) {
    const t = await this.call('quai_getBlockTemplate', [{ rules: [powType], coinbase }]);
    for (const k of ['coinb1', 'coinb2', 'merklebranch', 'previousblockhash', 'bits', 'target', 'version', 'curtime', 'height']) if (t?.[k] == null) throw new Error(`Quai template missing ${k}`);
    return t;
  }

  /** Serialized block as the node expects it: 80-byte header, tx count, coinbase transaction (core.go SubmitBlock). */
  static blockHex(header, coinbase) { return '0x' + Buffer.concat([header, varint(1), coinbase]).toString('hex'); }

  submit(powType, blockHex) { return this.call(SUBMIT_METHOD[powType], [blockHex]); }
}
