/*
 * scripts/hybrid-hud-test.mjs
 *
 * Teste dos CONTROLES DA PARTIDA hibrida (Chromium real, CDP):
 *
 *   - botao SPEED no HUD (toque/mouse) ligando o turbo da V2;
 *   - botao ADM flutuante durante a partida, atras da senha (permissao igual);
 *   - painel ADM flutuante e arrastavel, preso aos limites da tela;
 *   - TODAS as opcoes do ADM ligadas no motor V2 (velocidade, grossura, vida
 *     infinita, radar, esconder efeitos, cobra invisivel, agilidades
 *     infinitas, dinheiro infinito, teleporte, pontos, moedas);
 *   - botoes sem sobreposicao com o HUD e dentro da tela (celular e desktop).
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8127;
const DBG = 9363;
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
    `--user-data-dir=/tmp/hybrid-hud-test-${process.pid}`,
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

/* eventos de mouse REAIS (o pointerId existe de verdade, entao o
   setPointerCapture do bundle/ADM nao lanca excecao) */
async function press(x, y) {
  await send('Input.dispatchMouseEvent',
    { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
}
async function moveMouse(x, y, down) {
  await send('Input.dispatchMouseEvent',
    { type: 'mouseMoved', x, y, button: down ? 'left' : 'none', buttons: down ? 1 : 0 }, sessionId);
}
async function release(x, y) {
  await send('Input.dispatchMouseEvent',
    { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
}
async function clickAt(x, y) {
  await press(x, y);
  await sleep(40);
  await release(x, y);
  await sleep(60);
}

async function centerOf(id) {
  return await ev(`
    const el = document.getElementById(${JSON.stringify(id)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  `);
}

/* ------------------------------------------------------------------ */
/* 0. arranque                                                         */
/* ------------------------------------------------------------------ */
await send('Page.navigate', { url: `http://${HOST}:${PORT}/site/index.html` }, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'load');

// o site publicado fica SEM o modo hibrido (para nao trocar o jogo no ar):
// o teste injeta as mesmas 4 tags que o APK leva no index.html.
await ev(`
  if (!document.querySelector('script[src="./assets/hybrid.js"]')) {
    for (const href of ['./assets/hybrid.css', './assets/hybrid-hud.css']) {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
    }
    const m = document.createElement('script'); m.type = 'module'; m.src = './assets/hybrid.js'; document.head.appendChild(m);
    const h = document.createElement('script'); h.defer = true; h.src = './assets/hybrid-hud.js'; document.head.appendChild(h);
  }
  return true;
`);
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID && globalThis.VERMES_BRIDGE)'), 20000, 'bridge');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID_HUD)'), 20000, 'hud');

await ev(`
  localStorage.setItem('va.nickname', 'Teste');
  localStorage.setItem('va.coins', '0');
  localStorage.setItem('va.best', '0');
  localStorage.setItem('va.records', '[]');
  localStorage.setItem('va.signed', '1');
  localStorage.setItem('va.skin', '3');
  localStorage.setItem('va.effect', 'fogo');
  localStorage.removeItem('va.hud.pos');
  localStorage.setItem('va.abilities', JSON.stringify({ magnet: 2, multi: 2, zoom: 2 }));
  return true;
`);
await send('Page.reload', {}, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'reload');
await ev(`
  if (!document.querySelector('script[src="./assets/hybrid.js"]')) {
    for (const href of ['./assets/hybrid.css', './assets/hybrid-hud.css']) {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
    }
    const m = document.createElement('script'); m.type = 'module'; m.src = './assets/hybrid.js'; document.head.appendChild(m);
    const h = document.createElement('script'); h.defer = true; h.src = './assets/hybrid-hud.js'; document.head.appendChild(h);
  }
  return true;
`);
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID)'), 20000, 'hybrid');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID_HUD)'), 20000, 'hud');

check('lobby: botoes da partida ainda NAO existem',
  (await ev('return !document.getElementById("hy-speed-btn") && !document.getElementById("hy-adm-btn")')) === true);

/* ------------------------------------------------------------------ */
/* 1. partida                                                          */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("play-btn").click(); return true;');
await waitFor(async () => await ev('return Boolean(globalThis.__hybrid) && globalThis.__hybrid.state === "playing"'), 20000, 'partida V2');
await sleep(400);

const lay = await ev(`
  function r(id) { const e = document.getElementById(id); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom }; }
  function hit(a, b) { return Boolean(a && b) && a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t; }
  const speed = r('hy-speed-btn');
  const adm = r('hy-adm-btn');
  const pause = r('v2-pause-btn');
  const chip = document.querySelector('.v2-chip').getBoundingClientRect();
  const abil = document.querySelector('.v2-abilities').getBoundingClientRect();
  const quest = document.getElementById('v2-quest-chip').getBoundingClientRect();
  const lb = document.getElementById('v2-lb-box').getBoundingClientRect();
  const C = (b) => ({ l: b.left, t: b.top, r: b.right, b: b.bottom });
  return {
    hasSpeed: Boolean(speed), hasAdm: Boolean(adm),
    speedText: (document.getElementById('hy-speed-btn') || {}).textContent,
    speed, adm,
    overlap: {
      pause: hit(speed, pause),
      chip: hit(speed, C(chip)),
      abil: hit(speed, C(abil)),
      admBtn: hit(speed, adm),
      admQuest: hit(adm, C(quest)),
      admLb: hit(adm, C(lb)),
    },
    vw: innerWidth, vh: innerHeight,
  };
`);

check('botao SPEED existe na partida', lay.hasSpeed === true && lay.speedText === 'SPEED', 'texto=' + lay.speedText);
check('botao ADM existe na partida', lay.hasAdm === true);
check('SPEED dentro da tela', lay.speed && lay.speed.l >= 0 && lay.speed.t >= 0 && lay.speed.r <= lay.vw && lay.speed.b <= lay.vh,
  lay.speed ? Math.round(lay.speed.l) + ',' + Math.round(lay.speed.t) + ' ' + Math.round(lay.speed.w) + 'x' + Math.round(lay.speed.h) : 'ausente');
check('ADM dentro da tela', lay.adm && lay.adm.l >= 0 && lay.adm.t >= 0 && lay.adm.r <= lay.vw && lay.adm.b <= lay.vh,
  lay.adm ? Math.round(lay.adm.l) + ',' + Math.round(lay.adm.t) : 'ausente');
check('SPEED nao sobrepoe pausa/pontos/habilidades/ADM',
  lay.overlap.pause === false && lay.overlap.chip === false && lay.overlap.abil === false && lay.overlap.admBtn === false,
  JSON.stringify(lay.overlap));
check('ADM nao sobrepoe missao/placar', lay.overlap.admQuest === false && lay.overlap.admLb === false);

/* ------------------------------------------------------------------ */
/* 2. SPEED (turbo da V2) via mouse real                               */
/* ------------------------------------------------------------------ */
const sc = await centerOf('hy-speed-btn');
await press(sc.x, sc.y);
await sleep(120);
const boosting = await ev('return { b: globalThis.__hybrid.player.boosting, cls: document.getElementById("hy-speed-btn").classList.contains("is-on") }');
check('SPEED apertado liga o turbo (boosting)', boosting.b === true, 'boosting=' + boosting.b);
check('SPEED muda de aparencia enquanto pressionado', boosting.cls === true);
await release(sc.x, sc.y);
await sleep(160);
const afterUp = await ev('return { b: globalThis.__hybrid.player.boosting, cls: document.getElementById("hy-speed-btn").classList.contains("is-on") }');
check('soltar SPEED desliga o turbo', afterUp.b === false && afterUp.cls === false, 'boosting=' + afterUp.b);

/* ------------------------------------------------------------------ */
/* 3. ADM: senha continua obrigatoria                                  */
/* ------------------------------------------------------------------ */
const ac = await centerOf('hy-adm-btn');
await clickAt(ac.x, ac.y);
await sleep(200);
const gate = await ev(`
  const o = globalThis.VERMES_BRIDGE.adm;
  const root = document.getElementById('adm');
  const pw = document.querySelector('.adm-input');
  const panel = document.querySelector('.adm-panel');
  const cs = getComputedStyle(root);
  return {
    open: o.isOpen === true,
    unlocked: o.isUnlocked === true,
    rootVisible: cs.display !== 'none',
    z: cs.zIndex,
    pw: Boolean(pw),
    panelHidden: panel ? panel.hidden : true,
    bg: cs.backgroundColor + '|' + cs.backgroundImage,
  };
`);
check('botao ADM abre o painel durante a partida', gate.open === true, 'open=' + gate.open);
check('ADM pede a senha (permissao nao mudou)', gate.unlocked === false && gate.pw === true);
check('ADM fica ACIMA do overlay da V2', Number(gate.z) >= 200, 'z=' + gate.z);
check('ADM deixa de ser modal na partida (sem fundo)',
  gate.bg.indexOf('rgba(0, 0, 0, 0)') === 0 || gate.bg.indexOf('none') >= 0, gate.bg);

await ev(`
  const pw = document.querySelector('.adm-input');
  pw.value = 'senha-errada-de-teste';
  document.querySelector('.adm-btn--ok').click();
  return true;
`);
await sleep(120);
const wrong = await ev(`
  const o = globalThis.VERMES_BRIDGE.adm;
  const err = document.querySelector('.adm-error');
  return { unlocked: o.isUnlocked === true, err: err && !err.hidden ? err.textContent : '' };
`);
check('senha errada nao libera o painel', wrong.unlocked === false && wrong.err.length > 0, wrong.err);

/* ------------------------------------------------------------------ */
/* 4. libera para teste e confere TODAS as opcoes no motor V2          */
/* ------------------------------------------------------------------ */
await ev(`
  const o = globalThis.VERMES_BRIDGE.adm;
  o.unlockedFlag = true;
  o.open();
  o.buildControls();
  o.sync();
  return true;
`);
await sleep(150);
check('painel do ADM aparece flutuante com os controles',
  (await ev('return !document.querySelector(".adm-panel").hidden && document.querySelectorAll(".adm-row").length > 0')) === true);

// 4a. sliders
const sliders = await ev(`
  const a = globalThis.__hybrid;
  function set(name, v) { const el = document.querySelector('[data-adm-slider="' + name + '"]'); el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); }
  set('velocidade', 2);
  set('grossura', 3);
  return { speed: a.cheats.speedScale, playerSpeed: a.player.speedScale, thick: a.cheats.thicknessScale, playerThick: a.player.thicknessScale };
`);
check('ADM velocidade aplica no motor V2', sliders.speed === 2 && sliders.playerSpeed === 2, 'speedScale=' + sliders.playerSpeed);
check('ADM grossura aplica no motor V2', sliders.thick === 3 && sliders.playerThick === 3, 'thicknessScale=' + sliders.playerThick);

// 4b. toggles
const toggles = await ev(`
  const a = globalThis.__hybrid;
  function tog(name) { document.querySelector('[data-adm-toggle="' + name + '"]').click(); }
  ['godMode', 'hideEffects', 'ghost', 'radar', 'infiniteAbilities'].forEach(tog);
  return { god: a.cheats.godMode, godP: a.player.godMode, hide: a.cheats.hideEffects, ghost: a.cheats.ghost, radar: a.cheats.radar, inf: a.cheats.infiniteAbilities };
`);
check('ADM vida infinita liga no jogador', toggles.god === true && toggles.godP === true);
check('ADM esconder efeitos chega no motor', toggles.hide === true);
check('ADM cobra invisivel chega no motor', toggles.ghost === true);
check('ADM radar chega no motor', toggles.radar === true);
check('ADM agilidades infinitas chega no motor', toggles.inf === true);

await sleep(600);
const view = await ev(`
  const a = globalThis.__hybrid;
  const r = document.getElementById('hy-radar');
  return { ghost: a.view ? a.view.ghost : null, radarHidden: r ? r.hidden : true, radarRows: r ? r.querySelectorAll('.hy-radar-r').length : 0 };
`);
check('cobra invisivel visivel no renderizador (view.ghost)', view.ghost === true);
check('radar aparece e lista inimigos', view.radarHidden === false && view.radarRows > 0, 'linhas=' + view.radarRows);

// 4c. agilidades infinitas: funciona mesmo com estoque 0
const inf = await ev(`
  const a = globalThis.__hybrid;
  a.abilities.zoom = 0;
  const ok = a.useAbility('zoom');
  return { ok, zoomTime: a.player.zoomTime > 0, zoom: a.view ? a.view.zoom : 0 };
`);
check('agilidades infinitas usa zoom com estoque 0', inf.ok === true && inf.zoomTime === true);

// 4d. teleporte para o centro
const tp = await ev(`
  const btns = Array.from(document.querySelectorAll('.adm-btn'));
  const b = btns.find((x) => x.textContent === 'Centro da arena');
  b.click();
  const p = globalThis.__hybrid.player;
  return { x: p.x, y: p.y };
`);
check('ADM teleporte leva ao centro da arena', Math.abs(tp.x) < 90 && Math.abs(tp.y) < 90, 'x=' + Math.round(tp.x) + ' y=' + Math.round(tp.y));

// 4e. pontos
const add = await ev(`
  const a = globalThis.__hybrid;
  const before = a.player.score;
  const b = Array.from(document.querySelectorAll('.adm-btn')).find((x) => x.textContent === '+1.000');
  b.click();
  return { delta: a.player.score - before };
`);
check('ADM +1.000 pontos soma no placar', add.delta === 1000, 'delta=' + add.delta);

// 4f. moedas
const coins = await ev(`
  const b = Array.from(document.querySelectorAll('.adm-btn')).find((x) => x.textContent === 'Encher moedas');
  b.click();
  return { coins: localStorage.getItem('va.coins'), prof: globalThis.VERMES_BRIDGE.profile().coins };
`);
check('ADM encher moedas grava 99.999.999', coins.coins === '99999999' && coins.prof === 99999999, 'coins=' + coins.coins);

/* ------------------------------------------------------------------ */
/* 5. painel flutuante e arrastavel, preso aos limites                 */
/* ------------------------------------------------------------------ */
const head = await ev(`
  const h = document.querySelector('.adm-head');
  const r = h.getBoundingClientRect();
  const p = document.querySelector('.adm-panel').getBoundingClientRect();
  return { hx: r.left + r.width / 2, hy: r.top + r.height / 2, l: p.left, t: p.top, w: p.width, h: p.height };
`);
await press(head.hx, head.hy);
await sleep(40);
await moveMouse(head.hx - 160, head.hy + 24, true);
await sleep(40);
await moveMouse(head.hx - 320, head.hy + 48, true);
await sleep(40);
await release(head.hx - 320, head.hy + 48);
await sleep(120);
const moved = await ev(`
  const p = document.querySelector('.adm-panel').getBoundingClientRect();
  const pos = JSON.parse(localStorage.getItem('va.hud.pos') || '{}');
  return { l: p.left, t: p.top, saved: Boolean(pos.adm || pos.speed) };
`);
check('painel ADM foi arrastado com o mouse', Math.abs(moved.l - head.l) > 40 || Math.abs(moved.t - head.t) > 20,
  'antes=' + Math.round(head.l) + ',' + Math.round(head.t) + ' depois=' + Math.round(moved.l) + ',' + Math.round(moved.t));
check('painel ADM continua dentro da tela depois de arrastar', moved.l >= 0 && moved.t >= 0 && moved.l < 678 && moved.t < 305, Math.round(moved.l) + ',' + Math.round(moved.t));

// arrasta para fora da tela: tem de continuar dentro
const h2 = await ev(`
  const r = document.querySelector('.adm-head').getBoundingClientRect();
  return { hx: r.left + r.width / 2, hy: r.top + r.height / 2 };
`);
await press(h2.hx, h2.hy);
await sleep(40);
await moveMouse(4000, -3000, true);
await sleep(40);
await release(4000, -3000);
await sleep(120);
const clamped = await ev(`
  const p = document.querySelector('.adm-panel').getBoundingClientRect();
  return { l: p.left, t: p.top, r: p.right, b: p.bottom, vw: innerWidth, vh: innerHeight };
`);
check('painel ADM nao sai dos limites da tela',
  clamped.l >= -1 && clamped.t >= -1 && clamped.r <= clamped.vw + 1 && clamped.b <= clamped.vh + 1,
  'l=' + Math.round(clamped.l) + ' t=' + Math.round(clamped.t) + ' r=' + Math.round(clamped.r) + ' b=' + Math.round(clamped.b));

/* ------------------------------------------------------------------ */
/* 6. arrastar o botao SPEED tambem reposiciona (e nao prende o turbo) */
/* ------------------------------------------------------------------ */
await ev(`
  const o = globalThis.VERMES_BRIDGE.adm; o.close();
  return true;
`);
await sleep(120);
const s2 = await centerOf('hy-speed-btn');
await press(s2.x, s2.y);
await sleep(40);
await moveMouse(s2.x - 90, s2.y - 60, true);
await sleep(40);
await moveMouse(s2.x - 180, s2.y - 120, true);
await sleep(40);
await release(s2.x - 180, s2.y - 120);
await sleep(160);
const s3 = await ev(`
  const b = document.getElementById('hy-speed-btn');
  const r = b.getBoundingClientRect();
  return { l: r.left, t: r.top, boosting: globalThis.__hybrid.player.boosting, pos: JSON.parse(localStorage.getItem('va.hud.pos') || '{}').speed || null };
`);
check('botao SPEED pode ser arrastado', Math.abs(s3.l - (s2.x - s2.w / 2)) > 30, 'x=' + Math.round(s3.l));
check('arrastar o SPEED nao deixa o turbo preso', s3.boosting === false);
check('posicao do SPEED salva', Boolean(s3.pos));

/* ------------------------------------------------------------------ */
/* 7. celular em pe (393x851) e desktop (1280x800): sem sobreposicao    */
/* ------------------------------------------------------------------ */
for (const [w, h, label] of [[393, 851, 'celular em pe'], [1280, 800, 'desktop']]) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: w < 700 }, sessionId);
  await sleep(260);
  const res = await ev(`
    function r(sel) { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; }
    function hit(a, b) { return Boolean(a && b) && a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t; }
    const s = r('#hy-speed-btn');
    const a = r('#hy-adm-btn');
    const out = {
      vw: innerWidth, vh: innerHeight,
      s, a,
      speedIn: s && s.l >= -1 && s.t >= -1 && s.r <= innerWidth + 1 && s.b <= innerHeight + 1,
      admIn: a && a.l >= -1 && a.t >= -1 && a.r <= innerWidth + 1 && a.b <= innerHeight + 1,
      hitPause: hit(s, r('#v2-pause-btn')),
      hitChip: hit(s, r('.v2-chip')),
      hitAbil: hit(s, r('.v2-abilities')),
      hitQuest: hit(a, r('#v2-quest-chip')),
      hitLb: hit(a, r('#v2-lb-box')),
    };
    return out;
  `);
  check(label + ': SPEED dentro da tela', res.speedIn === true,
    Math.round(res.s.l) + ',' + Math.round(res.s.t) + ' em ' + res.vw + 'x' + res.vh);
  check(label + ': ADM dentro da tela', res.admIn === true);
  check(label + ': SPEED sem sobreposicao', res.hitPause === false && res.hitChip === false && res.hitAbil === false);
  check(label + ': ADM sem sobreposicao', res.hitQuest === false && res.hitLb === false);
}
await send('Emulation.setDeviceMetricsOverride', { width: 678, height: 305, deviceScaleFactor: 2, mobile: true }, sessionId);
await sleep(200);

/* ------------------------------------------------------------------ */
/* 8. volta ao lobby: controles somem                                  */
/* ------------------------------------------------------------------ */
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
await ev(`
  const a = globalThis.__hybrid;
  if (a && a.state === 'playing') a.toMenu();
  return true;
`);
await sleep(300);
const back = await ev(`
  return {
    body: document.body.className,
    hyDisplay: getComputedStyle(document.getElementById('hy-v2')).display,
    homeVis: getComputedStyle(document.getElementById('home')).visibility,
    state: globalThis.__hybrid ? globalThis.__hybrid.state : 'sem-app',
  };
`);
check('voltar ao lobby encerra a partida', back.state === 'menu' && back.body.indexOf('hy-playing') < 0, 'state=' + back.state);
check('controles da partida somem com o overlay', back.hyDisplay === 'none');
check('lobby antigo volta a aparecer', back.homeVis === 'visible');

await sleep(250);
check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 3).join(' | ') || 'limpo');

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');

try { chrome.kill(); } catch {}
server.close();
process.exit(fail ? 1 : 0);
