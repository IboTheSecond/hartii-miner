// Read-only probe: does the public Quai RPC give SOAP block templates, and what do they look like?
const RPC = process.argv[2] || 'https://rpc.quai.network/cyprus1';
const call = async (method, params) => {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return r.json();
};
for (const powType of ['sha', 'scrypt', 'kawpow']) {
  const res = await call('quai_getBlockTemplate', [{ powType, coinbase: '0x00606Ee2fF3A26B20213906a41aa8CAfCB251237' }]);
  if (res.error) { console.log(powType, 'ERROR', JSON.stringify(res.error)); continue; }
  const t = res.result;
  const summary = {};
  for (const [k, v] of Object.entries(t)) summary[k] = typeof v === 'string' && v.length > 80 ? `${v.slice(0, 40)}...(${v.length})` : Array.isArray(v) ? `[${v.length} items]` : v;
  console.log(powType, JSON.stringify(summary, null, 1));
}
