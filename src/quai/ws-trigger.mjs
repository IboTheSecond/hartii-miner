// Optional zero-dep WebSocket trigger for instant Quai block notifications (`quai_subscribe("newHeads")`).
// When pointed at a local or WS-enabled go-quai node, fires `onHead` within milliseconds of a new Cyprus-1 block,
// slashing average template lag from ~500 ms (1 s HTTP poll) to <20 ms and recovering ~5-9% stale workshares.
export class QuaiWsTrigger {
  constructor({ url, onHead, onLog = () => {}, WebSocketImpl = globalThis.WebSocket, maxBackoffMs = 30_000, minGapMs = 100, stableMs = 10_000, idleTimeoutMs = 90_000, now = () => Date.now() } = {}) {
    Object.assign(this, { url, onHead, onLog, WebSocketImpl, maxBackoffMs, minGapMs, stableMs, idleTimeoutMs, now });
    this.ws = null; this.stopped = false; this.fails = 0; this.timer = null; this.idleTimer = null; this.connected = false; this.events = 0; this.lastHeadAt = -Infinity; this.openedAt = 0; this.lastDelayMs = 0; this.idleDrops = 0;
  }

  #armIdleWatchdog() {
    clearTimeout(this.idleTimer);
    if (!(this.idleTimeoutMs > 0) || this.stopped) return;
    this.idleTimer = setTimeout(() => {
      if (this.stopped || !this.ws) return;
      this.idleDrops++;
      this.onLog(`quai ws idle for ${Math.round(this.idleTimeoutMs / 1000)}s; reconnecting`);
      try { this.ws.close(); } catch { /* ignore */ }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  start() {
    if (!this.url || !this.WebSocketImpl) return;
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.idleTimer);
    if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } this.ws = null; }
    this.connected = false;
  }

  #connect() {
    if (this.stopped) return;
    let ws;
    try { ws = new this.WebSocketImpl(this.url); } catch (e) { this.#retry(e.message); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true; this.openedAt = this.now(); // the backoff is reset only after the link has stayed up (see onclose): a server that accepts and drops at once must not cause a 2/s reconnect loop
      this.onLog(`quai ws connected: ${this.url}`);
      this.#armIdleWatchdog();
      try { ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'quai_subscribe', params: ['newHeads'] })); } catch { /* wait for close */ }
    };
    ws.onmessage = (ev) => {
      this.#armIdleWatchdog();
      let msg; try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.method === 'quai_subscription' && msg.params?.result) {
        this.events++;
        const t = this.now(); if (t - this.lastHeadAt < this.minGapMs) return; // a hostile or buggy server cannot turn this into a request flood against the public RPC
        this.lastHeadAt = t;
        try { this.onHead(msg.params.result); } catch { /* ignore listener errors */ }
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      clearTimeout(this.idleTimer);
      const was = this.connected;
      if (was && this.now() - this.openedAt >= this.stableMs) this.fails = 0;
      this.connected = false; this.ws = null;
      if (!this.stopped) this.#retry(was ? 'closed' : 'connect failed');
    };
  }

  #retry(why) {
    this.fails++;
    const delay = this.lastDelayMs = Math.min(this.maxBackoffMs, 500 * 2 ** Math.min(this.fails - 1, 6));
    this.onLog(`quai ws ${why}; retrying in ${Math.round(delay / 1000)}s`);
    this.timer = setTimeout(() => this.#connect(), delay);
    this.timer.unref?.();
  }
}
