/*
 * scripts/hybrid-test.mjs
 *
 * Teste da VERSAO HIBRIDA em Chromium real (CDP):
 *   lobby antigo  ->  partida V2  ->  morte  ->  GAME OVER  ->  lobby antigo
 *
 * O que prova:
 *   1. o lobby antigo carrega e o bundle NAO cria a arena antiga;
 *   2. clicar em Jogar inicia o motor da V2 (import dinamico) e o lobby some;
 *   3. durante a partida rodam 15 vermes / 700 comidas / HUD da V2;
 *   4. colisao real mata, o GAME OVER aparece com os dois botoes;
 *   5. moedas e recorde sao creditados nas MESMAS chaves do jogo antigo;
 *   6. reiniciar funciona e premia de novo;
 *   7. "Voltar ao inicio" devolve o lobby antigo;
 *   8. modo online: a partida V2 ANEXA a sala ja criada pelo painel antigo;
 *   9. zero excecao / erro de console.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8123;
const DBG = 9359;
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
  '.apk': 'application/vnd.android.package-archive',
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
  } catch {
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
    `--user-data-dir=/tmp/hybrid-test-${process.pid}`,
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
    } catch {}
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

async function ev(expr) {
  const r = await send(
    'Runtime.evaluate',
    { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('EVAL: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
  }
  return r.result ? r.result.value : undefined;
}

// O site publicado ainda NAO carrega as tags do hibrido: este teste injeta
// as 4 tags. Page.reload apaga o DOM, entao a injecao precisa rodar de novo.
async function injectHybrid() {
  await ev(`
    if (!document.querySelector('script[src="./assets/hybrid.js"]')) {
      for (const href of ['./assets/hybrid.css', './assets/hybrid-hud.css']) {
        if (!document.querySelector('link[href="' + href + '"]')) {
          const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
        }
      }
      const m = document.createElement('script'); m.type = 'module'; m.src = './assets/hybrid.js'; document.head.appendChild(m);
      const h = document.createElement('script'); h.defer = true; h.src = './assets/hybrid-hud.js'; document.head.appendChild(h);
    }
    return true;
  `);
}

let pass = 0;
let fail = 0;
function check(name, cond, info) {
  if (cond) {
    pass++;
    console.log('PASS  ' + name + (info !== undefined ? '  [' + info + ']' : ''));
  } else {
    fail++;
    console.log('FAIL  ' + name + (info !== undefined ? '  [' + info + ']' : ''));
  }
}

/* ------------------------------------------------------------------ */
/* 0. perfil de teste: moedas/recorde zerados                          */
/* ------------------------------------------------------------------ */
await send('Page.navigate', { url: `http://${HOST}:${PORT}/site/index.html` }, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'load');
await injectHybrid();
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID && globalThis.VERMES_BRIDGE)'), 20000, 'bridge');

// zera carteira e recria o perfil como jogador logado, do mesmo jeito que o jogo faz
await ev(`
  localStorage.setItem('va.nickname', 'Teste');
  localStorage.setItem('va.coins', '0');
  localStorage.setItem('va.best', '0');
  localStorage.setItem('va.records', '[]');
  localStorage.setItem('va.signed', '1');
  localStorage.setItem('va.skin', '3');
  localStorage.setItem('va.effect', 'fogo');
  return true;
`);
await send('Page.reload', {}, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'reload');
await injectHybrid();
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID)'), 20000, 'hybrid');

/* ------------------------------------------------------------------ */
/* 1. lobby antigo intacto                                             */
/* ------------------------------------------------------------------ */
const lobby = await ev(`
  const home = document.getElementById('home');
  return {
    home: Boolean(home),
    homeHidden: home ? home.hidden : true,
    play: Boolean(document.getElementById('play-btn')),
    hudHidden: document.getElementById('hud').hidden,
    arenaAntiga: Boolean(globalThis.VERMES_BRIDGE.arena && globalThis.VERMES_BRIDGE.arena()),
    overlay: Boolean(document.getElementById('hy-v2')),
    bodyClass: document.body.className,
    coinsVis: (document.getElementById('home-coins') || {}).textContent,
  };
`);
check('lobby antigo carrega', lobby.home === true && lobby.play === true);
check('lobby antigo esta visivel (sem partida)', lobby.homeHidden === false);
check('bundle NAO criou a arena antiga antes de jogar', lobby.arenaAntiga === false);
check('overlay da V2 ainda nao existe', lobby.overlay === false);
check('HUD antiga escondida no lobby', lobby.hudHidden === true);
check('body sem a classe de partida', lobby.bodyClass.indexOf('hy-playing') < 0, '[' + lobby.bodyClass + ']');

/* ------------------------------------------------------------------ */
/* 2. clicar em Jogar inicia a partida da V2                           */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("play-btn").click(); return true;');
await waitFor(async () => await ev('return Boolean(globalThis.__hybrid) && globalThis.__hybrid.state === "playing"'), 20000, 'partida V2');

const started = await ev(`
  const a = globalThis.__hybrid;
  const c = document.getElementById('v2-game');
  const ov = document.getElementById('hy-v2');
  const hud = document.getElementById('hud');
  return {
    state: a.state,
    mode: a.mode,
    snakes: a.arena.snakes.length,
    food: a.arena.food.length,
    player: Boolean(a.player),
    skin: a.player ? a.player.skin : -1,
    effect: a.player ? a.player.effect : '',
    bodyPts: a.player ? a.player.buildBody(18).length : 0,
    arenaAntiga: Boolean(globalThis.VERMES_BRIDGE.arena && globalThis.VERMES_BRIDGE.arena()),
    body: document.body.className,
    hudVis: getComputedStyle(hud).visibility,
    homeVis: getComputedStyle(document.getElementById('home')).visibility,
    ovDisplay: ov ? getComputedStyle(ov).display : 'ausente',
    cw: c ? c.width : 0,
    ch: c ? c.height : 0,
    v2hud: Boolean(document.querySelector('.v2-hud') && !document.querySelector('.v2-hud').classList.contains('v2-hidden')),
  };
`);
check('partida da V2 iniciou', started.state === 'playing', 'state=' + started.state);
check('modo solo (sem sala)', started.mode === 'solo', 'mode=' + started.mode);
check('15 vermes na arena', started.snakes === 15, 'n=' + started.snakes);
check('700 comidas na arena', started.food === 700, 'n=' + started.food);
check('jogador com a skin do lobby', started.skin === 3, 'skin=' + started.skin);
check('jogador com o efeito do lobby', started.effect === 'fogo', 'fx=' + started.effect);
check('arena ANTIGA nunca foi criada', started.arenaAntiga === false);
check('body marcada como em partida', started.body.indexOf('hy-playing') >= 0);
check('lobby e HUD antigos escondidos', started.hudVis === 'hidden' && started.homeVis === 'hidden', started.hudVis + '/' + started.homeVis);
check('overlay da V2 visivel', started.ovDisplay === 'block', 'display=' + started.ovDisplay);
check('canvas da V2 dimensionado', started.cw > 600 && started.ch > 200, started.cw + 'x' + started.ch);
check('HUD da V2 apareceu', started.v2hud === true);

// canvas pintado de verdade (nao tela preta)
const painted = await ev(`
  const c = document.getElementById('v2-game');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let uniq = new Set();
  let notBg = 0;
  for (let i = 0; i < d.length; i += 16) {
    uniq.add(d[i] + ',' + d[i+1] + ',' + d[i+2]);
    if (Math.abs(d[i] - 18) + Math.abs(d[i+1] - 48) + Math.abs(d[i+2] - 94) > 30) notBg++;
  }
  return { colors: uniq.size, notBg: notBg };
`);
check('canvas da V2 pintado (nao vazio)', painted.colors > 3, 'cores=' + painted.colors + ' notBg=' + painted.notBg);

// movimento
const p1 = await ev('return [globalThis.__hybrid.player.x, globalThis.__hybrid.player.y];');
await sleep(320);
const p2 = await ev('return [globalThis.__hybrid.player.x, globalThis.__hybrid.player.y, globalThis.__hybrid.player.alive];');
// distancia euclidiana: o spawn tem angulo aleatorio, entao olhar so o x
// dava falso negativo quando a cobra andava na vertical.
const moved = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
check('jogador anda na partida V2', p2[2] === true && moved > 20, 'd=' + moved.toFixed(1) + ' alive=' + p2[2]);
const ptsNow = await ev('return globalThis.__hybrid.player.buildBody(18).length;');
check('verme com corpo depois de andar (nao so cabeca)', ptsNow > 3, 'pontos=' + ptsNow);

/* ------------------------------------------------------------------ */
/* 3. colisao real -> GAME OVER                                        */
/* ------------------------------------------------------------------ */
async function killByCollision(score) {
  return ev(`
    const a = globalThis.__hybrid;
    const bots = a.arena.snakes.filter(s => !s.isPlayer && !s.remote && s.alive && s.buildBody(18).length > 3);
    if (!bots.length) return { ok: false, why: 'sem bot com corpo' };
    const b = bots[0];
    const pts = b.buildBody(18);
    const p = pts[2];
    a.player.score = ${Number(score) || 0};
    a.player.x = p.x;
    a.player.y = p.y;
    a.arena._prev.set(a.player, { x: p.x, y: p.y });
    return { ok: true, bot: b.name };
  `);
}

const k1 = await killByCollision(40);
check('cenario de colisao armado', k1 && k1.ok === true, k1 && k1.bot);
await waitFor(async () => await ev('return globalThis.__hybrid.state === "dead"'), 8000, 'morte');
const over1 = await ev(`
  const a = globalThis.__hybrid;
  const ov = [...document.querySelectorAll('.v2-overlay')].find(o => !o.classList.contains('v2-hidden'));
  const btns = ov ? [...ov.querySelectorAll('button')].map(b => b.textContent.trim()) : [];
  const r = ov ? ov.getBoundingClientRect() : null;
  return {
    state: a.state,
    overlays: document.querySelectorAll('.v2-overlay:not(.v2-hidden)').length,
    title: ov ? (ov.querySelector('.v2-title') || {}).textContent : '',
    btns,
    w: r ? Math.round(r.width) : 0,
    h: r ? Math.round(r.height) : 0,
    score: a.player ? a.player.score : -1,
  };
`);
check('GAME OVER apareceu', over1.state === 'dead' && over1.overlays === 1, 'state=' + over1.state + ' overlays=' + over1.overlays);
check('titulo GAME OVER', over1.title === 'GAME OVER', '[' + over1.title + ']');
check('botoes de reiniciar e voltar presentes', over1.btns.length === 2 && /Jogar novamente/i.test(over1.btns[0]) && /Voltar ao in/i.test(over1.btns[1]), over1.btns.join(' | '));
check('card do GAME OVER cabe na tela', over1.w > 100 && over1.w <= 678 && over1.h <= 305, over1.w + 'x' + over1.h);

// premio: moedas e recorde nas chaves do jogo antigo
await sleep(600);
const wallet = await ev(`
  return {
    coinsLs: Number(localStorage.getItem('va.coins') || 0),
    bestLs: Number(localStorage.getItem('va.best') || 0),
    recs: JSON.parse(localStorage.getItem('va.records') || '[]').length,
    profCoins: globalThis.VERMES_BRIDGE.profile().coins,
    profBest: globalThis.VERMES_BRIDGE.profile().best,
    score: globalThis.__hybrid.player.score,
  };
`);
check('moedas creditadas em va.coins', wallet.coinsLs === 8, 'coins=' + wallet.coinsLs + ' score=' + wallet.score);
check('recorde gravado em va.best', wallet.bestLs === 40, 'best=' + wallet.bestLs);
check('ranking antigo recebeu a partida', wallet.recs >= 1, 'recs=' + wallet.recs);
check('perfil em memoria atualizado', wallet.profCoins === wallet.coinsLs && wallet.profBest === wallet.bestLs, wallet.profCoins + '/' + wallet.profBest);

/* ------------------------------------------------------------------ */
/* 4. reiniciar e premio de novo                                       */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("v2-again-btn").click(); return true;');
await waitFor(async () => await ev('return globalThis.__hybrid.state === "playing"'), 8000, 'reinicio');
const again = await ev(`
  const a = globalThis.__hybrid;
  return {
    state: a.state,
    snakes: a.arena.snakes.length,
    food: a.arena.food.length,
    alive: a.player.alive,
    deaths: a.arena.deathCount || 0,
    coins: Number(localStorage.getItem('va.coins') || 0),
  };
`);
check('Jogar novamente reinicia a partida', again.state === 'playing' && again.alive === true, 'state=' + again.state);
check('arena nova depois do reinicio', again.snakes === 15 && again.food === 700 && again.deaths === 0, again.snakes + '/' + again.food + '/mortes=' + again.deaths);

await sleep(600); // deixa os bots ganharem corpo
const k2 = await killByCollision(100);
await waitFor(async () => await ev('return globalThis.__hybrid.state === "dead"'), 8000, 'segunda morte');
await sleep(600);
const coins2 = await ev('return Number(localStorage.getItem("va.coins") || 0);');
check('segunda morte premia de novo', k2 && k2.ok && coins2 === 28, again.coins + ' -> ' + coins2);

/* ------------------------------------------------------------------ */
/* 5. voltar ao lobby antigo                                           */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("v2-menu-btn").click(); return true;');
await waitFor(async () => await ev('return globalThis.__hybrid.state === "menu"'), 8000, 'menu');
const back = await ev(`
  return {
    state: globalThis.__hybrid.state,
    body: document.body.className,
    homeVis: getComputedStyle(document.getElementById('home')).visibility,
    hudVis: getComputedStyle(document.getElementById('hud')).visibility,
    ovDisplay: getComputedStyle(document.getElementById('hy-v2')).display,
    coins: (document.getElementById('home-coins') || {}).textContent,
    best: (document.getElementById('best-score') || {}).textContent,
    arenaAntiga: Boolean(globalThis.VERMES_BRIDGE.arena && globalThis.VERMES_BRIDGE.arena()),
  };
`);
check('Voltar ao inicio devolve o lobby', back.state === 'menu' && back.homeVis === 'visible', back.state + ' / ' + back.homeVis);
check('overlay some ao voltar', back.ovDisplay === 'none' && back.body.indexOf('hy-playing') < 0, back.ovDisplay + ' [' + back.body + ']');
check('arena antiga continua inexistente', back.arenaAntiga === false);
check('lobby mostra as moedas ganhas', String(back.coins).replace(/\D/g, '') === String(await ev('return Number(localStorage.getItem("va.coins") || 0);')), 'mostra=' + back.coins);

/* ------------------------------------------------------------------ */
/* 6. modo online: V2 ANEXA a sala criada pelo painel antigo           */
/* ------------------------------------------------------------------ */
await ev(`
  // cliente Supabase simulado JA conectado (como se o painel ONLINE antigo
  // tivesse criado a sala). A V2 nao pode criar outra: so anexar.
  globalThis.__fakeCreated = 0;
  const fake = {
    joined: true, isHost: true, code: 'HYB123', uid: 'uid-host', hostUid: 'uid-host',
    onPeer: null, onLeave: null, onPresence: null, onStatus: null, onEvent: null,
    async createRoom() { globalThis.__fakeCreated++; return 'NOVA'; },
    async joinRoom() { globalThis.__fakeCreated++; return 'NOVA'; },
    track() {}, close() {},
    async leave() { this.joined = false; },
    sendState() { globalThis.__sent = (globalThis.__sent || 0) + 1; },
  };
  globalThis.VermesOnline = { client: fake, ready: () => true };
  return true;
`);
await ev('document.getElementById("play-btn").click(); return true;');
await waitFor(async () => await ev('return globalThis.__hybrid.state === "playing"'), 8000, 'partida online');
await sleep(400);
const online = await ev(`
  const a = globalThis.__hybrid;
  return {
    mode: a.mode,
    net: Boolean(a.net),
    joined: a.net ? a.net.joined : false,
    sent: globalThis.__sent || 0,
    criouSala: globalThis.__fakeCreated,
    code: a.net ? a.net.code : '',
    remotes: a.remotes ? a.remotes.size : 0,
  };
`);
check('partida online da V2 iniciou', online.mode === 'host', 'mode=' + online.mode);
check('V2 anexou o canal existente', online.net === true && online.joined === true && online.code === 'HYB123', 'code=' + online.code);
check('NAO criou sala nova (usou a do painel antigo)', online.criouSala === 0, 'chamadas=' + online.criouSala);
check('estado do verme sendo enviado pelo canal', online.sent > 5, 'envios=' + online.sent);

/* ------------------------------------------------------------------ */
/* 7. console limpo                                                    */
/* ------------------------------------------------------------------ */
await sleep(300);
check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 3).join(' | ') || 'limpo');

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');

try { chrome.kill(); } catch {}
server.close();
process.exit(fail ? 1 : 0);
