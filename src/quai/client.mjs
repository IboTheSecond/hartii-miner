// Quai public RPC: template reads and block submission. SOAP doc: go-quai doc/soap.md.
// The algorithm goes inside `rules` (a top-level powType is ignored by the node and returns a KawPoW template).
import { DEFAULTS } from '../constants.mjs';
import { varint } from '../lib/btc.mjs';
import { Upstream } from '../lib/upstream.mjs';

const ALREADY_KNOWN = /already (known|exists)|known block|ErrKnown|duplicate/i;
export const SUBMIT_METHOD = { sha: 'quai_submitShaBlock', scrypt: 'quai_submitScryptBlock', kawpow: 'quai_submitKawpowBlock' };

export class QuaiClient {
  /** rpc: one URL or a list. Templates may come from any healthy endpoint; a submit goes back to the endpoint that issued the template (its pending block body lives there). */
  constructor({ rpc = DEFAULTS.quaiRpc, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) { Object.assign(this, { fetchImpl, timeoutMs }); this.up = new Upstream(rpc); this.rpc = this.up.list[0]; this.id = 1; }

  async #post(url, method, params, { fatalRpcError = false } = {}) {
    let r;
    try { r = await this.fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs), body: JSON.stringify({ jsonrpc: '2.0', id: this.id++, method, params }) }); }
    catch (e) { throw new Error(`Quai RPC ${method}: ${e.message}`); }
    if (!r.ok) throw new Error(`Quai RPC HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) { const e = new Error(`Quai RPC ${method}: ${j.error.message || JSON.stringify(j.error)}`); if (fatalRpcError) e.fatal = true; throw e; }
    return j.result;
  }
  /** Call with fallback over the endpoint list (reads fail over on JSON-RPC errors too). */
  call(method, params) { return this.up.run((u) => this.#post(u, method, params, { fatalRpcError: false })); }

  /** @param {'sha'|'scrypt'|'kawpow'} powType */
  async getTemplate(powType, coinbase) {
    return this.up.run(async (u) => {
      const t = await this.#post(u, 'quai_getBlockTemplate', [{ rules: [powType], coinbase }], { fatalRpcError: false });
      for (const k of ['coinb1', 'coinb2', 'merklebranch', 'previousblockhash', 'bits', 'target', 'version', 'curtime', 'height']) if (t?.[k] == null) { const e = new Error(`Quai template missing ${k}`); throw e; }
      return Object.defineProperty(t, 'endpoint', { value: u, enumerable: false });
    });
  }

  /** Serialized block as the node expects it: 80-byte header, tx count, coinbase transaction (core.go SubmitBlock). */
  static blockHex(header, coinbase) { return '0x' + Buffer.concat([header, varint(1), coinbase]).toString('hex'); }

  /** Submit to the endpoint that issued the template. One immediate retry on a transport error only (a node answer, even a refusal, is final). */
  async submit(powType, blockHex, endpoint = null) {
    const url = endpoint || this.up.preferred, method = SUBMIT_METHOD[powType];
    try { return await this.#post(url, method, [blockHex], { fatalRpcError: true }); }
    catch (e) {
      if (e.fatal) throw e;
      this.up.fail(url); await new Promise((r) => setTimeout(r, 100));
      // The first request may have reached the node and only its answer was lost. The node then says "already known": that is the first attempt's success, not a rejection.
      try { return await this.#post(url, method, [blockHex], { fatalRpcError: true }); } catch (e2) { if (e2.fatal && ALREADY_KNOWN.test(e2.message)) return { duplicate: true, hash: null, status: null }; throw e2; }
    }
  }
}
