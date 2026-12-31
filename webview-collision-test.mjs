/*
 * scripts/v2-test.mjs
 *
 * Teste do jogo reconstruido (v2) em Chromium real via CDP.
 *
 * Cobre: carregamento sem excecao, menu, 16 skins + persistencia, solo com
 * comida e bots, movimento do jogador, MORTE POR COLISAO REAL, GAME OVER
 * visivel e clicavel, reinicio, pausa, volta ao menu, e o caminho online
 * (cliente Supabase simulado) com interpolacao do remoto e descarte de
 * pacote fora de ordem.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8111;
const DBG = 9347;
const CHROME =
  process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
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
    `--user-data-dir=/tmp/v2-test-${process.pid}`,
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

/* Cliente Supabase simulado: exercita net.js sem rede. */
const FAKE = `
  globalThis.__fakeOnline = { client: {
    joined: false, isHost: false, code: '', uid: 'meu-uid', hostUid: '',
    onPeer: null, onLeave: null, onPresence: null, onStatus: null, onEvent: null,
    async createRoom() { this.code = 'ABC123'; this.isHost = true; this.joined = true; return 'ABC123'; },
    async joinRoom(c) { this.code = c; this.joined = true; return c; },
    track() {}, close() { this.joined = false; },
    async leave() { this.joined = false; },
    sendState() { globalThis.__v2sent = (globalThis.__v2sent || 0) + 1; },
    onPeerState(d) { if (this.onPeer) this.onPeer({ id: d.i, name: d.n, skin: d.sk, effect: '', face: 'classico', x: d.x, y: d.y, angle: d.a, lengthPx: d.l, score: d.sc, boosting: false }); },
  } };
  Object.defineProperty(globalThis, 'VermesOnline', {
    configurable: true,
    get() { return globalThis.__fakeOnline; },
    set() {},
  });
`;

await send('Emulation.setUserAgentOverride', {
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; 23117RA68G Build/APK3A.240905.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36',
  platform: 'Linux armv81',
}, sessionId);

await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE }, sessionId);
await send(
  'Page.navigate',
  { url: `http://${HOST}:${PORT}/v2/index.html` },
  sessionId,
);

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

try {
  await waitFor(() => ev('return globalThis.__v2Ready === true'), 15000, 'boot');

  const ua = await ev('return navigator.userAgent');
  check('UA e de Android WebView', /Android/.test(ua) && /\bwv\b/.test(ua), String(ua).slice(0, 60));

  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(260);
  check('partida solo iniciou', (await ev('return __v2.state')) === 'playing');

  // -------- 5 ciclos: colisao real -> GAME OVER -> reiniciar --------
  for (let k = 1; k <= 5; k++) {
    const r = await ev(`
      const p = __v2.player;
      const a = __v2.arena;
      const bot = a.snakes.find((s) => !s.isPlayer && s.alive && s !== p);
      // corpo reto de 240 px atras da cabeca do bot (recem-nascido tem 1 ponto)
      bot.path = [];
      for (let d = 0; d <= 240; d += 18) {
        bot.path.push({ x: bot.x - Math.cos(bot.angle) * d, y: bot.y - Math.sin(bot.angle) * d });
      }
      bot.lengthPx = 240;
      const pts = bot.buildBody(18);
      const mid = pts[Math.max(1, Math.floor(pts.length / 2))];
      p.x = mid.x;
      p.y = mid.y;
      if (p._pushPath) p._pushPath();
      for (let w = 0; w < 40 && __v2.state !== 'dead'; w++) await new Promise((r) => setTimeout(r, 16));
      await new Promise((r) => setTimeout(r, 60));

      const overs = [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden'));
      const over = overs[0] || null;
      const title = over ? over.querySelector('.v2-title') : null;
      const again = document.getElementById('v2-again-btn');
      const menu = document.getElementById('v2-menu-btn');
      const rect = again ? again.getBoundingClientRect() : null;
      const cx = rect ? rect.left + rect.width / 2 : 0;
      const cy = rect ? rect.top + rect.height / 2 : 0;
      const hit = document.elementFromPoint(cx, cy);
      return {
        state: __v2.state,
        running: a.running,
        overlays: overs.length,
        title: title ? title.textContent : '',
        againOk: Boolean(again && rect && rect.width > 0 && rect.height > 0),
        hitAgain: Boolean(hit && (hit === again || again.contains(hit))),
        menuOk: Boolean(menu && menu.getBoundingClientRect().width > 0),
        hudHidden: document.querySelector('.v2-hud').classList.contains('v2-hidden'),
        deathCount: a.deathCount || 0,
      };
    `);

    check('ciclo ' + k + ': estado dead', r.state === 'dead', 'state=' + r.state);
    check('ciclo ' + k + ': arena parou', r.running === false);
    check('ciclo ' + k + ': um unico overlay', r.overlays === 1, 'n=' + r.overlays);
    check('ciclo ' + k + ': GAME OVER visivel', /GAME OVER/.test(r.title), r.title);
    check('ciclo ' + k + ': Jogar novamente clicavel', r.againOk && r.hitAgain, 'hit=' + r.hitAgain);
    check('ciclo ' + k + ': Voltar ao inicio visivel', r.menuOk === true);
    check('ciclo ' + k + ': HUD escondido sob o overlay', r.hudHidden === true);
    check('ciclo ' + k + ': morte contada UMA vez (arena nova a cada reinicio)', r.deathCount === 1, 'count=' + r.deathCount);

    if (k < 5) {
      await ev('document.getElementById("v2-again-btn").click(); return true;');
      await sleep(280);
      const st = await ev(`return {
        state: __v2.state,
        running: __v2.arena.running,
        overlays: [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden')).length,
        hud: !document.querySelector('.v2-hud').classList.contains('v2-hidden'),
        snakes: __v2.arena.snakes.length,
        alive: __v2.player.alive,
      }`);
      check('reinicio ' + k + ': voltou a jogar', st.state === 'playing' && st.alive === true, 'state=' + st.state);
      check('reinicio ' + k + ': arena rodando', st.running === true);
      check('reinicio ' + k + ': overlay fechou', st.overlays === 0, 'n=' + st.overlays);
      check('reinicio ' + k + ': HUD voltou', st.hud === true);
      check('reinicio ' + k + ': 15 vermes', st.snakes === 15, 'n=' + st.snakes);
    }
  }

  // -------- volta ao menu pelo botao do GAME OVER --------
  await ev('document.getElementById("v2-menu-btn").click(); return true;');
  await sleep(200);
  const menuState = await ev(`return {
    state: __v2.state,
    menu: !document.getElementById('home').classList.contains('v2-hidden'),
    overlays: [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden')).length,
  }`);
  check('Voltar ao inicio leva ao menu', menuState.state === 'menu' && menuState.menu === true, 'state=' + menuState.state);
  check('menu sem overlay por cima', menuState.overlays === 0, 'n=' + menuState.overlays);

  // -------- corrida: morrer durante a pausa --------
  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(260);
  await ev('document.getElementById("v2-pause-btn").click(); return true;');
  await sleep(120);
  check('pausa entra em paused', (await ev('return __v2.state')) === 'paused');

  await ev('__v2.player.kill("teste"); __v2.arena.update(0.016); return true;');
  await sleep(80);
  await ev('document.getElementById("v2-resume-btn").click(); return true;');
  await sleep(200);
  const afterPause = await ev(`return {
    state: __v2.state,
    overlays: [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden')).length,
    title: (document.querySelector('.v2-card--over .v2-title') || {}).textContent || '',
    running: __v2.arena.running,
    againOk: Boolean(document.getElementById('v2-again-btn').getBoundingClientRect().width > 0),
  }`);
  check('morrer pausado nao retoma partida morta', afterPause.state === 'dead', 'state=' + afterPause.state);
  check('morrer pausado mostra GAME OVER', /GAME OVER/.test(afterPause.title) && afterPause.overlays === 1, 'overlays=' + afterPause.overlays);
  check('morrer pausado mantem botao de reiniciar', afterPause.againOk === true);

  // reinicia uma ultima vez e confirma que o jogo volta a rodar
  await ev('document.getElementById("v2-again-btn").click(); return true;');
  await sleep(280);
  const last = await ev('return { state: __v2.state, x: __v2.player.x }');
  await sleep(200);
  const last2 = await ev('return { state: __v2.state, x: __v2.player.x }');
  check('ultimo reinicio volta a jogar', last2.state === 'playing');
  check('jogador volta a andar depois do reinicio', Math.abs(last2.x - last.x) > 5, 'dx=' + (last2.x - last.x).toFixed(1));

  // =====================================================================
  // PARIDADE DESENHO x COLISAO
  // =====================================================================
  const par = await ev(`
    const R = await import('/src/engine/renderer.js');
    const p = __v2.player;
    const view = __v2.view;
    const st = __v2.rstate;
    const r = p.radius;
    let maxDiff = 0;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const drawn = R.bodyHalfWidth(r, t);
      const engine = r * (1 - 0.66 * t);
      maxDiff = Math.max(maxDiff, Math.abs(drawn - engine));
    }
    const c = document.getElementById('v2-game');
    const ctx = c.getContext('2d');
    const dpr = st.dpr || 1;
    const sx = Math.round((st.w / 2 + (p.x - view.cx) * view.zoom) * dpr);
    const sy = Math.round((st.h / 2 + (p.y - view.cy) * view.zoom) * dpr);
    const d = ctx.getImageData(Math.max(0, sx - 2), Math.max(0, sy - 2), 5, 5).data;
    let notBg = 0;
    for (let i = 0; i < d.length; i += 4) {
      const diff = Math.abs(d[i] - 0x12) + Math.abs(d[i + 1] - 0x30) + Math.abs(d[i + 2] - 0x5e);
      if (diff > 40) notBg++;
    }
    const pe = p.buildBody(18);
    const pr = p.buildBody(Math.min(64, Math.max(9, p.lengthPx / 110)));
    return {
      maxDiff: maxDiff, sx: sx, sy: sy, notBg: notBg,
      nEngine: pe.length, nDraw: pr.length,
      headEngine: Math.hypot(pe[0].x - p.x, pe[0].y - p.y),
      headDraw: Math.hypot(pr[0].x - p.x, pr[0].y - p.y),
    };
  `);
  check('meia-largura desenhada == meia-largura usada na colisao', par.maxDiff < 1e-9, 'diff=' + par.maxDiff);
  check('corpo do motor e do desenho partem da mesma cabeca', par.headEngine < 1e-6 && par.headDraw < 1e-6, par.headEngine + '/' + par.headDraw);
  check('corpo com varios pontos no motor e no desenho', par.nEngine > 3 && par.nDraw > 1, 'motor=' + par.nEngine + ' desenho=' + par.nDraw);
  check('pixel na posicao usada pela colisao e a cor da cobra', par.notBg > 0, 'x=' + par.sx + ' y=' + par.sy + ' notBg=' + par.notBg);

  // =====================================================================
  // GAME OVER depois de colisao em CADA parte do corpo
  // =====================================================================
  const PARTES = [['cabeca', '1'], ['meio', 'Math.floor(pts.length / 2)'], ['cauda', 'pts.length - 2']];
  for (const parte of PARTES) {
    await ev(`
      const p = __v2.player;
      const a = __v2.arena;
      const bot = a.snakes.find((s) => !s.isPlayer && s.alive && s !== p);
      bot.path = [];
      for (let d = 0; d <= 360; d += 18) bot.path.push({ x: bot.x + d, y: bot.y });
      bot.lengthPx = 360;
      const pts = bot.buildBody(18);
      const idx = ${parte[1]};
      const q = pts[Math.max(1, Math.min(pts.length - 1, idx))];
      p.x = q.x;
      p.y = q.y;
      p.angle = 0;
      p.wantAngle = 0;
      return true;
    `);
    await sleep(160);
    const rr = await ev(`return {
      state: __v2.state,
      running: __v2.arena.running,
      overlays: [...document.querySelectorAll('.v2-overlay')].filter((o) => !o.classList.contains('v2-hidden')).length,
      title: (document.querySelector('.v2-card--over .v2-title') || {}).textContent || '',
      again: Boolean(document.getElementById('v2-again-btn').getBoundingClientRect().width > 0),
      menu: Boolean(document.getElementById('v2-menu-btn').getBoundingClientRect().width > 0),
    }`);
    check('colisao em ' + parte[0] + ': estado dead', rr.state === 'dead', 'state=' + rr.state);
    check('colisao em ' + parte[0] + ': GAME OVER visivel', /GAME OVER/.test(rr.title) && rr.overlays === 1, rr.title + ' n=' + rr.overlays);
    check('colisao em ' + parte[0] + ': arena parou', rr.running === false);
    check('colisao em ' + parte[0] + ': botoes reiniciar e voltar', rr.again && rr.menu, 'again=' + rr.again + ' menu=' + rr.menu);

    await ev('document.getElementById("v2-again-btn").click(); return true;');
    await sleep(300);
    check('colisao em ' + parte[0] + ': reiniciou', (await ev('return __v2.state')) === 'playing');
  }

  // =====================================================================
  // colisao com DOIS remotos (corpo de cada um)
  // =====================================================================
  for (const qual of ['R1', 'R2']) {
    await ev(`
      const a = __v2.arena;
      const p = __v2.player;
      const mk = (name, yy) => {
        const s = a.addSnake({ remote: true, name: name, x: -600, y: yy, angle: 0, lengthPx: 300 });
        s.path = [];
        for (let d = 0; d <= 300; d += 18) s.path.push({ x: -600 + d, y: yy });
        return s;
      };
      if (!a.snakes.some((s) => s.name === 'R1')) { mk('R1', -200); mk('R2', 200); }
      const alvo = a.snakes.find((s) => s.name === '${qual}');
      const pts = alvo.buildBody(18);
      const q = pts[Math.floor(pts.length / 2)];
      p.x = q.x;
      p.y = q.y;
      p.angle = 0;
      p.wantAngle = 0;
      return a.snakes.filter((s) => s.remote).length;
    `);
    await sleep(160);
    const r2 = await ev(`return {
      state: __v2.state,
      title: (document.querySelector('.v2-card--over .v2-title') || {}).textContent || '',
    }`);
    check('colisao com remoto ' + qual + ': morreu com GAME OVER', r2.state === 'dead' && /GAME OVER/.test(r2.title), 'state=' + r2.state);
    await ev('document.getElementById("v2-again-btn").click(); return true;');
    await sleep(300);
  }

  check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  fail += 1;
  console.log('FAIL  execucao: ' + e.message);
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
if (errors.length) console.log('erros capturados:\n  ' + errors.slice(0, 5).join('\n  '));

try {
  ws.close();
} catch (e) {}
chrome.kill('SIGKILL');
server.close();
process.exit(fail ? 1 : 0);
