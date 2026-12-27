import WebSocket from 'ws';
const start = Date.now();
await new Promise((resolve) => {
  const ws = new WebSocket('wss://krikbuzz-6bg6.onrender.com/ws?matchId=demo');
  ws.on('close', (code) => { console.log(`socket closed (code ${code}) after ${Math.round((Date.now() - start) / 1000)} s: new deploy is taking over`); resolve(); });
  ws.on('error', () => {});
  setTimeout(() => { console.log('no restart seen within 15 min'); ws.terminate(); resolve(); }, 15 * 60_000);
});
for (let i = 0; i < 30; i += 1) {
  try { const r = await fetch('https://krikbuzz-6bg6.onrender.com/api/health'); if (r.ok) { console.log(`health OK again after ${Math.round((Date.now() - start) / 1000)} s`); break; } } catch {}
  await new Promise((r) => setTimeout(r, 5000));
}
