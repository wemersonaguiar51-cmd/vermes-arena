/**
 * hud-ui-test.mjs
 *
 * Teste do HUD da partida em Chromium real (CDP): placar pequeno, botao X
 * para fechar, chip TOP para reabrir e missao minuscula em cor quente no topo.
 *
 * Uso: node scripts/hud-ui-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8137;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${label}${extra ? '  [' + extra + ']' : ''}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${extra ? '  [' + extra + ']' : ''}`);
  }
}

const server = createServer(async (req, res) => {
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
await new Promise((r) => server.listen(PORT, HOST, r));

const proc = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/hud-ui-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitJson(url, ms = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(200);
  }
  throw new Error('timeout ' + url);
}

const list = await waitJson(`http://${HOST}:${DBG}/json/list`);
const target = list.find((t) => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});

let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(m.error.message));
    else resolve(m.result);
  }
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function ev(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error(String(r.exceptionDetails.text) + ' ' + String(r.exceptionDetails.exception?.description || ''));
  }
  return r.result.value;
}

async function waitFor(expression, ms = 20000, label = 'condicao') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (await ev(expression)) return true;
    } catch {}
    await sleep(150);
  }
  throw new Error('timeout esperando ' + label);
}

await send('Runtime.enable');
await send('Page.enable');

async function setViewport(w, h) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: w,
    height: h,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await sleep(120);
}

const SETUP = `(() => {
  const hud = document.getElementById('hud');
  hud.hidden = false;
  const ul = document.getElementById('lb-list');
  ul.replaceChildren();
  const rows = [['Vermelhinho',178],['MinhocaReal',162],['ComilaoX',157],['Cheeta',141],['NinjaVerde',139],['Broa',113],['DonaDoces',102],['PemainBR',99],['DoceLoko',99],['ZeComilao',96]];
  for (const [n, s] of rows) {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = n;
    const b = document.createElement('span'); b.className = 'pts'; b.textContent = String(s);
    li.append(a, b); ul.appendChild(li);
  }
  document.getElementById('quest-name').textContent = 'Coma 80 guloseimas';
  document.getElementById('quest-num').textContent = '12/80 (missao 1)';
  document.getElementById('quest-bar').style.width = '15%';
  return true;
})()`;

const MEASURE = `(() => {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  const lb = document.getElementById('leaderboard');
  const q = document.getElementById('quest');
  const rows = [...document.querySelectorAll('#lb-list li')].filter((li) => getComputedStyle(li).display !== 'none');
  const qn = document.getElementById('quest-name');
  const chipEl = document.getElementById('lb-reopen');
  const lbBox = r(lb), qBox = r(q);
  const overlap = lbBox.x < qBox.x + qBox.w && qBox.x < lbBox.x + lbBox.w && lbBox.y < qBox.y + qBox.h && qBox.y < lbBox.y + lbBox.h;
  return {
    vw: innerWidth, vh: innerHeight,
    lb: lbBox, q: qBox,
    rows: rows.length,
    lbPct: Math.round((lbBox.h / innerHeight) * 100),
    overlap,
    questBg: getComputedStyle(q).backgroundImage.replace(/\\s+/g, ' ').slice(0, 60),
    questColor: getComputedStyle(qn).color,
    closeBtn: Boolean(document.getElementById('lb-close')),
    chip: Boolean(chipEl),
    collapsed: document.getElementById('hud').classList.contains('lb-collapsed'),
    lbHidden: getComputedStyle(lb).display === 'none',
    chipShown: chipEl ? getComputedStyle(chipEl).display !== 'none' : false,
  };
})()`;

await setViewport(678, 305);
await send('Page.navigate', { url: `http://${HOST}:${PORT}/` });
await waitFor(`Boolean(document.getElementById('lb-close'))`, 25000, 'botao X do placar');

console.log('\n[1] Placar e missao em 3 viewports');
for (const [w, h] of [
  [678, 305],
  [904, 406],
  [393, 851],
]) {
  await setViewport(w, h);
  await ev(`document.getElementById('hud').classList.remove('lb-collapsed')`);
  await ev(SETUP);
  await sleep(160);
  const m = await ev(MEASURE);

  check(`${w}x${h}: placar com 4 linhas visiveis`, m.rows === 4, `linhas=${m.rows}`);
  check(`${w}x${h}: placar pequeno (<= 30% da altura)`, m.lbPct <= 30, `${m.lb.w}x${m.lb.h} (${m.lbPct}%)`);
  const questTop = w < 500 ? m.q.y <= m.lb.y + m.lb.h + 18 : m.q.y <= 24;
  check(`${w}x${h}: missao no topo`, questTop, `y=${m.q.y} ${m.q.w}x${m.q.h}`);
  check(`${w}x${h}: missao e placar nao se sobrepoem`, m.overlap === false, JSON.stringify({ lb: m.lb, q: m.q }));
  check(`${w}x${h}: missao em cor quente (laranja)`, /255,\s*1?[6-9][0-9],\s*1?[0-9][0-9]|255,\s*217,\s*161|255,\s*190,\s*107/.test(m.questColor), m.questColor);
  check(`${w}x${h}: botao X e chip existem`, m.closeBtn && m.chip);
}

console.log('\n[2] Fechar e reabrir o placar');
await setViewport(678, 305);
await ev(`document.getElementById('hud').classList.remove('lb-collapsed')`);
await ev(SETUP);
await ev(`(() => { document.getElementById('lb-close').click(); return true; })()`);
await sleep(160);
let m = await ev(MEASURE);
check('clicar no X esconde o placar', m.lbHidden === true && m.collapsed === true);
check('chip TOP aparece quando o placar esta fechado', m.chipShown === true);
check('missao continua visivel com o placar fechado', m.q.w > 0 && m.q.h > 0, `${m.q.w}x${m.q.h}`);

await ev(`(() => { document.getElementById('lb-reopen').click(); return true; })()`);
await sleep(160);
m = await ev(MEASURE);
check('clicar no chip reabre o placar', m.lbHidden === false && m.collapsed === false);
check('chip TOP some quando o placar esta aberto', m.chipShown === false);

console.log('\n[3] Estado persiste depois de recarregar');
await ev(`(() => { document.getElementById('lb-close').click(); return true; })()`);
await sleep(120);
await send('Page.reload');
await waitFor(`Boolean(document.getElementById('lb-close'))`, 25000, 'reboot apos reload');
const persisted = await ev(`(() => ({
  collapsed: document.getElementById('hud').classList.contains('lb-collapsed'),
  stored: localStorage.getItem('vermes.hud.lb.v1'),
}))()`);
check('placar continua fechado apos recarregar', persisted.collapsed === true && persisted.stored === '1');
await ev(`(() => { document.getElementById('lb-reopen').click(); return true; })()`);

console.log('\n[4] Nada do jogo foi quebrado');
const sane = await ev(`(() => ({
  play: Boolean(document.getElementById('play-btn')),
  online: document.querySelectorAll('[data-sheet="online"]').length,
  chat: Boolean(document.getElementById('chat-global-btn')),
  modes: ['magnet','multi','zoom'].every((a) => Boolean(document.querySelector('[data-ability="' + a + '"]'))),
  boost: Boolean(document.getElementById('boost-btn')),
  pause: Boolean(document.getElementById('pause-btn')),
  quest: Boolean(document.getElementById('quest')),
  coins: Boolean(document.getElementById('coins-value')),
}))()`);
check('botao jogar, ONLINE, CHAT GLOBAL, habilidades, turbo e pausa intactos',
  sane.play && sane.online === 1 && sane.chat && sane.modes && sane.boost && sane.pause && sane.quest && sane.coins,
  JSON.stringify(sane));

console.log('\n[5] Menu do selo (botao flutuante + ativar em 1 toque)');

await ev(`(() => {
  localStorage.setItem('va.nickname', 'DonoTeste');
  localStorage.setItem('va.signed', '1');
  localStorage.removeItem('va.seal.owner');
  localStorage.setItem('va.adm.remember', '1');
  localStorage.setItem('va.email', 'dono@teste.com');
  localStorage.setItem('va.owner', '213031d9e56d7a822f767eb1bdd76984bb2b6762ff3b3a65e530f94b3c296c26');
  return true;
})()`);
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const of = globalThis.fetch; globalThis.fetch = function (u, o) { if (String(u).indexOf('supabase.co') >= 0) return Promise.reject(new Error('offline')); return of(u, o); }; })();` });
await send('Page.reload');
await waitFor(`Boolean(document.getElementById('seal-fab'))`, 25000, 'botao do selo');

const fab = await ev(`(() => {
  const b = document.getElementById('seal-fab');
  const cs = getComputedStyle(b);
  const r = b.getBoundingClientRect();
  return {
    exists: Boolean(b), pos: cs.position, w: Math.round(r.width),
    img: Boolean(b.querySelector('img')),
  };
})()`);
check('botao flutuante do selo existe no lobby', fab.exists && fab.pos === 'fixed', JSON.stringify(fab));
check('botao do selo mostra o simbolo (imagem) e tem tamanho de botao', fab.img && fab.w >= 40, `w=${fab.w}`);

await ev(`(() => { document.getElementById('seal-fab').click(); return true; })()`);
await sleep(160);
const panel = await ev(`(() => {
  const p = document.getElementById('seal-panel');
  const row = document.getElementById('seal-pw-row');
  return {
    open: Boolean(p) && p.hidden === false,
    go: Boolean(document.getElementById('seal-go')),
    pwRowHidden: row ? row.hidden : null,
  };
})()`);
check('tocar no botao abre o painel do selo', panel.open === true);
check('painel tem o botao Ativar selo', panel.go === true);
check('com a senha do ADM ja lembrada o painel ativa em 1 toque (sem pedir senha)', panel.pwRowHidden === true);

await ev(`(() => { const p = document.getElementById('seal-pw'); p.value = '4103'; return true; })()`);
await ev(`(() => { document.getElementById('seal-go').click(); return true; })()`);
await sleep(220);
const on = await ev(`(() => ({
  dbgStatus: (document.getElementById('seal-status') || {}).textContent || '',
  dbgEmail: localStorage.getItem('va.email'),
  dbgOwner: localStorage.getItem('va.owner'),
  dbgIdent: Boolean(globalThis.VERMES_SEAL && typeof globalThis.VERMES_SEAL.identity === 'function'),
  dbgSeal: globalThis.VERMES_SEAL && globalThis.VERMES_SEAL.debug ? JSON.stringify(globalThis.VERMES_SEAL.debug()) : 'n/a',
  dbgPw: (document.getElementById('seal-pw') || {}).value,
  stored: localStorage.getItem('va.seal.owner'),
  active: Boolean(globalThis.VERMES_SEAL && globalThis.VERMES_SEAL.isActive()),
  profile: Boolean(globalThis.VERMES_PROFILE && globalThis.VERMES_PROFILE.isOwnerLocal()),
  badgeHidden: document.getElementById('home-badge') ? document.getElementById('home-badge').hidden : null,
}))()`);
check('um toque ativa o selo e salva no aparelho', on.stored === '1' && on.active === true, JSON.stringify(on));
check('o perfil passa a se declarar dono (selo no nome)', on.profile === true);
check('selo do perfil fica visivel', on.badgeHidden === false, String(on.badgeHidden));

await send('Page.reload');
await waitFor(`Boolean(globalThis.VERMES_SEAL)`, 25000, 'selo apos reload');
const kept = await ev(`(() => ({ active: globalThis.VERMES_SEAL.isActive(), stored: localStorage.getItem('va.seal.owner') }))()`);
check('selo continua ativo depois de recarregar (fica salvo)', kept.active === true && kept.stored === '1');

console.log('\n[6] Selo ao lado do nome na arena');
await ev(`(() => { document.getElementById('play-btn').click(); return true; })()`);

// No HIBRIDO a partida roda no motor/renderizador da V2 (o jogo antigo nao
// cria mais a arena dele). O selo ai e desenhado pelo renderizador da V2,
// alimentado por __v2BadgeImg + VERMES_SEAL. No modo antigo, era a camada
// #seal-overlay. Os dois caminhos sao verificados.
const isHybrid = await ev(`(() => Boolean(globalThis.VERMES_HYBRID))()`);

if (isHybrid) {
  await waitFor(`Boolean(globalThis.__hybrid) && globalThis.__hybrid.state === 'playing'`, 15000, 'partida V2');
  await sleep(500);
  const v2 = await ev(`(() => {
    const a = globalThis.__hybrid;
    const v = a.view || {};
    return {
      showBadge: v.showBadge === true,
      hasImg: Boolean(v.badge),
      imgOk: Boolean(v.badge && v.badge.complete && v.badge.naturalWidth > 0),
      arenaAntiga: Boolean(globalThis.VERMES_BRIDGE.arena && globalThis.VERMES_BRIDGE.arena()),
    };
  })()`);
  check('na partida da V2 o selo entra na view do renderizador', v2.showBadge === true && v2.hasImg === true, JSON.stringify(v2));
  check('imagem do selo carregada no renderizador', v2.imgOk === true);
  check('jogo antigo nao criou arena durante a partida hibrida', v2.arenaAntiga === false);
} else {
  await waitFor(`Boolean(document.getElementById('seal-overlay'))`, 15000, 'camada do selo na arena');
  await sleep(400);
  const ov = await ev(`(() => {
    const c = document.getElementById('seal-overlay');
    const g = document.getElementById('game');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return {
      sameSize: g ? c.width === g.width && c.height === g.height : false,
      pe: getComputedStyle(c).pointerEvents,
      painted: n,
    };
  })()`);
  check('na partida existe a camada do selo sobre o jogo', ov.sameSize === true);
  check('camada nao bloqueia o toque no jogo', ov.pe === 'none', ov.pe);
  check('selo desenhado ao lado do nome na arena', ov.painted > 20, `pixels=${ov.painted}`);
}

await ev(`globalThis.VERMES_SEAL.deactivate()`);
await sleep(120);
const off = await ev(`(() => ({ active: globalThis.VERMES_SEAL.isActive(), stored: localStorage.getItem('va.seal.owner') }))()`);
check('remover desliga o selo e apaga o salvamento', off.active === false && off.stored === null);

console.log(`\nHUD: ${pass} PASS, ${fail} FAIL`);
proc.kill();
server.close();
process.exit(fail ? 1 : 0);
