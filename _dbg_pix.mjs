/* debug temporario: onde a cobra esta no canvas? */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8121;
const DBG = 9355;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer(async (req, res) => {
  let uri = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (uri.endsWith('/')) uri += 'index.html';
  const file = path.join(ROOT, uri);
  try {
    const buf = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  } catch (e) { res.writeHead(404).end('no'); }
});
await new Promise((r) => server.listen(PORT, HOST, r));

const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', `--remote-debugging-port=${DBG}`, `--user-data-dir=/tmp/dbg-${process.pid}`, 'about:blank'], { stdio: 'ignore' });

async function waitFor(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) {}
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(60);
  }
}
const version = await waitFor(async () => { const r = await fetch(`http://${HOST}:${DBG}/json/version`); return r.ok ? r.json() : null; });
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
let seq = 0; const pending = new Map();
const excs = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return; }
  if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; excs.push((d.exception && d.exception.description ? d.exception.description : d.text) || ''); }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') excs.push('console: ' + m.params.args.map((a) => a.value || a.description || '').join(' '));
});
function send(method, params = {}, sessionId) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Runtime.enable', {}, sessionId);
await send('Page.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: 678, height: 305, deviceScaleFactor: 2, mobile: true }, sessionId);
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  globalThis.__fakeOnline = { client: { joined:false, isHost:false, code:'', uid:'u', hostUid:'', onPeer:null, onLeave:null, onPresence:null, onStatus:null, onEvent:null,
    async createRoom(){this.code='ABC123';this.isHost=true;this.joined=true;return 'ABC123';}, async joinRoom(c){this.code=c;this.joined=true;return c;}, track(){}, close(){}, async leave(){}, sendState(){}, onPeerState(){} } };
  Object.defineProperty(globalThis, 'VermesOnline', { configurable:true, get(){return globalThis.__fakeOnline;}, set(){} });
` }, sessionId);
await send('Page.navigate', { url: `http://${HOST}:${PORT}/v2/index.html` }, sessionId);
async function ev(body) {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error('EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
}
await waitFor(() => ev('return globalThis.__v2Ready === true'), 15000);
await ev('document.getElementById("v2-solo").click(); return true;');
await sleep(400);
const out = await ev(`
  const p = __v2.player, v = __v2.view, st = __v2.rstate, sk = globalThis.__v2Skins[p.skin];
  const c = document.getElementById('v2-game');
  const ctx = c.getContext('2d');
  const img = ctx.getImageData(0, 0, c.width, c.height).data;
  const hex = (h) => [parseInt(h.slice(1,3),16), parseInt(h.slice(3,5),16), parseInt(h.slice(5,7),16)];
  const sc = hex(sk.body);
  let cnt = 0, sx = 0, sy = 0;
  for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
    const i = (y * c.width + x) * 4;
    if (Math.abs(img[i]-sc[0])<20 && Math.abs(img[i+1]-sc[1])<20 && Math.abs(img[i+2]-sc[2])<20) { cnt++; sx += x; sy += y; }
  }
  const at = (x, y) => { const k = (y * c.width + x) * 4; return [img[k], img[k+1], img[k+2]]; };
  const rowC = [];
  for (let x = 0; x < c.width; x += 12) rowC.push(at(x, Math.round(c.height / 2)).join('.'));
  const colC = [];
  for (let y = 0; y < c.height; y += 8) colC.push(at(Math.round(c.width / 2), y).join('.'));
  const near = [];
  for (let y = c.height / 2 - 60; y < c.height / 2 + 60; y += 6) {
    for (let x = c.width / 2 - 60; x < c.width / 2 + 60; x += 6) {
      const pxy = at(Math.round(x), Math.round(y));
      if (!(Math.abs(pxy[0]-18)<14 && Math.abs(pxy[1]-48)<14 && Math.abs(pxy[2]-94)<14)) near.push([Math.round(x), Math.round(y), pxy.join('.')]);
    }
  }
  const snakesInfo = __v2.arena.snakes.slice(0, 4).map((s2) => [s2.name, Math.round(s2.x), Math.round(s2.y), s2.alive, s2.skin, s2.buildBody(9).length]);
  return {
    rowC: rowC,
    colC: colC,
    near: near.slice(0, 20),
    snakesInfo: snakesInfo,
    map: '',
    snakes: __v2.arena.snakes.length,
    alive: __v2.arena.snakes.filter((x) => x.alive).length,
    state: __v2.state, skin: p.skin, skinHex: sk.body, px: Math.round(p.x), py: Math.round(p.y),
    view: { cx: Math.round(v.cx), cy: Math.round(v.cy), zoom: Number(v.zoom.toFixed(3)) },
    rstate: { w: st.w, h: st.h, dpr: st.dpr }, canvas: [c.width, c.height],
    skinCount: cnt, skinCentroid: cnt ? [Math.round(sx/cnt), Math.round(sy/cnt)] : null,
    canvasRect: (() => { const r = c.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })(),
    lowFx: __v2.lowFx, fps: Math.round(__v2.fps),
  };
`);
console.log('ROW', JSON.stringify(out.rowC)); console.log('COL', JSON.stringify(out.colC)); console.log('NEAR', JSON.stringify(out.near)); console.log('SNAKES', JSON.stringify(out.snakesInfo)); console.log('EXCECOES:', excs.length, excs.slice(0, 3)); console.log(JSON.stringify(out, null, 2));
try { ws.close(); } catch (e) {}
chrome.kill('SIGKILL');
server.close();
process.exit(0);
