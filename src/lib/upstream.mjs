// A list of equivalent endpoints with health tracking: ordered by preference, a failing endpoint is skipped for an
// exponentially growing time (500 ms, 1 s, 2 s ... capped at 30 s, with jitter), and when every endpoint is down the least-recently-failed one is tried.
export class Upstream {
  constructor(urls, { now = () => Date.now(), maxBackoffMs = 30_000 } = {}) {
    this.list = [].concat(urls).map((u) => String(u).replace(/\/$/, '')).filter(Boolean);
    if (!this.list.length) throw new Error('no endpoint configured');
    this.now = now; this.maxBackoffMs = maxBackoffMs;
    this.state = new Map(this.list.map((u) => [u, { fails: 0, downUntil: 0, lastFail: 0, ok: 0 }]));
    this.preferred = this.list[0];
  }
  /** Endpoints to try, healthy first (preferred before others), then the ones in backoff, oldest failure first. */
  order() {
    const t = this.now(), up = [], down = [];
    for (const u of this.list) (this.state.get(u).downUntil <= t ? up : down).push(u);
    up.sort((a, b) => (a === this.preferred ? -1 : b === this.preferred ? 1 : 0));
    down.sort((a, b) => this.state.get(a).lastFail - this.state.get(b).lastFail);
    return [...up, ...down];
  }
  ok(u) { const s = this.state.get(u); if (!s) return; s.fails = 0; s.downUntil = 0; s.ok++; this.preferred = u; }
  fail(u) {
    const s = this.state.get(u); if (!s) return;
    s.fails++; s.lastFail = this.now();
    const base = Math.min(this.maxBackoffMs, 500 * 2 ** (s.fails - 1));
    s.downUntil = s.lastFail + base * (0.75 + Math.random() * 0.5);
  }
  /** Run fn(url) against endpoints in order until one succeeds; a thrown error with .fatal === true stops the walk (the node answered, it just said no). */
  async run(fn) {
    let last;
    for (const u of this.order()) {
      try { const r = await fn(u); this.ok(u); return r; }
      catch (e) { last = e; if (e.fatal) { this.ok(u); throw e; } this.fail(u); }
    }
    throw last;
  }
  health() { return this.list.map((u) => ({ url: u, ...this.state.get(u), preferred: u === this.preferred })); }
}
