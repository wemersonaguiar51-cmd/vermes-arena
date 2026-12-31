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

  check('pagina carrega e expoe o app', (await ev('return typeof __v2 === "object"')) === true);
  check(
    'menu visivel no inicio',
    (await ev('return !document.getElementById("home").classList.contains("v2-hidden")')) === true,
  );
  check('16 skins no menu', (await ev('return document.querySelectorAll(".v2-skin").length')) === 16);

  // skin 3 -> persiste em va.skin
  await ev('document.querySelectorAll(".v2-skin")[3].click(); return true;');
  check(
    'skin escolhida persiste em va.skin',
    (await ev('return localStorage.getItem("va.skin")')) === '3',
  );

  // SOLO
  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(220);

  const solo = await ev(`
    return {
      state: __v2.state,
      snakes: __v2.arena.snakes.length,
      food: __v2.arena.food.length,
      menuHidden: document.getElementById("home").classList.contains("v2-hidden"),
      hud: !document.querySelector(".v2-hud").classList.contains("v2-hidden"),
      skin: __v2.player.skin,
    };
  `);
  check('Jogar inicia a partida solo', solo.state === 'playing', 'state=' + solo.state);
  check('15 vermes (jogador + 14 bots)', solo.snakes === 15, 'n=' + solo.snakes);
  check('700 comidas na arena', solo.food === 700, 'n=' + solo.food);
  check('menu fecha ao jogar', solo.menuHidden === true);
  check('HUD aparece', solo.hud === true);
  check('skin do jogador vai para o jogo', solo.skin === 3, 'skin=' + solo.skin);

  // movimento
  const x1 = await ev('return __v2.player.x;');
  await sleep(320);
  const x2 = await ev('return __v2.player.x;');
  check('jogador se move', Math.abs(x2 - x1) > 20, 'dx=' + (x2 - x1).toFixed(1));

  // canvas pintado (nao tela preta)
  const painted = await ev(`
    const c = document.getElementById("v2-game");
    const ctx = c.getContext("2d");
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let uniq = new Set();
    let notBg = 0, alpha0 = 0, total = 0;
    for (let i = 0; i < d.length; i += 16) {
      const r = d[i], g = d[i+1], b = d[i+2], a = d[i+3];
      total += 1;
      if (a === 0) alpha0 += 1;
      if (!(r === 0x12 && g === 0x30 && b === 0x5e)) notBg += 1;
      uniq.add(r * 65536 + g * 256 + b);
    }
    return { w: c.width, h: c.height, colors: uniq.size, notBg: notBg, total: total, alpha0: alpha0 };
  `);
  check('canvas dimensionado', painted.w > 600 && painted.h > 200, painted.w + 'x' + painted.h);
  check('canvas pintado (nao vazio)', painted.colors >= 3 && painted.alpha0 === 0 && painted.notBg > 500, 'cores=' + painted.colors + ' notBg=' + painted.notBg + '/' + painted.total + ' alpha0=' + painted.alpha0);

  // MORTE POR COLISAO REAL: monta uma parede de corpo e joga a cabeca nela
  await ev(`
    const a = __v2.arena, p = __v2.player, b = __v2.bots[0];
    b.path = [];
    for (let y = 0; y <= 500; y += 18) b.path.push({ x: 0, y });
    b.x = 0; b.y = 0; b.angle = 0; b.wantAngle = 0; b.alive = true; b.boosting = false;
    p.x = 0; p.y = -140; p.angle = Math.PI/2; p.wantAngle = Math.PI/2;
    p.alive = true; p.path = [{ x: 0, y: -140 }];
    return true;
  `);

  await waitFor(() => ev('return __v2.state === "dead"'), 6000, 'morte por colisao');
  check('colisao real mata o jogador', true);

  const over = await ev(`
    const btn = document.getElementById("v2-again-btn");
    const menu = document.getElementById("v2-menu-btn");
    const ov = btn.closest(".v2-overlay");
    const r = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
    return {
      state: __v2.state,
      open: !ov.classList.contains("v2-hidden"),
      again: !!btn && r.width > 40 && r.height > 20,
      menuBtn: !!menu && menu.getBoundingClientRect().height > 20,
      clickable: hit === btn || (hit && hit.closest && hit.closest("#v2-again-btn")) === btn,
      title: (document.querySelector(".v2-title--over") || {}).textContent || "",
    };
  `);
  check('GAME OVER abre (overlay visivel)', over.open === true, 'state=' + over.state);
  check('titulo GAME OVER', over.title === 'GAME OVER', over.title);
  check('botao Jogar novamente visivel', over.again === true);
  check('botao Voltar ao inicio visivel', over.menuBtn === true);
  check('botao Jogar novamente clicavel (hit-test)', over.clickable === true);

  // REINICIAR
  await ev('document.getElementById("v2-again-btn").click(); return true;');
  await sleep(220);
  const again = await ev(`
    return {
      state: __v2.state,
      alive: __v2.player.alive,
      overHidden: document.querySelector(".v2-overlay .v2-card--over").closest(".v2-overlay").classList.contains("v2-hidden"),
      snakes: __v2.arena.snakes.length,
    };
  `);
  check('Jogar novamente reinicia a partida', again.state === 'playing' && again.alive === true, 'state=' + again.state);
  check('overlay de morte fecha no reinicio', again.overHidden === true);
  check('novo jogo monta a arena de novo', again.snakes === 15, 'n=' + again.snakes);

  // PAUSA e RETOMAR
  await ev('document.getElementById("v2-pause-btn").click(); return true;');
  await sleep(120);
  const paused = await ev(`
    const b = document.getElementById("v2-resume-btn");
    return { state: __v2.state, open: !b.closest(".v2-overlay").classList.contains("v2-hidden"), btn: b.getBoundingClientRect().height > 20 };
  `);
  check('pausa para o jogo', paused.state === 'paused', 'state=' + paused.state);
  check('overlay de pausa visivel com botao', paused.open === true && paused.btn === true);

  await ev('document.getElementById("v2-resume-btn").click(); return true;');
  await sleep(160);
  check('Continuar volta a jogar', (await ev('return __v2.state')) === 'playing');

  // VOLTAR AO MENU (pausa -> sair)
  await ev('document.getElementById("v2-pause-btn").click(); return true;');
  await sleep(100);
  await ev('document.getElementById("v2-quit-btn").click(); return true;');
  await sleep(200);
  const menu = await ev(`
    return {
      state: __v2.state,
      menu: !document.getElementById("home").classList.contains("v2-hidden"),
      hudHidden: document.querySelector(".v2-hud").classList.contains("v2-hidden"),
    };
  `);
  check('Sair para o menu volta ao inicio', menu.state === 'menu' && menu.menu === true, 'state=' + menu.state);
  check('HUD esconde no menu', menu.hudHidden === true);

  // ONLINE (cliente simulado)
  await ev('document.getElementById("v2-host").click(); return true;');
  await waitFor(() => ev('return __v2.state === "playing" && __v2.mode === "host"'), 5000, 'sala criada');
  check('Criar sala entra no jogo no modo host', true, 'code=' + (await ev('return __v2.net.code')));
  check('codigo da sala preservado', (await ev('return __v2.net.code')) === 'ABC123');

  // remoto entra na arena
  await ev(`
    VermesOnline.client.onPeerState({ i: 'amigo', n: 'Amigo', sk: 2, x: 200, y: 100, a: 0, l: 300, sc: 50, t: Date.now() });
    return true;
  `);
  await sleep(60);
  const rem1 = await ev(`
    const s = __v2.remotes.get("amigo");
    return { n: __v2.remotes.size, x: s ? s.x : -1, name: s ? s.name : "", remote: s ? s.remote === true : false };
  `);
  check('remoto aparece na arena', rem1.n === 1 && rem1.remote === true, 'x=' + rem1.x);
  check('remoto com nome sanitizado', rem1.name === 'Amigo', rem1.name);

  // interpolacao: alvo a 200 px de distancia, nao pode pular
  const t0 = await ev('return Date.now();');
  await ev(`VermesOnline.client.onPeerState({ i: 'amigo', n: 'Amigo', sk: 2, x: 400, y: 100, a: 0, l: 300, sc: 50, t: ${t0} + 10 }); return true;`);
  await sleep(50);
  const mid = await ev('return __v2.remotes.get("amigo").x;');
  check('remoto interpola (nao salta para o alvo)', mid > 200 && mid < 400, 'x=' + mid.toFixed(1));

  await sleep(900);
  const end = await ev('return __v2.remotes.get("amigo").x;');
  check('remoto converge para o alvo', Math.abs(end - 400) < 6, 'x=' + end.toFixed(1));

  // pacote fora de ordem (carimbo velho) e ignorado
  await ev(`VermesOnline.client.onPeerState({ i: 'amigo', n: 'Amigo', sk: 2, x: 900, y: 100, a: 0, l: 300, sc: 50, t: ${t0} - 1000 }); return true;`);
  await sleep(200);
  const old = await ev('const s = __v2.remotes.get("amigo"); return { x: s.x, tx: __v2.remoteView.get("amigo").tx };');
  check('pacote fora de ordem nao puxa o verme para tras', Math.abs(old.tx - 400) < 1, 'tx=' + old.tx);

  // envio de estado ativo
  const sent = await ev('return globalThis.__v2sent || 0;');
  check('estado do jogador e enviado a rede', sent > 0, 'envios=' + sent);

  // TECLADO: seta para baixo muda a direcao
  await ev('globalThis.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })); return true;');
  const ang = await ev('return __v2.player.wantAngle;');
  check('teclado muda a direcao', Math.abs(ang - Math.PI / 2) < 0.01, 'wantAngle=' + ang.toFixed(2));

  // ENTRAR EM SALA (join) com codigo em minusculas
  await ev('document.getElementById("v2-pause-btn").click(); return true;');
  await sleep(120);
  await ev('document.getElementById("v2-quit-btn").click(); return true;');
  await sleep(200);
  await ev(`
    const c = document.getElementById("v2-code");
    c.value = "abc123";
    c.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("v2-join").click();
    return true;
  `);
  await waitFor(() => ev('return __v2.state === "playing" && __v2.mode === "join"'), 5000, 'entrar na sala');
  check('Entrar em sala funciona', (await ev('return __v2.net.code')) === 'ABC123', 'code=' + (await ev('return __v2.net.code')));

  // VARIOS JOGADORES na mesma arena
  await ev(`
    VermesOnline.client.onPeerState({ i: 'amigo',  n: 'Amigo',  sk: 2, x: 200,  y: 100, a: 0, l: 300, sc: 50, t: Date.now() });
    VermesOnline.client.onPeerState({ i: 'amigo2', n: 'Amigo2', sk: 4, x: -200, y: -100, a: 1, l: 400, sc: 80, t: Date.now() });
    return true;
  `);
  await sleep(90);
  const many = await ev(`
    return {
      n: __v2.remotes.size,
      total: __v2.arena.snakes.length,
      names: [...__v2.remotes.values()].map((s) => s.name).sort().join(","),
    };
  `);
  check('varios jogadores na mesma arena', many.n === 2, 'remotos=' + many.n + ' total=' + many.total);
  check('nomes dos jogadores remotos corretos', many.names === 'Amigo,Amigo2', many.names);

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
