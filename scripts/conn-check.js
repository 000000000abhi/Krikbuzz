// Opens N WebSockets at once (several rounds) and reports handshake failures and timings.
//   node scripts/conn-check.js https://your-app.example [clients] [rounds]
import WebSocket from 'ws';

const base = (process.argv[2] || 'http://localhost:8080').replace(/\/$/, '');
const N = Number(process.argv[3] || 50);
const ROUNDS = Number(process.argv[4] || 3);
const url = `${base.replace(/^http/, 'ws')}/ws?matchId=demo`;
let totalFail = 0;
for (let k = 1; k <= ROUNDS; k += 1) {
  const res = await Promise.all(Array.from({ length: N }, () => new Promise((resolve) => {
    const t0 = Date.now();
    const ws = new WebSocket(url, { handshakeTimeout: 15000 });
    let done = false;
    const fin = (r) => { if (!done) { done = true; resolve({ ...r, ms: Date.now() - t0 }); ws.terminate(); } };
    ws.on('open', () => fin({ ok: true }));
    ws.on('unexpected-response', (_q, r) => fin({ ok: false, why: `HTTP ${r.statusCode}` }));
    ws.on('error', (e) => fin({ ok: false, why: e.message }));
  })));
  const ok = res.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b);
  const fails = res.filter((r) => !r.ok);
  totalFail += fails.length;
  const line = `round ${k}: ${ok.length}/${N} connected, handshake p50 ${ok[Math.floor(ok.length / 2)]} ms, max ${ok.at(-1)} ms${fails.length ? `, failures: ${JSON.stringify(fails.map((f) => f.why))}` : ''}`;
  console.log(line);
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=conn round ${k}::${line}`);
}
process.exit(totalFail ? 1 : 0);
