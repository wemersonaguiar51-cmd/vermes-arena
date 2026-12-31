/*
 * scripts/collision-live-test.mjs
 *
 * Validacao da colisao NO JOGO RODANDO (Chromium com UA de Android WebView,
 * viewport 678x305 que e o do aparelho do dono).
 *
 * 1. PARIDADE DESENHO x COLISAO
 *    - compara a meia-largura que o motor usa na grade (ponto.hw) com a que o
 *      renderizador desenha (renderer.bodyHalfWidth) para t = 0..1;
 *    - confirma que o ponto da CABECA entra na grade de colisao;
 *    - le o pixel do canvas na posicao projetada da cabeca (usando a MESMA
 *      camera do desenho) e confirma que ali esta a cor da skin; e que 8 px
 *      alem do raio da cabeca ja e fundo.
 * 2. GAME OVER depois de CADA tipo de colisao: corpo (meio), cauda, cabeca,
 *    encostao de leve (nao morre) seguido de contato real (morre) e turbo.
 * 3. Um unico overlay, botao clicavel, HUD fora de baixo, reinicio e menu.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8119;
const DBG = 9353;
const CHROME =
  process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer(async (req, res) => {
  let uri = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (uri.endsWith('/')) uri += 'index.html';
  const file = path.join(ROOT, uri);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const buf = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  } catch (e) {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(PORT, HOST, r));

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/coll-live-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitFor(fn, ms = 20000, label = 'condicao') {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {}
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + label);
    await sleep(60);
  }
}

const version = await waitFor(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/version`);
  return r.ok ? r.json() : null;
}, 20000, 'devtools');
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});

let seq = 0;
const pending = new Map();
const errors = [];

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
    return;
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    errors.push('EXC: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE: ' + m.params.args.map((a) => a.value || a.description || '').join(' '));
  }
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
await send('Emulation.setDeviceMetricsOverride',
  { width: 678, height: 305, deviceScaleFactor: 2, mobile: true }, sessionId);
await send('Emulation.setUserAgentOverride', {
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; 23117RA68G Build/APK3A.240905.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36',
  platform: 'Linux armv81',
}, sessionId);

/* cliente Supabase simulado: a pagina nao precisa de rede */
const FAKE = `
  globalThis.__fakeOnline = { client: {
    joined: false, isHost: false, code: '', uid: 'meu-uid', hostUid: '',
    onPeer: null, onLeave: null, onPresence: null, onStatus: null, onEvent: null,
    async createRoom() { this.code = 'ABC123'; this.isHost = true; this.joined = true; return 'ABC123'; },
    async joinRoom(c) { this.code = c; this.joined = true; return c; },
    track() {}, close() { this.joined = false; },
    async leave() { this.joined = false; },
    sendState() {},
    onPeerState() {},
  } };
  Object.defineProperty(globalThis, 'VermesOnline', {
    configurable: true, get() { return globalThis.__fakeOnline; }, set() {},
  });
`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE }, sessionId);
await send('Page.navigate', { url: `http://${HOST}:${PORT}/v2/index.html` }, sessionId);

async function ev(body) {
  const r = await send(
    'Runtime.evaluate',
    { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('EXC: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
  }
  return r.result.value;
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + name + (extra ? '  [' + extra + ']' : ''));
  } else {
    fail += 1;
    console.log('FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}

/* coloca a cabeca do jogador num ponto do corpo do bot e espera a morte */
const ARM = `
  window.__arm = async function (opts) {
    const a = __v2.arena;
    const p = __v2.player;
    const bot = a.snakes.find((s) => !s.isPlayer && s.alive && s !== p);
    const len = 420;
    bot.path = [];
    for (let d = 0; d <= len; d += 18) {
      bot.path.push({ x: bot.x - Math.cos(bot.angle) * d, y: bot.y - Math.sin(bot.angle) * d });
    }
    bot.lengthPx = len;
    bot._pushPath && bot._pushPath();
    const pts = bot.buildBody(18);
    let pt;
    if (opts.where === 'head') pt = pts[0];
    else if (opts.where === 'tail') pt = pts[pts.length - 1];
    else pt = pts[Math.floor(pts.length / 2)];
    const t = pt.t || 0;
    const hw = Math.max(1, bot.radius * (1 - 0.66 * t));
    const limit = p.radius * 0.82 + hw;
    const d = opts.mode === 'light' ? limit + 3 : limit - 2;
    p.x = pt.x;
    p.y = pt.y + d;
    p.angle = -Math.PI / 2;
    p.wantAngle = -Math.PI / 2;
    if (opts.boost) p.boosting = true;
    if (p._pushPath) p._pushPath();
    return { d: d, limit: limit, t: t };
  };

  window.__over = function () {
    const overs = [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden'));
    const over = overs[0] || null;
    const again = document.getElementById('v2-again-btn');
    const menu = document.getElementById('v2-menu-btn');
    const rect = again ? again.getBoundingClientRect() : null;
    const hit = rect ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) : null;
    return {
      state: __v2.state,
      running: __v2.arena.running,
      alive: __v2.player.alive,
      overlays: overs.length,
      title: (document.querySelector('.v2-card--over .v2-title') || {}).textContent || '',
      againOk: Boolean(rect && rect.width > 0 && rect.height > 0),
      hitAgain: Boolean(hit && (hit === again || again.contains(hit))),
      menuOk: Boolean(menu && menu.getBoundingClientRect().width > 0),
      hudHidden: document.querySelector('.v2-hud').classList.contains('v2-hidden'),
      deathCount: __v2.arena.deathCount || 0,
    };
  };
`;

try {
  await waitFor(() => ev('return globalThis.__v2Ready === true'), 15000, 'boot');
  await ev(ARM);

  const ua = await ev('return navigator.userAgent');
  check('UA de Android WebView', /Android/.test(ua) && /\bwv\b/.test(ua), String(ua).slice(0, 52));
  check('viewport 678x305 (aparelho do dono)', (await ev('return innerWidth + "x" + innerHeight')) === '678x305');

  /* ---------------- 1. paridade desenho x colisao ---------------- */
  const parity = await ev(`
    const core = await import('/src/engine/core.js');
    const ren = await import('/src/engine/renderer.js');
    const a = new core.Arena({ halfW: 1000, halfH: 700 });
    const bot = a.addSnake({ name: 'Teste', skin: 2, x: 0, y: 0, angle: 0, lengthPx: 900 });
    bot.path = [];
    for (let d = 0; d <= 900; d += 18) bot.path.push({ x: -d, y: 0 });
    bot.lengthPx = 900;
    a.buildGrids();
    // coleta os pontos da grade (inclusive os da cabeca)
    const pts = [];
    for (const bucket of a.bodyGrid.buckets.values()) for (const o of bucket) pts.push(o);
    let worst = 0;
    let worstT = 0;
    let headPt = null;
    for (const o of pts) {
      const hw = Math.max(1, o.owner.radius * (1 - 0.66 * (o.t || 0)));
      const e1 = Math.abs(o.hw - hw);
      const e2 = Math.abs(o.hw - ren.bodyHalfWidth(o.owner.radius, o.t || 0));
      if (Math.max(e1, e2) > worst) { worst = Math.max(e1, e2); worstT = o.t; }
      if (!headPt && o.head === true) headPt = o;
    }
    return {
      n: pts.length,
      worst: worst,
      worstT: worstT,
      headInGrid: Boolean(headPt),
      headT: headPt ? headPt.t : -1,
      samp: [0, 0.25, 0.5, 0.75, 1].map((t) => [t, ren.bodyHalfWidth(16, t)]),
    };
  `);
  check('grade usa a MESMA meia-largura do renderizador', parity.worst < 1e-6, 'erro max=' + parity.worst.toExponential(1));
  check('ponto da CABECA entra na grade de colisao', parity.headInGrid === true, 't=' + parity.headT);
  check('meia-largura afila da cabeca a cauda', parity.samp[0][1] > parity.samp[4][1], JSON.stringify(parity.samp.map((s) => s[1].toFixed(1))));

  /* ---------------- pixel: desenho na posicao do motor ---------------- */
  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(320);
  const pix = await ev(`
    const p = __v2.player;
    const v = __v2.view;
    const st = __v2.rstate;
    const sk = globalThis.__v2Skins[p.skin];
    const hex = (h) => [parseInt(h.slice(1,3),16), parseInt(h.slice(3,5),16), parseInt(h.slice(5,7),16)];
    const c = document.getElementById('v2-game');
    const ctx = c.getContext('2d');
    const sx = (st.w / 2 + (p.x - v.cx) * v.zoom) * st.dpr;
    const sy = (st.h / 2 + (p.y - v.cy) * v.zoom) * st.dpr;
    const at = (x, y) => { const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data; return [d[0], d[1], d[2]]; };
    const close = (a, b, tol) => Math.abs(a[0]-b[0])<=tol && Math.abs(a[1]-b[1])<=tol && Math.abs(a[2]-b[2])<=tol;
    const center = at(sx, sy);
    // 8 px (mundo) ALEM do raio da cabeca, perpendicular: tem de ser fundo
    const hr = p.radius * 1.08;
    const px = Math.cos(p.angle + Math.PI / 2) * (hr + 8);
    const py = Math.sin(p.angle + Math.PI / 2) * (hr + 8);
    const outside = at(sx + px * v.zoom * st.dpr, sy + py * v.zoom * st.dpr);
    // diagnostico: procura a cor da skin num raio de 80 px ao redor do centro
    const img = ctx.getImageData(Math.max(0, Math.round(sx) - 80), Math.max(0, Math.round(sy) - 80), 160, 160).data;
    let found = 0, bx = 0, by = 0;
    const sc = hex(sk.body), pc = hex(sk.pattern);
    for (let yy = 0; yy < 160; yy++) {
      for (let xx = 0; xx < 160; xx++) {
        const i = (yy * 160 + xx) * 4;
        const c = [img[i], img[i+1], img[i+2]];
        if (close(c, sc, 30) || close(c, pc, 30)) { found++; bx += xx - 80; by += yy - 80; }
      }
    }
    return {
      state: __v2.state, alive: __v2.player.alive, arenaRunning: __v2.arena.running, headXY: [Math.round(__v2.player.x), Math.round(__v2.player.y)], dbg: { found, dx: found ? Math.round(bx / found) : 0, dy: found ? Math.round(by / found) : 0, px: Math.round(p.x), py: Math.round(p.y), vx: Math.round(v.cx), vy: Math.round(v.cy), zoom: Number(v.zoom.toFixed(3)), w: st.w, h: st.h, dpr: st.dpr, angle: Number(p.angle.toFixed(2)), len: Math.round(p.lengthPx) },
      skin: sk.body, pat: sk.pattern,
      center, outside,
      hitCenter: close(center, hex(sk.body), 26) || close(center, hex(sk.pattern), 26),
      hitBg: close(outside, [18, 48, 94], 12),
      sx: sx, sy: sy, w: c.width, h: c.height,
    };
  `);
  check('cabeca desenhada exatamente na posicao do motor', pix.hitCenter === true,
    'center=' + pix.center.join(',') + ' skin=' + pix.skin + ' state=' + pix.state + ' alive=' + pix.alive + ' run=' + pix.arenaRunning + ' dbg=' + JSON.stringify(pix.dbg));
  check('fora do raio da cabeca ja e fundo', pix.hitBg === true, 'outside=' + pix.outside.join(','));

  /* ---------------- 2. GAME OVER por tipo de colisao ---------------- */
  const tipos = [
    { key: 'corpo (meio)', where: 'mid' },
    { key: 'cauda', where: 'tail' },
    { key: 'cabeca do outro', where: 'head' },
    { key: 'turbo', where: 'mid', boost: true },
  ];

  for (let k = 0; k < tipos.length; k++) {
    const t = tipos[k];
    if (k > 0) {
      await ev('document.getElementById("v2-again-btn").click(); return true;');
      await sleep(300);
    }
    const info = await ev(`return window.__arm(${JSON.stringify({ where: t.where, boost: Boolean(t.boost) })});`);
    for (let w = 0; w < 50; w++) {
      if ((await ev('return __v2.state')) === 'dead') break;
      await sleep(16);
    }
    await sleep(60);
    const r = await ev('return window.__over()');
    check('colisao "' + t.key + '": morreu', r.alive === false && r.state === 'dead', 'd=' + info.d.toFixed(1) + ' limite=' + info.limit.toFixed(1));
    check('colisao "' + t.key + '": arena parou', r.running === false);
    check('colisao "' + t.key + '": GAME OVER visivel (1 overlay)', r.overlays === 1 && /GAME OVER/.test(r.title), 'title=' + r.title);
    check('colisao "' + t.key + '": Jogar novamente clicavel', r.againOk && r.hitAgain);
    check('colisao "' + t.key + '": Voltar ao inicio visivel', r.menuOk === true);
    check('colisao "' + t.key + '": HUD escondido sob o overlay', r.hudHidden === true);
    check('colisao "' + t.key + '": morte contada 1x', r.deathCount === 1, 'count=' + r.deathCount);
  }

  /* ---------------- 3. encostao de leve NAO morre, contato real morre ---------------- */
  await ev('document.getElementById("v2-again-btn").click(); return true;');
  await sleep(300);
  const light = await ev('return window.__arm({ where: "tail", mode: "light" });');
  await sleep(160);
  const afterLight = await ev('return { state: __v2.state, alive: __v2.player.alive }');
  check('encostao de leve na cauda NAO mata (d=' + light.d.toFixed(1) + ' > limite ' + light.limit.toFixed(1) + ')',
    afterLight.alive === true && afterLight.state === 'playing');
  await ev('return window.__arm({ where: "tail", mode: "touch" });');
  for (let w = 0; w < 50; w++) {
    if ((await ev('return __v2.state')) === 'dead') break;
    await sleep(16);
  }
  await sleep(60);
  const afterTouch = await ev('return window.__over()');
  check('contato real na cauda morre', afterTouch.alive === false, 'state=' + afterTouch.state);
  check('contato real: GAME OVER visivel', afterTouch.overlays === 1 && /GAME OVER/.test(afterTouch.title));
  check('contato real: botao clicavel', afterTouch.againOk && afterTouch.hitAgain);

  /* ---------------- 4. reinicio e menu seguem funcionando ---------------- */
  await ev('document.getElementById("v2-again-btn").click(); return true;');
  await sleep(300);
  const re = await ev('return { state: __v2.state, snakes: __v2.arena.snakes.length, alive: __v2.player.alive, overlays: [...document.querySelectorAll(".v2-overlay")].filter((o) => !o.classList.contains("v2-hidden")).length }');
  check('reiniciar volta a jogar', re.state === 'playing' && re.alive === true && re.overlays === 0, 'snakes=' + re.snakes);

  await ev('__v2.player.kill("teste"); __v2.arena.update(0.016); return true;');
  await sleep(120);
  await ev('document.getElementById("v2-menu-btn").click(); return true;');
  await sleep(200);
  const back = await ev('return { state: __v2.state, menu: !document.getElementById("home").classList.contains("v2-hidden") }');
  check('voltar ao inicio leva ao menu', back.state === 'menu' && back.menu === true);

  check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  fail += 1;
  console.log('FAIL  execucao: ' + e.message);
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
if (errors.length) console.log('erros:\n  ' + errors.slice(0, 5).join('\n  '));

try {
  ws.close();
} catch (e) {}
chrome.kill('SIGKILL');
server.close();
process.exit(fail ? 1 : 0);
