/**
 * death-probe.mjs
 *
 * Investigacao do bug de morte: provoca colisao REAL (cabeca contra corpo de
 * bot e contra corpo remoto, nao kill() direto) e mede:
 *   - excecoes JS (Runtime.exceptionThrown)
 *   - estado da tela (screen), overlay #gameover, HUD
 *   - se o canvas ficou vazio (amostragem de pixels)
 *   - quadros por segundo depois da morte (deteccao de travamento)
 *   - se os botoes existem e sao clicaveis
 *
 * Uso: node scripts/death-probe.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8121;
const DBG = 9361;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.apk': 'application/vnd.android.package-archive',
};

const site = createServer(async (req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u.endsWith('/')) u += 'index.html';
  const f = path.join(DIR, u);
  if (!f.startsWith(DIR)) return void res.writeHead(403).end();
  try {
    const buf = await readFile(f);
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => site.listen(PORT_SITE, HOST, r));

const proc = spawn(
  CHROME,
  [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/death-probe-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, label) {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + label);
    await sleep(80);
  }
}

const target = await until(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/list`);
  return (await r.json()).find((t) => t.type === 'page');
}, 20000, 'devtools');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let seq = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    errors.push((d.exception?.description || d.text || '').split('\n').slice(0, 3).join(' | '));
  }
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
  }
});
const cmd = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

const ev = async (expression) => {
  const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('JS: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
};

await cmd('Page.enable');
await cmd('Runtime.enable');
await cmd('Emulation.setDeviceMetricsOverride', {
  width: 678, height: 305, deviceScaleFactor: 4, mobile: true, screenWidth: 678, screenHeight: 305,
});
await cmd('Page.navigate', { url: `http://${HOST}:${PORT_SITE}/` });
await until(async () => (await ev('document.readyState')) === 'complete', 25000, 'load');
await until(async () => await ev('Boolean(globalThis.VERMES_BRIDGE)'), 20000, 'ponte');

await ev(`(function(){
  localStorage.setItem('va.nickname','Teste');
  localStorage.setItem('va.signed','1');
  return true;
})()`);
await cmd('Page.reload');
await until(async () => (await ev('document.readyState')) === 'complete', 25000, 'reload');
await until(async () => await ev('Boolean(globalThis.VERMES_BRIDGE)'), 20000, 'ponte2');

const sample = `(function(){
  var c = document.getElementById('game');
  if (!c) return { noCanvas: true };
  var ctx = c.getContext('2d');
  var w = c.width, h = c.height;
  if (!w || !h) return { empty: true, w: w, h: h };
  var set = {};
  var n = 0;
  for (var i = 1; i <= 14; i++) {
    for (var j = 1; j <= 10; j++) {
      var x = Math.round((w - 1) * i / 15);
      var y = Math.round((h - 1) * j / 11);
      var p = ctx.getImageData(x, y, 1, 1).data;
      set[p[0] + ',' + p[1] + ',' + p[2]] = 1;
      n += 1;
    }
  }
  return { w: w, h: h, samples: n, cores: Object.keys(set).length };
})()`;

const fps = `(async function(){
  var n = 0, t0 = performance.now();
  await new Promise(function (r) {
    function f() { n += 1; if (performance.now() - t0 > 1000) r(); else requestAnimationFrame(f); }
    requestAnimationFrame(f);
  });
  return n;
})()`;

const ui = `(function(){
  var g = document.getElementById('gameover');
  var hud = document.getElementById('hud');
  var again = document.getElementById('again-btn');
  var home = document.getElementById('home-btn');
  function vis(el) {
    if (!el) return null;
    var b = el.getBoundingClientRect();
    return { w: Math.round(b.width), h: Math.round(b.height), hiddenAnc: !!el.closest('[hidden]'),
             display: getComputedStyle(el).display };
  }
  return {
    screen: globalThis.VERMES_BRIDGE.screen(),
    goHidden: g ? g.hidden : null,
    hudHidden: hud ? hud.hidden : null,
    again: vis(again), home: vis(home),
    bodyChildren: document.body.children.length,
    appHidden: (document.getElementById('app') || {}).hidden,
  };
})()`;

async function runCase(label, killExpr) {
  console.log('\n===== ' + label + ' =====');
  await ev(`(function(){ var b = document.getElementById('play-btn'); if (b) b.click(); return true; })()`);
  await until(async () => (await ev('globalThis.VERMES_BRIDGE.screen()')) === 'playing', 8000, 'playing');
  await sleep(500);

  const before = await ev(sample);
  const r = await ev(killExpr);
  console.log('gatilho:', JSON.stringify(r));

  await sleep(300);
  const at300 = await ev(ui);
  console.log('t+300ms:', JSON.stringify(at300));

  await sleep(1100);
  const at1400 = await ev(ui);
  console.log('t+1400ms:', JSON.stringify(at1400));

  const canvasAfter = await ev(sample);
  const frames = await ev(fps);
  console.log('canvas antes:', JSON.stringify(before));
  console.log('canvas depois:', JSON.stringify(canvasAfter));
  console.log('fps apos morte:', frames);
  console.log('erros acumulados:', errors.length ? errors.slice(0, 5) : '(nenhum)');
}

/* CASO 1: colisao real com o corpo de um bot */
await runCase('SOLO: cabeca contra corpo de bot', `(function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var bots = a.snakes.filter(function(s){ return s.alive && !s.isPlayer && !s.remote && s.lengthPx > 200; });
  if (!bots.length) return { erro: 'sem bot' };
  var b = bots[0];
  var n = b.buildBody(3);
  var p = b.bodyPoints[Math.min(8, n - 1)];
  a.player.x = p.x;
  a.player.y = p.y;
  a.player.wantAngle = a.player.angle;
  return { bot: b.name, n: n, px: Math.round(p.x), py: Math.round(p.y), god: !!a.cheats.godMode };
})()`);

/* CASO 2: colisao com remoto (online) */
await runCase('ONLINE: cabeca contra corpo remoto', `(function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var cli = globalThis.VermesOnline && globalThis.VermesOnline.client;
  if (!cli) return { erro: 'sem cliente online' };
  var id = 'probe-remote';
  cli.onPeer({ id: id, name: 'Amigo', skin: 3, effect: '', face: 'classico',
    x: a.player.x + 400, y: a.player.y, angle: 0, lengthPx: 900, score: 0, boosting: false });
  return { criado: a.hasRemote(id) };
})()`);

console.log('\nTotal de excecoes:', errors.length);
if (errors.length) {
  console.log(errors.slice(0, 10).join('\n'));
}

proc.kill('SIGKILL');
site.close();
process.exit(0);
