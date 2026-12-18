// Read-only status page: GET / (static HTML), /app.js, /app.css, /api/status (JSON). Nothing here changes any state:
// no POST, no admin routes, no way to reach the ledgers or the stratum ports from it. Bound to 127.0.0.1 by default.
// When bound to loopback, requests whose Host header is not a loopback name are refused (DNS-rebinding guard).
import http from 'node:http';
import { isLoopback } from './security.mjs';

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hartii Miner status</title><link rel="stylesheet" href="/app.css"></head>
<body><h1>Hartii Miner <span id="ver"></span> <small id="mode"></small></h1><p id="meta"></p>
<h2>Lanes &amp; Health</h2><table id="lanes"><thead><tr><th>lane</th><th>template age</th><th>rpc errors</th></tr></thead><tbody></tbody></table>
<h2>HashGate Hardware Pass</h2><p id="hg">disabled</p>
<h2>Workers</h2><table id="workers"><thead><tr><th>worker</th><th>address</th><th>algo</th><th>1m</th><th>15m</th><th>diff</th><th>sh/min</th><th>age factor</th><th>ok</th><th>stale</th><th>bad</th><th>best</th><th>last</th></tr></thead><tbody></tbody></table>
<h2>Pool (PPLNS)</h2><p id="pool"></p><table id="window"><thead><tr><th>address in window</th><th>share</th></tr></thead><tbody></tbody></table>
<h2>Rounds (node-accepted workshares)</h2><table id="rounds"><thead><tr><th>time</th><th>lane</th><th>status</th><th>height</th><th>hash</th><th>window shares</th></tr></thead><tbody></tbody></table>
<h2>Last submissions to the node</h2><table id="subs"><thead><tr><th>time</th><th>kind</th><th>outcome</th><th>detail</th></tr></thead><tbody></tbody></table>
<h2>Quai RPC endpoints</h2><table id="rpc"><thead><tr><th>url</th><th>preferred</th><th>fails</th></tr></thead><tbody></tbody></table>
<p class="note">Read-only. A node-accepted submission is not a confirmed payment: rewards are locked on-chain for a fixed period (see README).</p><script src="/app.js"></script></body></html>`;

const CSS = `body{font:14px system-ui,sans-serif;margin:1.5rem;color:#111;background:#fafafa}h1{margin:0 0 .5rem}small{color:#666}table{border-collapse:collapse;margin:.3rem 0 1rem;min-width:30rem}th,td{border:1px solid #ccc;padding:.2rem .5rem;text-align:left;font-variant-numeric:tabular-nums}th{background:#eee}.note{color:#555}td.hash{font-family:monospace;font-size:12px}`;

const JS = `const $=(s)=>document.querySelector(s);
const fh=(h)=>{if(!h)return '0';const u=['H/s','kH/s','MH/s','GH/s','TH/s','PH/s'];let i=0;while(h>=1000&&i<u.length-1){h/=1000;i++}return h.toFixed(h<10?2:1)+' '+u[i]};
const ago=(t)=>t?Math.max(0,Math.round((Date.now()-t)/1000))+'s':'never';
function fill(sel,rows){const tb=$(sel+' tbody');tb.replaceChildren();for(const r of rows){const tr=document.createElement('tr');for(const c of r){const td=document.createElement('td');td.textContent=String(c);tr.appendChild(td)}tb.appendChild(tr)}}
async function tick(){try{const s=await (await fetch('/api/status',{cache:'no-store'})).json();
$('#ver').textContent=s.version;$('#mode').textContent=s.mode+' mode';
const totalSh=(s.shares.accepted||0)+(s.shares.rejected||0);const eff=totalSh>0?((s.shares.accepted/totalSh)*100).toFixed(1)+'%':'-';
$('#meta').textContent='uptime '+s.uptimeSec+'s, coinbase '+s.quaiAddress+', SHA '+fh(s.shaHashrate)+', Scrypt '+fh(s.scryptHashrate)+', KawPoW '+fh(s.kawpowHashrate)+', shares ok '+s.shares.accepted+' / rejected '+s.shares.rejected+' ('+eff+' eff)';
const laneRows=[];const ln=s.lanes||{};for(const [k,lb] of [['quai','SHA-256'],['quaiScrypt','Scrypt'],['quaiKawpow','KawPoW']]){if(ln[k]){const age=ln[k].lastTemplateAt?Math.max(0,Math.round(((s.at||Date.now())-ln[k].lastTemplateAt)/1000))+'s':'none';laneRows.push([lb,age,ln[k].errors||0]);}}fill('#lanes',laneRows);
const hg=s.hashgatePass;$('#hg').textContent=hg&&hg.enabled?('online at '+hg.url+' · solved '+hg.totalSolved+' · hashes '+hg.totalHashes+' · origins '+hg.pairedOriginsCount+(hg.activeSolves?' · active '+hg.activeSolves:'')):'disabled (start with --hashgate-pass)';
fill('#workers',s.workers.map(w=>[w.worker,w.address||'-',w.algo,fh(w.hashrate1m),fh(w.hashrate15m),+(+w.diff).toPrecision(4),w.sharesPerMin,w.avgTimeFactor??'-',w.accepted,w.stale,w.invalid,+(+w.bestDiff).toPrecision(3),ago(w.lastShare)]));
const p=s.pool;$('#pool').textContent=p?('fee '+p.feePercent+'%, window '+p.windowWorkshares+' workshares ('+p.windowShares+' shares in memory), rounds recorded '+p.rounds):'solo mode: no pool accounting';
fill('#window',(p?p.window:[]).map(x=>[x.address,x.pct+'%']));
fill('#rounds',(p?p.recentRounds:[]).slice().reverse().map(r=>[new Date(r.t).toISOString().slice(11,19),r.lane,r.status===2?'block':'workshare',r.height,r.hash,r.windowShares]));
fill('#subs',(s.submissions||[]).slice().reverse().map(e=>[String(e.at).slice(11,19),e.kind,e.outcome,e.hash||e.error||'']));
fill('#rpc',(s.rpc||[]).map(r=>[r.url,r.preferred?'yes':'',r.fails]));
}catch(e){$('#meta').textContent='status unavailable: '+e.message}}
tick();setInterval(tick,3000);`;

const hostName = (h) => String(h || '').replace(/^\[|\]$/g, '').replace(/:\d+$/, '').toLowerCase();
const isLoopbackHostHeader = (h) => { const n = hostName(h); return n === 'localhost' || n === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(n); };

export function formatPrometheus(s) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const sh = s?.shares || {};
  const now = Number(s?.at) || Date.now();
  const lines = [
    '# TYPE hartii_miner_uptime_seconds gauge',
    `hartii_miner_uptime_seconds ${num(s?.uptimeSec)}`,
    '# TYPE hartii_miner_hashrate_hs gauge',
    `hartii_miner_hashrate_hs{lane="sha256"} ${num(s?.shaHashrate)}`,
    `hartii_miner_hashrate_hs{lane="scrypt"} ${num(s?.scryptHashrate)}`,
    `hartii_miner_hashrate_hs{lane="kawpow"} ${num(s?.kawpowHashrate)}`,
    '# TYPE hartii_miner_shares_total counter',
    `hartii_miner_shares_total{result="accepted"} ${num(sh.accepted)}`,
    `hartii_miner_shares_total{result="rejected"} ${num(sh.rejected)}`,
    `hartii_miner_shares_total{result="stale_accepted"} ${num(sh.staleAccepted)}`,
    '# TYPE hartii_miner_shares_efficiency_ratio gauge',
    `hartii_miner_shares_efficiency_ratio ${((num(sh.accepted) + num(sh.rejected)) > 0 ? num(sh.accepted) / (num(sh.accepted) + num(sh.rejected)) : 1).toFixed(6)}`,
    '# TYPE hartii_miner_best_diff gauge',
    `hartii_miner_best_diff ${Math.max(0, ...(Array.isArray(s?.workers) ? s.workers.map((w) => num(w?.bestDiff)) : [0]))}`,
    '# TYPE hartii_miner_network_accepted_total counter',
    `hartii_miner_network_accepted_total ${num(s?.networkAccepted)}`,
    '# TYPE hartii_miner_workers_active gauge',
    `hartii_miner_workers_active ${Array.isArray(s?.workers) ? s.workers.length : 0}`,
    '# TYPE hartii_miner_lmt_locked_workers gauge',
    `hartii_miner_lmt_locked_workers ${num(s?.lmt?.activeLockedWorkers)}`,
  ];
  if (s?.lanes) {
    lines.push('# TYPE hartii_miner_template_age_seconds gauge');
    for (const [key, label] of [['quai', 'sha256'], ['quaiScrypt', 'scrypt'], ['quaiKawpow', 'kawpow']]) {
      const last = Number(s.lanes[key]?.lastTemplateAt) || 0;
      if (last > 0) lines.push(`hartii_miner_template_age_seconds{lane="${label}"} ${Math.max(0, Math.round((now - last) / 1000))}`);
    }
    lines.push('# TYPE hartii_miner_rpc_errors_total counter');
    for (const [key, label] of [['quai', 'sha256'], ['quaiScrypt', 'scrypt'], ['quaiKawpow', 'kawpow']]) {
      if (s.lanes[key]) lines.push(`hartii_miner_rpc_errors_total{lane="${label}"} ${num(s.lanes[key].errors)}`);
    }
  }
  if (s?.hashgatePass?.enabled) {
    lines.push('# TYPE hartii_miner_hashgate_solves_total counter');
    lines.push(`hartii_miner_hashgate_solves_total ${num(s.hashgatePass.totalSolved)}`);
    lines.push('# TYPE hartii_miner_hashgate_hashes_total counter');
    lines.push(`hartii_miner_hashgate_hashes_total ${num(s.hashgatePass.totalHashes)}`);
    lines.push('# TYPE hartii_miner_hashgate_paired_origins gauge');
    lines.push(`hartii_miner_hashgate_paired_origins ${num(s.hashgatePass.pairedOriginsCount)}`);
    lines.push('# TYPE hartii_miner_hashgate_active_solves gauge');
    lines.push(`hartii_miner_hashgate_active_solves ${num(s.hashgatePass.activeSolves)}`);
  }
  lines.push('');
  return lines.join('\n');
}

export class StatusServer {
  constructor({ host = '127.0.0.1', port = 3380, maxTemplateAgeMs = 30_000, getSnapshot, version = '' } = {}) {
    Object.assign(this, { host, port, maxTemplateAgeMs, getSnapshot, version });
    this.server = null;
  }

  #healthCheck() {
    let s = null;
    try { s = this.getSnapshot?.() ?? null; } catch { return { ok: false, body: 'snapshot failed\n' }; }
    const lanes = s?.lanes;
    if (!lanes) return { ok: true, body: 'ok\n' };
    const entries = [['quai', 'sha'], ['quaiScrypt', 'scrypt'], ['quaiKawpow', 'kawpow']].filter(([k]) => Boolean(lanes[k]));
    if (!entries.length) return { ok: true, body: 'ok\n' };
    const now = Number(s.at) || Date.now();
    const stale = [];
    for (const [key, label] of entries) {
      const q = lanes[key];
      const last = Number(q.lastTemplateAt) || 0;
      if (last > 0) {
        const ageMs = now - last;
        if (ageMs > this.maxTemplateAgeMs) {
          stale.push(`quai ${label} template is ${Math.round(ageMs / 1000)}s old (max ${Math.round(this.maxTemplateAgeMs / 1000)}s)`);
        }
      } else if ((Number(q.errors) || 0) > 0 || (Number(s.uptimeSec) || 0) * 1000 > this.maxTemplateAgeMs) {
        stale.push(`no quai ${label} template received (rpc errors: ${Number(q.errors) || 0})`);
      }
    }
    if (stale.length) return { ok: false, body: `stale: ${stale.join('; ')}\n` };
    return { ok: true, body: 'ok\n' };
  }

  #handle(req, res) {
    const headers = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
    const send = (code, type, body) => { res.writeHead(code, { ...headers, 'content-type': type }); res.end(req.method === 'HEAD' ? undefined : body); };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'read-only');
    if (isLoopback(this.host) && !isLoopbackHostHeader(req.headers.host)) return send(403, 'text/plain', 'forbidden host');
    const path = (req.url || '/').split('?')[0];
    if (path === '/') return send(200, 'text/html; charset=utf-8', HTML);
    if (path === '/app.js') return send(200, 'text/javascript; charset=utf-8', JS);
    if (path === '/app.css') return send(200, 'text/css; charset=utf-8', CSS);
    if (path === '/api/status') { try { return send(200, 'application/json', JSON.stringify(this.getSnapshot())); } catch (e) { return send(500, 'text/plain', 'snapshot failed'); } }
    if (path === '/metrics') { try { return send(200, 'text/plain; version=0.0.4; charset=utf-8', formatPrometheus(this.getSnapshot())); } catch (e) { return send(500, 'text/plain', 'metrics failed'); } }
    if (path === '/health/live') return send(200, 'text/plain; charset=utf-8', 'ok\n');
    if (path === '/health') {
      const h = this.#healthCheck();
      return send(h.ok ? 200 : 503, 'text/plain; charset=utf-8', h.body);
    }
    return send(404, 'text/plain', 'not found');
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.#handle(req, res));
      this.server.requestTimeout = 5000; this.server.headersTimeout = 5000; this.server.maxHeadersCount = 32; this.server.keepAliveTimeout = 2000;
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }
  close() { return new Promise((r) => { if (!this.server) return r(); this.server.closeAllConnections?.(); this.server.close(() => r()); }); }
}
