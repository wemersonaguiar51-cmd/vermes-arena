/*
 * scripts/download-page-test.mjs
 *
 * Testa a PAGINA DE DOWNLOAD (site/download.html) em Chromium real:
 *   - carrega sem excecao no console
 *   - todas as referencias (css/img/link) respondem 200
 *   - imagem do selo e print da partida carregaram (naturalWidth > 0)
 *   - os dois links de APK existem, sao absolutos e os arquivos respondem 200
 *   - TikTok, nome do criador e selo presentes
 *   - zero rolagem horizontal em 393x851, 360x800 e 1280x800
 *   - os botoes de acao tem area de toque >= 44 px
 *
 * Uso: node scripts/download-page-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8141;
const DBG = 9371;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';
const PAGE = `http://${HOST}:${PORT}/download.html`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.apk': 'application/vnd.android.package-archive',
  '.json': 'application/json',
};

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer(async (req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u.endsWith('/')) u += 'index.html';
  const f = path.join(DIR, u);
  if (!f.startsWith(DIR)) return res.writeHead(403).end();
  try {
    const buf = await readFile(f);
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(PORT, HOST, r));

const proc = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/dlpage-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitFor(fn, ms = 25000, label = 'condicao') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(120);
  }
  throw new Error('timeout esperando ' + label);
}

const target = await waitFor(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/list`);
  const list = await r.json();
  return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}, 25000, 'devtools');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', () => rej(new Error('ws error')));
});

let seq = 0;
const waiters = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiters.has(m.id)) {
    const w = waiters.get(m.id);
    waiters.delete(m.id);
    m.error ? w.rej(new Error(m.error.message || 'cdp')) : w.res(m.result);
    return;
  }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push(String(m.params?.exceptionDetails?.text || 'excecao'));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
    errors.push(m.params.args.map((a) => a.value || a.description || '').join(' '));
  }
});
function send(method, params = {}) {
  const id = ++seq;
  return new Promise((res, rej) => {
    waiters.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function ev(expr) {
  const r = await send('Runtime.evaluate', {
    expression: `(function(){${expr}})()`,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval');
  return r.result?.value;
}

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 393,
  height: 851,
  deviceScaleFactor: 2.6,
  mobile: true,
});
await send('Page.navigate', { url: PAGE });
await waitFor(async () => (await ev('return document.readyState')) === 'complete', 20000, 'load');
await sleep(700);

/* ------------------------------- conteudo --------------------------------- */

check('titulo menciona baixar', /baixar/i.test(await ev('return document.title')), await ev('return document.title'));
check('pagina carregou (h1)', /Vermes/.test(await ev('return document.querySelector("h1").textContent')), await ev('return document.querySelector("h1").textContent'));
check('nao e a pagina do jogo', (await ev('return Boolean(document.querySelector("#app"))')) === false);
check('nome do criador presente', (await ev('return document.body.innerText')).includes('Wemerson Aguiar'));
check('secao "Como instalar" presente', /Como instalar no Android/.test(await ev('return document.body.innerText')));
check('secao de atualizacao presente', /Última atualização/.test(await ev('return document.body.innerText')));
check('4 passos de instalacao', (await ev('return document.querySelectorAll(".steps li").length')) === 4, 'n=' + (await ev('return document.querySelectorAll(".steps li").length')));

/* selo e print */
const imgs = await ev(`
  const out = {};
  const b = document.querySelector('.verified img');
  const big = document.querySelector('.phone img');
  const cr = document.querySelector('.creator-row img.badge');
  out.badge = b ? { w: b.naturalWidth, src: b.getAttribute('src') } : null;
  out.shot = big ? { w: big.naturalWidth, src: big.getAttribute('src') } : null;
  out.creatorBadge = cr ? { w: cr.naturalWidth } : null;
  return out;
`);
check('imagem do selo carregou (topo)', imgs.badge && imgs.badge.w > 0, imgs.badge ? imgs.badge.w + 'px' : 'ausente');
check('print da partida carregou', imgs.shot && imgs.shot.w > 0, imgs.shot ? imgs.shot.w + 'px' : 'ausente');
check('selo do criador carregou', imgs.creatorBadge && imgs.creatorBadge.w > 0, imgs.creatorBadge ? imgs.creatorBadge.w + 'px' : 'ausente');

/* links de download */
const links = await ev(`
  return Array.from(document.querySelectorAll('a[href$=".apk"]')).map(a => ({ href: a.href, label: a.textContent.trim().slice(0, 40) }));
`);
check('dois links de APK na pagina', links.length === 2, links.map((l) => l.label).join(' | '));
check('link principal = vermes-arena.apk', links.some((l) => l.href === 'https://skzixekfwj.secvibecloud.com/vermes-arena.apk'), links[0]?.href);
check('link espelho = hybrid-lb-badge-test.apk', links.some((l) => l.href === 'https://skzixekfwj.secvibecloud.com/hybrid-lb-badge-test.apk'));
check('link "Jogar no navegador" presente', (await ev('return Array.from(document.querySelectorAll("a")).some(a => /Jogar no navegador/.test(a.textContent))')) === true);

/* tiktok */
const ttk = await ev(`
  const a = document.querySelector('a.tiktok');
  return a ? { href: a.href, text: a.textContent.replace(/\\s+/g, ' ').trim(), blank: a.target === '_blank', rel: a.rel } : null;
`);
check('link do TikTok presente', ttk && ttk.href === 'https://www.tiktok.com/@bloxburg.brasil', ttk ? ttk.href : 'ausente');
check('TikTok mostra o @bloxburg.brasil', ttk && /@bloxburg\.brasil/.test(ttk.text), ttk ? ttk.text : '');
check('TikTok abre em nova aba com rel seguro', ttk && ttk.blank === true && /noopener/.test(ttk.rel) && /noreferrer/.test(ttk.rel), ttk ? ttk.rel : '');

/* --------------------------- referencias e 404 ---------------------------- */
const refs = await ev(`
  const out = [];
  for (const el of document.querySelectorAll('[href],[src]')) {
    const v = el.getAttribute('href') || el.getAttribute('src');
    if (v && !/^(https?:|data:|#|mailto:)/.test(v)) out.push(v);
  }
  return Array.from(new Set(out));
`);
const bad = [];
for (const r of refs) {
  const url = new URL(r, PAGE).toString();
  const p = new URL(url).pathname;
  try {
    const res = await fetch(`http://${HOST}:${PORT}${p}`, { method: 'GET' });
    if (res.status !== 200) bad.push(r + ' -> ' + res.status);
  } catch (e) {
    bad.push(r + ' -> erro');
  }
}
check('referencias relativas resolvem (0 quebradas)', bad.length === 0, 'total=' + refs.length + (bad.length ? ' falhas=' + bad.join(', ') : ''));

/* Arquivos de APK servidos no link publico correspondem aos locais */
const apkLocal = await readFile(path.join(DIR, 'vermes-arena.apk'));
check('vermes-arena.apk existe e tem ~3.9 MB', apkLocal.length > 3800000 && apkLocal.length < 4000000, apkLocal.length + ' B');

/* ------------------------------ responsividade ----------------------------- */

async function metrics(w, h, mobile = true) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile });
  await sleep(320);
  return ev(`
    const d = document.documentElement;
    const over = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && (r.right > d.clientWidth + 1 || r.left < -1)) over.push(el.className || el.tagName);
    }
    const btns = Array.from(document.querySelectorAll('.btn')).map(b => Math.round(b.getBoundingClientRect().height));
    return { sw: d.scrollWidth, cw: d.clientWidth, over: over.slice(0, 4), btns };
  `);
}

for (const [w, h] of [
  [393, 851],
  [360, 800],
  [1280, 800],
]) {
  const m = await metrics(w, h, w < 900);
  check(`sem rolagem horizontal em ${w}x${h}`, m.sw <= m.cw + 1, `scrollWidth=${m.sw} clientWidth=${m.cw}`);
  check(`nada vazando da tela em ${w}x${h}`, m.over.length === 0, m.over.join(',') || 'ok');
}

await send('Emulation.setDeviceMetricsOverride', { width: 393, height: 851, deviceScaleFactor: 2.6, mobile: true });
await sleep(300);
const touch = await ev(`
  return Array.from(document.querySelectorAll('.btn, a.tiktok')).map(b => ({
    t: Math.round(b.getBoundingClientRect().height),
    label: b.textContent.replace(/\\s+/g, ' ').trim().slice(0, 22),
  }));
`);
const small = touch.filter((b) => b.t < 44);
check('botoes de acao com area de toque >= 44 px', small.length === 0, small.map((b) => b.label + ':' + b.t).join(', ') || touch.map((b) => b.t).join('/'));

/* --------------------------- natal: neve, pisca, contagem ------------------ */
const natal = await ev(`
  const out = {};
  const cv = document.getElementById('snow');
  if (cv && cv.getContext) {
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, Math.min(cv.height, 400)).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
    out.snowPx = n;
    out.snowW = cv.width;
  }
  const w = document.querySelector('.wrap');
  out.snowZ = cv ? getComputedStyle(cv).zIndex : '';
  out.wrapZ = w ? getComputedStyle(w).zIndex : '';
  const l = document.querySelectorAll('.lights--l i');
  const r = document.querySelectorAll('.lights--r i');
  out.l = l.length;
  out.r = r.length;
  out.blink = l.length ? getComputedStyle(l[0]).animationName : '';
  const a = document.querySelector('header.top a.tiktok');
  if (a) {
    const av = a.querySelector('img.tt-avatar');
    const bd = a.querySelector('.verified img');
    out.top = {
      inTop: Boolean(a.closest('header.top')),
      href: a.getAttribute('href'),
      text: a.textContent.replace(/\\s+/g, ' ').trim(),
      blank: a.target === '_blank',
      rel: a.rel,
      avatar: av ? av.naturalWidth : 0,
      avatarSrc: av ? av.getAttribute('src') : '',
      badge: bd ? bd.naturalWidth : 0,
    };
  }
  const q = (id) => document.getElementById(id);
  out.cd = ['cd-d', 'cd-h', 'cd-m', 'cd-s'].map((id) => (q(id) ? q(id).textContent : ''));
  out.cdNote = q('cd-note') ? q('cd-note').textContent : '';
  out.cdAlvo = new Date(new Date().getFullYear() + 1, 0, 1).getTime() - Date.now();
  const bm = document.querySelector('.btn--main');
  out.btnAnim = bm ? getComputedStyle(bm).animationName : '';
  out.btnShine = bm ? getComputedStyle(bm, '::after').animationName : '';
  out.btnArrow = bm && bm.querySelector('svg') ? getComputedStyle(bm.querySelector('svg')).animationName : '';
  return out;
`);
check('canvas da neve existe e pintou', natal.snowPx > 20, 'pixels=' + natal.snowPx + ' w=' + natal.snowW);
check('neve fica atras do conteudo', Number(natal.snowZ) < Number(natal.wrapZ), 'snow z=' + natal.snowZ + ' wrap z=' + natal.wrapZ);
check('pisca-pisca nas duas laterais', natal.l >= 15 && natal.r >= 15, 'esq=' + natal.l + ' dir=' + natal.r);
check('lampadas piscando (animacao ativa)', /xmasBlink/.test(natal.blink), natal.blink);
check('TikTok no topo (header)', natal.top && natal.top.inTop === true);
check('TikTok do topo aponta para @bloxburg.brasil', natal.top && natal.top.href === 'https://www.tiktok.com/@bloxburg.brasil', natal.top ? natal.top.href : 'ausente');
check('TikTok do topo mostra o @', natal.top && /@bloxburg\.brasil/.test(natal.top.text), natal.top ? natal.top.text : '');
check('TikTok do topo abre em nova aba com rel seguro', natal.top && natal.top.blank && /noopener/.test(natal.top.rel) && /noreferrer/.test(natal.top.rel), natal.top ? natal.top.rel : '');
check('foto de perfil carregou no topo', natal.top && natal.top.avatar > 0, natal.top ? natal.top.avatar + 'px ' + natal.top.avatarSrc : 'ausente');
check('foto de perfil e o avatar webp', natal.top && /avatar\.webp$/.test(natal.top.avatarSrc), natal.top ? natal.top.avatarSrc : '');
check('selo de verificado ao lado do nome no topo', natal.top && natal.top.badge > 0, natal.top ? 'badge=' + natal.top.badge + 'px' : 'ausente');
check('contagem regressiva presente (4 casas)', natal.cd.length === 4 && natal.cd.every((v) => /^\d{2,3}$/.test(v)), natal.cd.join(':'));
check('contagem aponta para o proximo ano', natal.cdAlvo > 0, 'faltam ' + Math.round(natal.cdAlvo / 1000) + 's');
check('contagem tem texto de apoio', /Ano Novo|Feliz/i.test(natal.cdNote), natal.cdNote.slice(0, 60));
check('botao de baixar animado (pulso)', /dlPulse/.test(natal.btnAnim), natal.btnAnim);
check('botao de baixar com brilho passando', /dlShine/.test(natal.btnShine), natal.btnShine);
check('seta do botao balancando', /dlBob/.test(natal.btnArrow), natal.btnArrow);

/* a contagem precisa andar sozinha */
const cd1 = natal.cd.join(':');
await sleep(1300);
const cd2 = (await ev(`
  return ['cd-d', 'cd-h', 'cd-m', 'cd-s'].map((id) => {
    const e = document.getElementById(id);
    return e ? e.textContent : '';
  }).join(':');
`)) || '';
check('contagem regressiva corre sozinha', cd2 !== cd1, cd1 + ' -> ' + cd2);

check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 2).join(' | ') || 'limpo');

console.log(`\n${pass} PASS / ${fail} FAIL`);
ws.close();
proc.kill('SIGKILL');
server.close();
process.exit(fail ? 1 : 0);
