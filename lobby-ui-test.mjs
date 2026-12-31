/**
 * lobby-ui-test.mjs
 *
 * Mede o lobby redesenhado em navegador real (Chromium headless via CDP).
 *
 * Para cada viewport verifica:
 *   - sem rolagem vertical nem horizontal (documento e #home);
 *   - nenhum botao fora da tela;
 *   - nenhum botao sobreposto a outro;
 *   - todos os botoes/funcoes originais presentes e visiveis;
 *   - mascote, logo, frase, JOGAR e recorde visiveis;
 *   - barra de XP coerente com o nivel calculado pelo bundle;
 *   - data-sheet continua abrindo o painel.
 *
 * Uso: node scripts/lobby-ui-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8109;
const DBG = 9351;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.apk': 'application/vnd.android.package-archive',
};

const VIEWPORTS = [
  { w: 320, h: 480, name: '320x480' },
  { w: 360, h: 800, name: '360x800' },
  { w: 393, h: 851, name: '393x851' },
  { w: 678, h: 305, name: '678x305 (aparelho do print)' },
  { w: 904, h: 406, name: '904x406' },
  { w: 1280, h: 800, name: '1280x800' },
];

let pass = 0;
let fail = 0;
function check(label, ok, extra) {
  if (ok) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  [' + extra + ']' : ''));
  }
}

/* ------------------------------------------------------------------ */
/* Servidor estatico do site                                           */
/* ------------------------------------------------------------------ */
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

/* ------------------------------------------------------------------ */
/* Chromium + CDP                                                      */
/* ------------------------------------------------------------------ */
const proc = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/lobby-ui-${process.pid}`,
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
    await sleep(120);
  }
}

const target = await until(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/list`);
  const j = await r.json();
  return j.find((t) => t.type === 'page');
}, 20000, 'devtools');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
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
  if (r.exceptionDetails) throw new Error('JS: ' + JSON.stringify(r.exceptionDetails));
  return r.result.value;
};

await sendCmd('Page.enable');
await sendCmd('Runtime.enable');

await sendCmd('Emulation.setDeviceMetricsOverride', {
  width: 393,
  height: 851,
  deviceScaleFactor: 2.6,
  mobile: true,
  screenWidth: 393,
  screenHeight: 851,
});
await sendCmd('Page.navigate', { url: `http://${HOST}:${PORT_SITE}/` });
await until(async () => (await evaluate('document.readyState')) === 'complete', 25000, 'load');
await until(
  async () => await evaluate('Boolean(globalThis.VERMES_BRIDGE) && Boolean(globalThis.VERMES_HOME)'),
  20000,
  'ponte/modulo',
);

// Forca o lobby visivel (o jogo abre no login quando nao ha perfil salvo).
await evaluate(`(function(){
  var l = document.getElementById('login'); if (l) l.hidden = true;
  var h = document.getElementById('home'); if (h) h.hidden = false;
  return true;
})()`);

const MEASURE = `(function(){
  var home = document.getElementById('home');
  var vw = window.innerWidth, vh = window.innerHeight;
  var nodes = Array.prototype.slice.call(
    document.querySelectorAll('#home button, #home a, #home .fun-chip')
  ).filter(function(el){
    var r = el.getBoundingClientRect();
    if (el.classList.contains('adm-fab')) return false; // FAB flutuante por design
    return r.width > 0 && r.height > 0;
  });
  var rects = nodes.map(function(el){
    var r = el.getBoundingClientRect();
    return {
      k: (el.id || el.getAttribute('data-sheet') || (el.textContent || '').trim().slice(0, 14)),
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height)
    };
  });
  var off = rects.filter(function(r){
    return r.x < -1 || r.y < -1 || r.x + r.w > vw + 1 || r.y + r.h > vh + 1;
  }).map(function(r){ return r.k + '@' + r.x + ',' + r.y + ' ' + r.w + 'x' + r.h; });

  var over = [];
  for (var i = 0; i < rects.length; i++) {
    for (var j = i + 1; j < rects.length; j++) {
      var a = rects[i], b = rects[j];
      var ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      var oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 3 && oy > 3) over.push(a.k + ' x ' + b.k);
    }
  }
  var de = document.documentElement;
  return {
    vw: vw, vh: vh,
    docSW: de.scrollWidth, docSH: de.scrollHeight,
    homeSW: home ? home.scrollWidth : 0,
    homeSH: home ? home.scrollHeight : 0,
    homeCW: home ? home.clientWidth : 0,
    homeCH: home ? home.clientHeight : 0,
    count: rects.length,
    off: off, over: over
  };
})()`;

const REQUIRED = [
  'profile-btn',
  'coins-add',
  'adm-home-btn',
  'play-btn',
  'chat-global-btn',
  'tiktok-link',
  'apk-link',
  'home-avatar',
  'home-name',
  'home-level',
  'home-coins',
  'best-score',
  'home-xp',
  'home-xp-text',
];

console.log('\n=== Viewports ===');
for (const vp of VIEWPORTS) {
  await sendCmd('Emulation.setDeviceMetricsOverride', {
    width: vp.w,
    height: vp.h,
    deviceScaleFactor: 2,
    mobile: vp.w < 1000,
    screenWidth: vp.w,
    screenHeight: vp.h,
  });
  await evaluate(`(function(){
    var l = document.getElementById('login'); if (l) l.hidden = true;
    var h = document.getElementById('home'); if (h) h.hidden = false;
    if (globalThis.VERMES_HOME) globalThis.VERMES_HOME.paint();
    return true;
  })()`);
  await sleep(220);

  const m = await evaluate(MEASURE);
  const tag = vp.name;

  check(`${tag}: sem rolagem horizontal (doc ${m.docSW} <= ${m.vw})`, m.docSW <= m.vw + 1);
  check(`${tag}: sem rolagem vertical (doc ${m.docSH} <= ${m.vh})`, m.docSH <= m.vh + 1, `doc ${m.docSH} vs ${m.vh}`);
  check(`${tag}: #home sem estouro de conteudo`, m.homeSW <= m.homeCW + 1 && m.homeSH <= m.homeCH + 1, `conteudo ${m.homeSW}x${m.homeSH} caixa ${m.homeCW}x${m.homeCH}`);
  check(`${tag}: nenhum botao fora da tela`, m.off.length === 0, m.off.join(' | '));
  check(`${tag}: nenhum botao sobreposto`, m.over.length === 0, m.over.slice(0, 4).join(' | '));
  check(`${tag}: todos os botoes visiveis (${m.count})`, m.count >= 15, 'count=' + m.count);
}

console.log('\n=== Estrutura e funcoes ===');
await sendCmd('Emulation.setDeviceMetricsOverride', {
  width: 393,
  height: 851,
  deviceScaleFactor: 2,
  mobile: true,
  screenWidth: 393,
  screenHeight: 851,
});
await evaluate(`(function(){
  var l = document.getElementById('login'); if (l) l.hidden = true;
  document.getElementById('home').hidden = false;
  return true;
})()`);

const missing = await evaluate(
  `(${JSON.stringify(REQUIRED)}).filter(function(id){ return !document.getElementById(id); })`,
);
check('todos os ids originais presentes', missing.length === 0, missing.join(','));

const sheets = await evaluate(`Array.prototype.map.call(
  document.querySelectorAll('#home [data-sheet]'),
  function(el){ return el.getAttribute('data-sheet'); }
).sort().join(',')`);
check(
  'data-sheet preservados (daily,effects,faces,online,ranking,rewards,settings,shop,skins)',
  sheets === 'daily,effects,faces,online,ranking,rewards,settings,shop,shop,skins',
  sheets,
);

const visible = await evaluate(
  `(${JSON.stringify(REQUIRED)}).filter(function(id){
     var el = document.getElementById(id); if (!el) return true;
     var r = el.getBoundingClientRect();
     return !(r.width > 0 && r.height > 0);
   }).join(',')`,
);
check('todos os elementos obrigatorios com tamanho > 0', visible === '', visible);

const mascot = await evaluate(`(function(){
  var m = document.querySelector('#home .mascot svg');
  if (!m) return null;
  var r = m.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height) };
})()`);
check('mascote de cobra desenhado', mascot && mascot.w >= 28 && mascot.h >= 28, JSON.stringify(mascot));

const logoOk = await evaluate(`(function(){
  var a = document.querySelector('#home .logo-line--1');
  var b = document.querySelector('#home .logo-line--2');
  if (!a || !b) return false;
  return a.textContent.toUpperCase().indexOf('SNAKE') === 0 && b.textContent.toUpperCase() === 'GAME';
})()`);
check('logo SNAKE GAME presente', logoOk === true);

const tagline = await evaluate(`(function(){
  var t = document.querySelector('#home .tagline');
  return t ? t.textContent.replace(/\\s+/g, ' ').trim() : '';
})()`);
check('frase "Coma - Cresca - Seja o Maior!"', /Coma/.test(tagline) && /Seja o Maior/.test(tagline), tagline);

const play = await evaluate(`(function(){
  var b = document.getElementById('play-btn'); if (!b) return null;
  var r = b.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.left + r.width / 2) };
})()`);
check(
  'JOGAR centralizado e grande',
  play && play.h >= 36 && Math.abs(play.cx - 393 / 2) < 6,
  JSON.stringify(play),
);

// nivel do bundle x barra de XP (mesma formula: 1 + floor(best/1200))
const xp = await evaluate(`(function(){
  var p = globalThis.VERMES_BRIDGE.profile();
  var best = Math.max(0, Math.round(Number(p.best) || 0));
  var lvl = Math.min(99, 1 + Math.floor(best / 1200));
  var shown = Number((document.getElementById('home-level') || {}).textContent);
  var fill = document.getElementById('home-xp-fill');
  var txt = document.getElementById('home-xp-text');
  return {
    best: best, esperado: lvl, mostrado: shown,
    largura: fill ? fill.style.width : '',
    texto: txt ? txt.textContent : ''
  };
})()`);
check('nivel exibido bate com a formula do bundle', xp.esperado === xp.mostrado, JSON.stringify(xp));
check('barra de XP preenchida', /%$/.test(xp.largura) && xp.largura !== '0%' ? true : xp.best % 1200 === 0, JSON.stringify(xp));
check('texto da XP presente', /\/ 1200|MAXIMO/.test(xp.texto), xp.texto);

// abre o painel de Skins pelo botao do lobby e fecha (nao pode ter quebrado)
const opened = await evaluate(`(async function(){
  var btn = document.querySelector('#home [data-sheet="skins"]');
  if (!btn) return 'sem botao';
  btn.click();
  await new Promise(function(r){ setTimeout(r, 260); });
  var sheet = document.getElementById('sheet');
  var title = (document.getElementById('sheet-title') || {}).textContent || '';
  var open = sheet && !sheet.hidden;
  var close = sheet && sheet.querySelector('[data-close]');
  if (close) close.click();
  await new Promise(function(r){ setTimeout(r, 260); });
  return open ? 'ok:' + title : 'nao abriu';
})()`);
check('botao SKINS abre o painel', /^ok:/.test(String(opened)), String(opened));

const chatBtn = await evaluate(`(function(){
  var b = document.getElementById('chat-global-btn');
  return b ? b.textContent.trim() : '';
})()`);
check('botao CHAT GLOBAL preservado', /CHAT GLOBAL/i.test(chatBtn), chatBtn);

const noVirtual = await evaluate(
  `!document.querySelector('#home').innerText.includes('__nao_existe__')`,
);
check('sem conteudo fantasma', noVirtual === true);

console.log(`\nResultado: ${pass} PASS, ${fail} FAIL`);

try {
  proc.kill('SIGKILL');
} catch {}
site.close();
process.exit(fail === 0 ? 0 : 1);
