/**
 * play-test.mjs
 *
 * Teste de partida em navegador real (Chromium headless via CDP): inicia o
 * jogo, mata o jogador, mede a tela de GAME OVER, o reinicio e a volta ao
 * menu. Mede tambem o movimento do verme remoto (suavidade) e a colisao por
 * varredura (anti-tunelamento).
 *
 * Uso: node scripts/play-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8113;
const DBG = 9357;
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

let pass = 0;
let fail = 0;
function check(label, ok, extra) {
  if (ok) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra !== undefined ? '  [' + extra + ']' : ''));
  }
}

const site = createServer(async (req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u.endsWith('/')) u += 'index.html';
  const f = path.join(DIR, u);
  if (!f.startsWith(DIR)) {
    res.writeHead(403).end();
    return;
  }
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
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/play-ui-${process.pid}`,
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
    await sleep(100);
  }
}

let target;
try {
  target = await until(async () => {
    const r = await fetch(`http://${HOST}:${DBG}/json/list`);
    const j = await r.json();
    return j.find((t) => t.type === 'page');
  }, 20000, 'devtools');
} catch (e) {
  console.log('ERRO ao subir o Chromium:', e.message);
  proc.kill('SIGKILL');
  site.close();
  process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let seq = 0;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') {
    try {
      consoleErrors.push(
        'EXCEPTION ' + (m.params.exceptionDetails.text || '') + ' ' +
          (m.params.exceptionDetails.exception?.description || '').split('\n')[0],
      );
    } catch {}
  }
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
  }
});
const sendCmd = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

const evaluate = async (expression) => {
  const r = await sendCmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('JS: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
};

await sendCmd('Page.enable');
await sendCmd('Runtime.enable');

await sendCmd('Emulation.setDeviceMetricsOverride', {
  width: 678,
  height: 305,
  deviceScaleFactor: 4,
  mobile: true,
  screenWidth: 678,
  screenHeight: 305,
});
await sendCmd('Page.navigate', { url: `http://${HOST}:${PORT_SITE}/` });
await until(async () => (await evaluate('document.readyState')) === 'complete', 25000, 'load');
await until(async () => await evaluate('Boolean(globalThis.VERMES_BRIDGE)'), 20000, 'ponte');

await evaluate(`(function(){
  localStorage.setItem('va.nickname','Teste');
  localStorage.setItem('va.signed','1');
  return true;
})()`);
await sendCmd('Page.reload');
await until(async () => (await evaluate('document.readyState')) === 'complete', 25000, 'reload');
await until(async () => await evaluate('Boolean(globalThis.VERMES_BRIDGE)'), 20000, 'ponte2');

const screen = () => evaluate('globalThis.VERMES_BRIDGE.screen()');

// JOGO HIBRIDO: o lobby e o antigo, a partida e a da V2. A arena do bundle
// antigo nao e mais criada, entao os casos de partida deste arquivo deixaram
// de se aplicar a pagina publicada - eles foram substituidos por
// scripts/hybrid-test.mjs (lobby antigo -> partida V2 -> morte -> GAME OVER ->
// reinicio -> volta ao lobby) e seguem cobertos por engine/collision/webview.
if (await evaluate('Boolean(globalThis.VERMES_HYBRID)')) {
  console.log('=============================================================');
  console.log('JOGO HIBRIDO detectado nesta pagina.');
  console.log('A partida agora roda no motor V2; a arena antiga nao e criada.');
  console.log('Os casos de partida antiga deste teste foram substituidos por:');
  console.log('  node scripts/hybrid-test.mjs');
  console.log('  node scripts/engine-test.mjs / collision-test.mjs / webview-collision-test.mjs');
  console.log('SKIP (nao e falha): 0 PASS / 0 FAIL');
  try { proc.kill(); } catch (e) {}
  server.close();
  process.exit(0);
}

await evaluate(`(function(){ var b = document.getElementById('play-btn'); if (b) b.click(); return true; })()`);
await until(async () => (await screen()) === 'playing', 8000, 'playing');
check('a partida inicia (screen=playing)', (await screen()) === 'playing');

await sleep(600);

await evaluate(`(function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  a.player.kill('Teste de colisao');
  return true;
})()`);

await sleep(1400);

const st = await evaluate(`(function(){
  var g = document.getElementById('gameover');
  var c = g ? g.querySelector('.card') : null;
  var again = document.getElementById('again-btn');
  var home = document.getElementById('home-btn');
  var r = c ? c.getBoundingClientRect() : null;
  function vis(el){
    if (!el) return null;
    var b = el.getBoundingClientRect();
    var s = getComputedStyle(el);
    var top = document.elementFromPoint(b.left + b.width/2, b.top + b.height/2);
    return { w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top),
             hiddenAnc: !!el.closest('[hidden]'), display: s.display, vis: s.visibility,
             clicavel: !!(top && (top === el || el.contains(top))) };
  }
  return {
    screen: globalThis.VERMES_BRIDGE.screen(),
    hidden: g ? g.hidden : null,
    card: r ? { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) } : null,
    again: vis(again),
    home: vis(home),
    title: (document.getElementById('go-title') || {}).textContent || '',
    score: (document.getElementById('go-score') || {}).textContent || ''
  };
})()`);

check('tela de GAME OVER aparece', st.hidden === false, JSON.stringify(st));
check('screen virou dead', st.screen === 'dead', st.screen);
check('botao Jogar novamente visivel', !!st.again && st.again.w > 40 && st.again.h > 20 && !st.again.hiddenAnc, JSON.stringify(st.again));
check('botao Voltar ao inicio visivel', !!st.home && st.home.w > 40 && st.home.h > 20 && !st.home.hiddenAnc, JSON.stringify(st.home));
check('botao Jogar novamente clicavel (nao coberto)', !!st.again && st.again.clicavel === true, JSON.stringify(st.again));
check('botao Voltar ao inicio clicavel (nao coberto)', !!st.home && st.home.clicavel === true, JSON.stringify(st.home));
check('card do game over cabe na tela', !!st.card && st.card.top >= -2 && st.card.top + st.card.h <= 305 + 2, JSON.stringify(st.card));

await evaluate(`(function(){ document.getElementById('again-btn').click(); return true; })()`);
await until(async () => (await screen()) === 'playing', 6000, 'playing de novo');
const afterAgain = await evaluate(`(function(){
  var g = document.getElementById('gameover');
  var a = globalThis.VERMES_BRIDGE.arena();
  return { screen: globalThis.VERMES_BRIDGE.screen(), goHidden: g.hidden, running: !!a.running, alive: !!a.player.alive };
})()`);
check('Jogar novamente reinicia a partida', afterAgain.screen === 'playing' && afterAgain.goHidden === true, JSON.stringify(afterAgain));
check('a arena volta a rodar e o jogador esta vivo', afterAgain.running === true && afterAgain.alive === true, JSON.stringify(afterAgain));

await sleep(500);
await evaluate(`(function(){ globalThis.VERMES_BRIDGE.arena().player.kill('Teste 2'); return true; })()`);
await sleep(1400);
await evaluate(`(function(){ document.getElementById('home-btn').click(); return true; })()`);
await sleep(500);
const afterHome = await evaluate(`(function(){
  var h = document.getElementById('home');
  return { screen: globalThis.VERMES_BRIDGE.screen(), homeHidden: h.hidden };
})()`);
check('Voltar ao inicio leva ao menu', afterHome.screen === 'home' && afterHome.homeHidden === false, JSON.stringify(afterHome));

/* ---------------- suavidade do verme remoto (online) ---------------- */
await evaluate(`(function(){ var b = document.getElementById('play-btn'); if (b) b.click(); return true; })()`);
await until(async () => (await screen()) === 'playing', 8000, 'playing 3');
await sleep(500);

const smooth = await evaluate(`(async function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var cli = globalThis.VermesOnline.client;
  var id = 'smoothTest';
  var rem = null;
  var frames = [];
  for (var i = 0; i < 10; i++) {
    cli.onPeer({ id: id, name: 'Amigo', skin: 3, effect: '', face: 'classico',
      x: i * 26, y: 0, angle: 0, lengthPx: 200, score: 0, boosting: false });
    if (!rem) rem = a.remotes.get(id);
    for (var f = 0; f < 6; f++) {
      await new Promise(function(r){ setTimeout(r, 16); });
      frames.push(rem ? rem.x : null);
    }
  }
  var maxStep = 0, moved = 0, zeros = 0;
  for (var k = 1; k < frames.length; k++) {
    if (frames[k] === null || frames[k-1] === null) continue;
    var d = frames[k] - frames[k-1];
    if (d > 0.2) moved++;
    if (Math.abs(d) < 0.02) zeros++;
    if (d > maxStep) maxStep = d;
  }
  return { maxStep: Math.round(maxStep * 100) / 100, moved: moved, parados: zeros,
           total: frames.length, finalX: rem ? Math.round(rem.x) : null };
})()`);
console.log('remoto x por pacote:', JSON.stringify(smooth));
check('remoto se move a cada quadro (interpolado)', smooth && smooth.moved >= 30, JSON.stringify(smooth));
check('remoto nao da salto grande em um quadro', smooth && smooth.maxStep < 14, JSON.stringify(smooth));
check('remoto nao fica congelado entre pacotes', smooth && smooth.parados <= 8, JSON.stringify(smooth));
check('remoto chega perto do alvo final', smooth && smooth.finalX !== null && smooth.finalX > 200, JSON.stringify(smooth));

/* ----------------- aura neon da cobra (canvas proprio) ----------------- */
const aura = await evaluate(`(async function(){
  await new Promise(function(r){ setTimeout(r, 500); });
  var c = document.getElementById('fx-aura');
  if (!c) return { exists: false };
  var g = c.getContext('2d');
  var d = g.getImageData(0, 0, c.width, c.height).data;
  var n = 0;
  for (var i = 3; i < d.length; i += 4000) if (d[i] > 8) n++;
  var st = getComputedStyle(c);
  var el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
  return { exists: true, w: c.width, h: c.height, pintados: n, pointer: st.pointerEvents,
           bloqueiaToque: !!(el && el.id === 'fx-aura') };
})()`);
console.log('aura:', JSON.stringify(aura));
check('camada de aura existe sobre o jogo', aura && aura.exists === true, JSON.stringify(aura));
check('aura desenha pixels (nao fica vazia)', aura && aura.pintados > 0, JSON.stringify(aura));
check('aura nao bloqueia o toque', aura && aura.pointer === 'none' && aura.bloqueiaToque === false, JSON.stringify(aura));

/* ------------- colisao por varredura (anti-tunelamento) ------------- */
const tunnel = await evaluate(`(async function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var p = a.player;
  a.removeRemote('smoothTest');
  p.reset(0, 0, 0);
  p.alive = true;
  p.lengthPx = 300;
  var bot = null;
  for (var j = 0; j < a.snakes.length; j++) {
    var b2 = a.snakes[j];
    if (b2 && !b2.isPlayer && !b2.remote) { bot = b2; break; }
  }
  if (!bot) return { err: 'sem bot' };
  bot.reset(200, 0, 0);
  bot.lengthPx = 500;
  bot.score = 120;
  bot.buildBody(3);

  // congela o update do bundle: sem isso a colisao do proprio jogo mataria
  // antes e o teste da varredura nao provaria nada
  a.running = false;
  p.x = 150; p.y = 0; p.angle = 0;
  a.rebuildBodyGrid();
  globalThis.VERMES_GAME_FIX.forget();      // zera a posicao anterior
  globalThis.VERMES_GAME_FIX.sweep();      // registra a posicao anterior
  var aliveBefore = p.alive;

  // salto: atravessa o corpo inteiro em um unico quadro
  p.x = 260;
  a.rebuildBodyGrid();
  globalThis.VERMES_GAME_FIX.sweep();      // segmento 150 -> 260 cruza o corpo
  var died = !p.alive;
  a.running = true;
  return { aliveBefore: aliveBefore, diedSweep: died, cause: p.deathCause || '' };
})()`);
console.log('varredura:', JSON.stringify(tunnel));
check('tunelamento pelo corpo do bot e detectado (sweep)', tunnel && tunnel.diedSweep === true, JSON.stringify(tunnel));

/* ------- pacote atrasado (fora de ordem) nao faz o verme voltar ------- */
const stale = await evaluate(`(async function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var cli = globalThis.VermesOnline.client;
  var id = 'staleTest';
  var t0 = Date.now();
  function send(x, t) {
    cli.onPeer({ id: id, name: 'Amigo', skin: 2, effect: '', face: 'classico',
                 x: x, y: 0, angle: 0, lengthPx: 200, score: 0, boosting: false, t: t });
  }
  a.player.reset(0, 0, 0); a.player.alive = true;
  a.running = true;
  send(0, t0);
  for (var i = 1; i <= 8; i++) {
    send(i * 40, t0 + i * 60);
    await new Promise(function(r){ setTimeout(r, 24); });
  }
  var rem = a.remotes.get(id);
  var before = rem ? rem.x : null;
  // ATRASADO: relogio menor que o ultimo aplicado, apontando para tras
  send(10, t0 + 60);
  await new Promise(function(r){ setTimeout(r, 180); });
  var after = rem ? rem.x : null;
  a.removeRemote(id);
  return { before: before === null ? null : Math.round(before), after: after === null ? null : Math.round(after) };
})()`);
console.log('pacote atrasado:', JSON.stringify(stale));
check('pacote atrasado nao puxa o verme para tras', !!stale && stale.before !== null && stale.after >= stale.before - 2, JSON.stringify(stale));

/* --------------- godMode do ADM vale para a varredura ---------------- */
const god = await evaluate(`(async function(){
  var a = globalThis.VERMES_BRIDGE.arena();
  var p = a.player;
  a.cheats = a.cheats || {};
  var oldGod = !!a.cheats.godMode;
  a.cheats.godMode = true;
  p.reset(0, 0, 0); p.alive = true; p.lengthPx = 300;
  var bot = null;
  for (var j = 0; j < a.snakes.length; j++) {
    var b2 = a.snakes[j];
    if (b2 && !b2.isPlayer && !b2.remote) { bot = b2; break; }
  }
  if (!bot) { a.cheats.godMode = oldGod; return { err: 'sem bot' }; }
  bot.reset(200, 0, 0); bot.lengthPx = 500; bot.score = 120; bot.buildBody(3);
  a.running = false;
  p.x = 150; p.y = 0; p.angle = 0;
  a.rebuildBodyGrid();
  globalThis.VERMES_GAME_FIX.forget();
  globalThis.VERMES_GAME_FIX.sweep();
  p.x = 260;
  a.rebuildBodyGrid();
  globalThis.VERMES_GAME_FIX.sweep();
  var diedWithGod = !p.alive;
  a.cheats.godMode = oldGod;
  a.running = true;
  return { diedWithGod: diedWithGod };
})()`);
console.log('godMode:', JSON.stringify(god));
check('godMode do ADM impede a morte por varredura', !!god && god.diedWithGod === false, JSON.stringify(god));

if (consoleErrors.length) {
  console.log('\nErros no console:');
  for (const e of consoleErrors.slice(0, 10)) console.log('  ' + e);
}
check('sem excecoes no console', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

console.log(`\nResultado: ${pass} PASS, ${fail} FAIL`);
proc.kill('SIGKILL');
site.close();
process.exit(fail ? 1 : 0);
