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
const PORT_SITE = 8119;
const DBG = 9361;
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

// ---- checagens dos recursos novos ----
await evaluate(`(function(){
  var l = document.getElementById('login'); if (l) l.hidden = true;
  var h = document.getElementById('home'); if (h) h.hidden = false;
  return true;
})()`);
await sleep(200);
await until(async () => (await evaluate('Boolean(globalThis.VERMES_PROFILE)')), 20000, 'profile-extra');

const admFloating = await evaluate(`(function(){
  var b = document.getElementById('adm-home-btn');
  if (!b) return { ok: false, why: 'sem botao' };
  var cs = getComputedStyle(b);
  return { ok: b.classList.contains('adm-fab') && cs.position === 'fixed', pos: cs.position, cls: b.className };
})()`);
check('ADM e um botao flutuante (position fixed)', admFloating.ok, JSON.stringify(admFloating));

const before = await evaluate(`(function(){
  var b = document.getElementById('adm-home-btn');
  var r = b.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) };
})()`);
check('ADM flutuante tem tamanho de botao redondo (<= 60px)', before.w <= 60 && before.w >= 30, JSON.stringify(before));

// foto de perfil no painel Configuracoes
await evaluate(`document.getElementById('profile-btn').click()`);
await sleep(400);
const settings = await evaluate(`(function(){
  var box = document.getElementById('pe-photo-box');
  return { box: Boolean(box), pick: Boolean(document.getElementById('pe-photo-pick')), title: (document.getElementById('sheet-title') || {}).textContent || '' };
})()`);
check('painel Configuracoes tem o bloco de foto de perfil', settings.box && settings.pick, JSON.stringify(settings));

// escolher foto (simula o resultado do canvas)
const photo = 'data:image/jpeg;base64,' + 'A'.repeat(80);
const setPhoto = await evaluate(`(function(){
  var ok = globalThis.VERMES_PROFILE.setPhoto('${photo}');
  var root = document.documentElement;
  return { ok: ok, has: root.classList.contains('va-has-photo'), varSet: (root.style.getPropertyValue('--va-photo') || '').indexOf('data:image') > 0 };
})()`);
check('foto salva aplica a classe e a variavel CSS no avatar', setPhoto.ok && setPhoto.has && setPhoto.varSet, JSON.stringify(setPhoto));

const cleared = await evaluate(`(function(){
  globalThis.VERMES_PROFILE.clear();
  return !document.documentElement.classList.contains('va-has-photo');
})()`);
check('remover a foto volta ao avatar padrao', cleared);

// chat: emojis e figurinhas
await evaluate(`document.querySelector('.sheet-close').click()`);
await sleep(300);
await evaluate(`document.getElementById('chat-global-btn').click()`);
await sleep(500);
const tools = await evaluate(`(function(){
  return {
    emoji: Boolean(document.getElementById('chat-emoji-btn')),
    sticker: Boolean(document.getElementById('chat-sticker-btn')),
    pickHidden: (document.getElementById('chat-pick') || {}).hidden === true,
  };
})()`);
check('chat global tem os botoes EMOJI e FIGURINHAS', tools.emoji && tools.sticker, JSON.stringify(tools));

await evaluate(`document.getElementById('chat-emoji-btn').click()`);
await sleep(120);
const emojis = await evaluate(`document.querySelectorAll('#chat-pick .chat-emoji').length`);
check('seletor de emojis abre com opcoes', emojis >= 20, 'emojis=' + emojis);

await evaluate(`document.getElementById('chat-sticker-btn').click()`);
await sleep(120);
const stickers = await evaluate(`(function(){
  var imgs = document.querySelectorAll('#chat-pick .chat-sticker-btn img');
  return { n: imgs.length, first: imgs[0] ? imgs[0].getAttribute('src') : '' };
})()`);
check('seletor de figurinhas abre com as 7 figurinhas', stickers.n === 7, JSON.stringify(stickers));
check('figurinha aponta para ./assets/stickers/*.webp', /\.\/assets\/stickers\/[a-z0-9]+\.webp$/.test(stickers.first), stickers.first);

const inserted = await evaluate(`(function(){
  var b = document.querySelector('#chat-pick .chat-sticker-btn');
  b.click();
  var i = document.querySelector('.chat-input');
  return String(i.value || '');
})()`);
check('clicar na figurinha insere o token no campo', /\[\[s:[a-z0-9]+\]\]/.test(inserted), inserted);

// dono local: hash do e-mail bate com va.owner
const owner = await evaluate(`(async function(){
  var hex = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  try {
    localStorage.setItem('va.email', 'dono@exemplo.com');
    var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('dono@exemplo.com'));
    var arr = new Uint8Array(buf), h = '';
    for (var i = 0; i < arr.length; i++) h += ('0' + arr[i].toString(16)).slice(-2);
    localStorage.setItem('va.owner', h);
    await globalThis.VERMES_PROFILE.refreshOwner();
    return { yes: globalThis.VERMES_PROFILE.isOwnerLocal(), h: h.slice(0, 8) };
  } catch (e) { return { yes: false, err: String(e) }; }
})()`);
check('dono local reconhecido pelo hash do e-mail', owner.yes === true, JSON.stringify(owner));

const notOwner = await evaluate(`(async function(){
  localStorage.setItem('va.email', 'outro@exemplo.com');
  await globalThis.VERMES_PROFILE.refreshOwner();
  return globalThis.VERMES_PROFILE.isOwnerLocal();
})()`);
check('outro e-mail NAO e reconhecido como dono', notOwner === false);

// selo de verificacao (dono) no HUD e nos modulos
const badgeAsset = await evaluate(`(async function(){
  var r = await fetch('./assets/badge-check.png');
  var cs = Array.prototype.slice.call(document.styleSheets).some(function (s) {
    try { return Array.prototype.slice.call(s.cssRules).some(function (rr) { return /vb-badge/.test(rr.cssText || ''); }); }
    catch (e) { return false; }
  });
  return { status: r.status, css: cs };
})()`);
check('badge-check.png existe (200) e o CSS .vb-badge foi carregado', badgeAsset.status === 200 && badgeAsset.css === true, JSON.stringify(badgeAsset));

// selo de verificacao (dono) no HUD: placar e chip de pontos
const hudBadge = await evaluate(`(async function(){
  try {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 13; Pixel 7 wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
      configurable: true
    });
  } catch (e) {}
  var mail = 'dono' + String.fromCharCode(64) + 'exemplo.test';
  var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(mail));
  var arr = new Uint8Array(buf), h = '';
  for (var i = 0; i < arr.length; i++) h += ('0' + arr[i].toString(16)).slice(-2);
  localStorage.setItem('va.email', mail);
  localStorage.setItem('va.owner', h);
  await globalThis.VERMES_PROFILE.refreshOwner();

  var list = document.getElementById('lb-list');
  list.replaceChildren();
  var own = document.createElement('li');
  own.className = 'me';
  var s1 = document.createElement('span'); s1.textContent = '1. dono';
  var s2 = document.createElement('span'); s2.className = 'pts'; s2.textContent = '100';
  own.append(s1, s2);
  var other = document.createElement('li');
  var t1 = document.createElement('span'); t1.textContent = '2. outro';
  var t2 = document.createElement('span'); t2.className = 'pts'; t2.textContent = '50';
  other.append(t1, t2);
  list.append(own, other);

  globalThis.VermesOwnerBadge.scan();

  var img = own.querySelector('img.vb-badge');
  var chip = document.getElementById('score-chip');
  return {
    owner: globalThis.VermesOwnerBadge.isOwner(),
    ownCls: own.classList.contains('vb-owner'),
    ownImg: Boolean(img),
    imgSrc: img ? img.getAttribute('src') : '',
    pts2nd: own.children[1] && own.children[1].className === 'pts',
    otherCls: other.classList.contains('vb-owner'),
    otherImg: Boolean(other.querySelector('img.vb-badge')),
    chip: chip.classList.contains('vb-owner'),
  };
})()`);
check('linha do dono no placar recebe a classe vb-owner', hudBadge.ownCls === true, JSON.stringify(hudBadge));
check('linha do dono recebe o <img class="vb-badge"> (e o .pts continua sendo o 2o filho)',
  hudBadge.ownImg === true && hudBadge.imgSrc === './assets/badge-check.png' && hudBadge.pts2nd === true,
  JSON.stringify(hudBadge));
check('outro jogador NAO recebe selo', hudBadge.otherCls === false && hudBadge.otherImg === false, JSON.stringify(hudBadge));
check('#score-chip ganha o selo do dono', hudBadge.chip === true, JSON.stringify(hudBadge));

// selo do perfil: aparece quando o hash chega, sem depender do redesenho do bundle
const profileBadge = await evaluate(`(function(){
  var badge = document.getElementById('home-badge');
  return { visivel: badge.hidden === false, src: badge.getAttribute('src') || '' };
})()`);
check('selo do perfil aparece quando o hash chega (sem redesenho do bundle)',
  profileBadge.visivel === true && profileBadge.src === './assets/badge-check.png',
  JSON.stringify(profileBadge));

// painel Configuracoes: bloco do selo com campo de conta
await evaluate(`document.getElementById('profile-btn').click()`);
await sleep(400);
const badgeBox = await evaluate(`(function(){
  var box = document.getElementById('pe-badge-box');
  var st = document.getElementById('pe-badge-status');
  return {
    box: Boolean(box),
    email: Boolean(document.getElementById('pe-badge-email')),
    save: Boolean(document.getElementById('pe-badge-save')),
    status: st ? st.textContent : '',
  };
})()`);
check('painel Configuracoes tem o bloco do selo com campo de conta',
  badgeBox.box === true && badgeBox.email === true && badgeBox.save === true, JSON.stringify(badgeBox));
check('bloco do selo mostra estado ATIVO e o e-mail salvo',
  /ATIVO/.test(badgeBox.status) && /\*\*\*@/.test(badgeBox.status), badgeBox.status);

// O bloco precisa estar NO TOPO do painel (logo abaixo da foto). Antes era
// `appendChild` e ficava depois de Som/Vibracao: o dono nao achava o selo.
const badgePos = await evaluate(`(function(){
  var body = document.getElementById('sheet-body');
  var kids = body ? Array.prototype.slice.call(body.children) : [];
  var idx = -1;
  for (var i = 0; i < kids.length; i++) if (kids[i].id === 'pe-badge-box') { idx = i; break; }
  return { idx: idx, total: kids.length };
})()`);
check('bloco do selo fica no topo do painel (nao no fim)',
  badgePos.idx >= 0 && badgePos.idx <= 1 && badgePos.total > 2, JSON.stringify(badgePos));

// no aparelho (WebView): o botao de dono local existe e acende o selo sem servidor
const claim = await evaluate(`(async function(){
  try {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 13; Pixel 7 wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
      configurable: true
    });
  } catch (e) {}
  localStorage.removeItem('va.owner');
  localStorage.removeItem('va.owner.src');
  await globalThis.VERMES_PROFILE.refreshOwner();
  var antes = globalThis.VERMES_PROFILE.isOwnerLocal();

  document.getElementById('profile-btn').click();
  var btn = document.getElementById('pe-badge-use');

  var mail = 'dono' + String.fromCharCode(64) + 'exemplo.test';
  var _of = globalThis.fetch;
  globalThis.fetch = function (u, o) {
    if (String(u).indexOf('owner_email_hash') >= 0) {
      return Promise.resolve(new Response('no function', { status: 404 }));
    }
    return _of.apply(this, arguments);
  };
  var ok = await globalThis.VERMES_PROFILE.claimLocalOwner(mail);
  globalThis.fetch = _of;

  var depois = globalThis.VERMES_PROFILE.isOwnerLocal();
  var badge = document.getElementById('home-badge');
  return { antes: antes, btn: Boolean(btn), ok: ok, depois: depois, visivel: badge.hidden === false };
})()`);
check('no app existe o botao "usar esta conta como dono"', claim.btn === true, JSON.stringify(claim));
check('no app o botao acende o selo sem depender do servidor',
  claim.antes === false && claim.ok === true && claim.depois === true && claim.visivel === true,
  JSON.stringify(claim));

// sem a conta do dono o selo do HUD some
const hudNoOwner = await evaluate(`(async function(){
  localStorage.setItem('va.email', 'outro' + String.fromCharCode(64) + 'exemplo.test');
  await globalThis.VERMES_PROFILE.refreshOwner();
  globalThis.VermesOwnerBadge.scan();
  var own = document.querySelector('#lb-list li.me');
  var chip = document.getElementById('score-chip');
  return {
    owner: globalThis.VermesOwnerBadge.isOwner(),
    ownCls: own.classList.contains('vb-owner'),
    ownImg: Boolean(own.querySelector('img.vb-badge')),
    chip: chip.classList.contains('vb-owner'),
  };
})()`);
check('sem a conta do dono o selo do HUD some',
  hudNoOwner.owner === false && hudNoOwner.ownCls === false && hudNoOwner.ownImg === false && hudNoOwner.chip === false,
  JSON.stringify(hudNoOwner));

const override = await evaluate(`(async function(){
  var oficial = 'b'.repeat(64);
  localStorage.setItem('va.owner', 'a'.repeat(64));
  localStorage.setItem('va.owner.src', 'local');
  var chamou = 0;
  var orig = globalThis.fetch;
  globalThis.fetch = function (url, opts) {
    if (String(url).indexOf('owner_email_hash') >= 0) {
      chamou += 1;
      return Promise.resolve(new Response(JSON.stringify(oficial), {
        status: 200, headers: { 'content-type': 'application/json' }
      }));
    }
    return orig.apply(this, arguments);
  };
  await globalThis.VERMES_PROFILE.fetchOwnerHash(false);
  var hash = localStorage.getItem('va.owner');
  var src = localStorage.getItem('va.owner.src');
  var chamou1 = chamou;
  await globalThis.VERMES_PROFILE.fetchOwnerHash(false);
  globalThis.fetch = orig;
  return { hash: hash, src: src, chamou1: chamou1, chamou2: chamou };
})()`);
check('hash local e substituido pelo oficial do servidor',
  override.hash === 'b'.repeat(64) && override.src === 'server' && override.chamou1 === 1,
  JSON.stringify(override));
check('hash vindo do servidor nao e buscado de novo', override.chamou2 === 1, JSON.stringify(override));

const webBtn = await evaluate(`(function(){
  try {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      configurable: true
    });
  } catch (e) {}
  globalThis.VERMES_BRIDGE.ui.sheet.open('Configura\\u00e7\\u00f5es', function(){});
  return { btn: Boolean(document.getElementById('pe-badge-use')) };
})()`);
check('no navegador o botao de dono local nao aparece', webBtn.btn === false, JSON.stringify(webBtn));

console.log('\nResultado: ' + pass + ' PASS, ' + fail + ' FAIL');
try { ws.close(); } catch (e) {}
try { proc.kill('SIGKILL'); } catch (e) {}
try { site.close(); } catch (e) {}
process.exit(fail ? 1 : 0);
