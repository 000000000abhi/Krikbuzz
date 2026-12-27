// Fan-out load test: N WebSocket clients on one match, measure delivery of every ball.
//   node scripts/load-test.js [baseUrl] [clients] [balls]
//   node scripts/load-test.js https://your-app.example 500 10
// Reports how many clients got every ball, and the spread between the first and last client
// receiving each ball (clock-independent), plus server-ts latency when run on the same host.
import WebSocket from 'ws';

const base = (process.argv[2] || 'http://localhost:8080').replace(/\/$/, '');
const N = Number(process.argv[3] || 50);
const BALLS = Number(process.argv[4] || 5);
const wsUrl = `${base.replace(/^http/, 'ws')}/ws?matchId=demo`;
const local = /localhost|127\.0\.0\.1/.test(base);

const recv = new Map(); // seq -> [{client, at, ts}]
let start = 0;
const clients = [];
let opened = 0;

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

let failed = 0;
await new Promise((resolve) => {
  const settle = () => { if (opened + failed === N) resolve(); };
  setTimeout(resolve, 30_000).unref();
  for (let i = 0; i < N; i += 1) {
    const ws = new WebSocket(wsUrl);
    clients.push(ws);
    ws.on('open', () => { opened += 1; settle(); });
    ws.on('error', (e) => { failed += 1; if (failed <= 3) console.error('client error', e.message); settle(); });
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'hello') start = Math.max(start, m.latestSeq);
      if (m.type !== 'ball') return;
      if (!recv.has(m.seq)) recv.set(m.seq, []);
      recv.get(m.seq).push({ client: i, at: Date.now(), ts: m.ts });
    });
  }
});
console.log(`${opened}/${N} clients connected to ${wsUrl} (${failed} failed); waiting for ${BALLS} balls…`);

await new Promise((resolve) => {
  setTimeout(resolve, BALLS * 3000 + 15_000).unref();
  const t = setInterval(() => {
    const done = [...recv.keys()].filter((s) => s > start).length;
    if (done >= BALLS + 1) { clearInterval(t); resolve(); }
  }, 200);
});
await new Promise((r) => setTimeout(r, 1500));

const seqs = [...recv.keys()].filter((s) => s > start).sort((a, b) => a - b).slice(0, BALLS);
// Fail unless every client connected, every expected ball arrived, and nothing took over 1 s.
let allOk = opened === N && failed === 0 && seqs.length === BALLS;
if (seqs.length < BALLS) console.log(`only ${seqs.length}/${BALLS} balls observed`);
const spreads = [];
const latencies = [];
for (const seq of seqs) {
  const got = recv.get(seq);
  const firstAt = Math.min(...got.map((g) => g.at));
  const lastAt = Math.max(...got.map((g) => g.at));
  spreads.push(lastAt - firstAt);
  if (local) got.forEach((g) => latencies.push(g.at - g.ts));
  const ok = got.length === N && failed === 0 && lastAt - firstAt <= 1000 && (!local || got.every((g) => g.at - g.ts <= 1000));
  allOk &&= ok;
  console.log(`seq ${seq}: ${got.length}/${N} clients, first→last spread ${lastAt - firstAt}ms${local ? `, max latency ${Math.max(...got.map((g) => g.at - g.ts))}ms` : ''}`);
}
console.log(`\nspread p50 ${pct(spreads, 50)}ms p95 ${pct(spreads, 95)}ms max ${spreads.length ? Math.max(...spreads) : '-'}ms`);
if (local) console.log(`latency p50 ${pct(latencies, 50)}ms p95 ${pct(latencies, 95)}ms max ${latencies.length ? Math.max(...latencies) : "-"}ms`);
console.log(allOk ? 'PASS: every client received every ball within 1 s' : 'FAIL: missing clients, missing balls, or a delivery over 1 s');
if (process.env.GITHUB_ACTIONS) {
  console.log(`::notice title=load ${allOk ? 'PASS' : 'FAIL'}::${opened}/${N} connected (${failed} failed), ${seqs.length}/${BALLS} balls, spread p50 ${pct(spreads, 50)} ms p95 ${pct(spreads, 95)} ms max ${spreads.length ? Math.max(...spreads) : '-'} ms`);
}
clients.forEach((c) => c.terminate());
process.exit(allOk ? 0 : 1);
