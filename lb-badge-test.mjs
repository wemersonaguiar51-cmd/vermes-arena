/*
 * scripts/lb-badge-test.mjs
 *
 * Teste do SELO DO DONO na lista "Melhores jogadores" (placar) da partida
 * hibrida (Chromium real, CDP).
 *
 * O que verifica:
 *   1. com o selo ativo no aparelho, a linha do proprio jogador no placar
 *      (#v2-lb) recebe o selo azul (img.v2-lb-badge, badge-check.png);
 *   2. as linhas dos bots NAO recebem selo;
 *   3. sem o selo ativo, a linha do jogador fica sem selo (o selo nao aparece
 *      so por estar em primeiro no placar);
 *   4. nome publicado como selado pelo ONLINE (VERMES_BADGED_NAMES) recebe
 *      selo mesmo sem o selo local;
 *   5. a imagem carrega de verdade (naturalWidth > 0) e tem 12px;
 *   6. o selo nao cobre nem quebra o painel (fica dentro do #v2-lb-box);
 *   7. zero excecoes no console.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8129;
const DBG = 9365;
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
    `--user-data-dir=/tmp/lb-badge-test-${process.pid}`,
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
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 678, height: 305, deviceScaleFactor: 2, mobile: true },
  sessionId,
);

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

const INJECT = `
  if (!document.querySelector('script[src="./assets/hybrid.js"]')) {
    for (const href of ['./assets/hybrid.css', './assets/hybrid-hud.css']) {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
    }
    const m = document.createElement('script'); m.type = 'module'; m.src = './assets/hybrid.js'; document.head.appendChild(m);
    const h = document.createElement('script'); h.defer = true; h.src = './assets/hybrid-hud.js'; document.head.appendChild(h);
  }
  return true;
`;

/* ------------------------------------------------------------------ */
/* 0. arranque                                                         */
/* ------------------------------------------------------------------ */
await send('Page.navigate', { url: `http://${HOST}:${PORT}/site/index.html` }, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'load');
await ev(INJECT);
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID && globalThis.VERMES_BRIDGE)'), 20000, 'bridge');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID_HUD)'), 20000, 'hud');

await ev(`
  localStorage.setItem('va.nickname', 'Wemerson');
  localStorage.setItem('va.coins', '0');
  localStorage.setItem('va.best', '0');
  localStorage.setItem('va.records', '[]');
  localStorage.setItem('va.signed', '1');
  localStorage.setItem('va.skin', '3');
  localStorage.setItem('va.effect', 'fogo');
  localStorage.setItem('va.seal.owner', '1');
  delete globalThis.VERMES_BADGED_NAMES;
  return true;
`);
await send('Page.reload', {}, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'reload');
await ev(INJECT);
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID)'), 20000, 'hybrid');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID_HUD)'), 20000, 'hud');
await sleep(200);

check('selo ativo no aparelho', (await ev('return globalThis.VERMES_SEAL && globalThis.VERMES_SEAL.isActive() === true')) === true);

/* ------------------------------------------------------------------ */
/* 1. partida                                                          */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("play-btn").click(); return true;');
await waitFor(async () => await ev('return Boolean(globalThis.__hybrid) && globalThis.__hybrid.state === "playing"'), 20000, 'partida V2');
await sleep(300);

// poe o jogador em 1o no placar (como na captura) e espera o HUD atualizar
await ev('globalThis.__hybrid.player.score = 9999; return true;');
await sleep(500);

const readLb = `
  const rows = Array.from(document.querySelectorAll('#v2-lb .v2-lb-row'));
  return rows.map((li) => {
    const im = li.querySelector('img.v2-lb-badge');
    const nm = li.querySelector('.v2-lb-name');
    const b = li.getBoundingClientRect();
    return {
      name: (nm && nm.textContent) || '',
      text: li.textContent || '',
      badge: Boolean(im),
      src: im ? String(im.getAttribute('src') || '') : '',
      loaded: im ? (im.complete && im.naturalWidth > 0) : false,
      w: im ? Math.round(im.getBoundingClientRect().width) : 0,
      me: li.classList.contains('v2-lb-row--me'),
      left: Math.round(b.left), right: Math.round(b.right),
    };
  });
`;

let rows = await ev(readLb);
const playerRow = rows.find((r) => r.name === 'Wemerson');
const botRows = rows.filter((r) => r.name !== 'Wemerson');

check('placar tem linhas', rows.length >= 3, 'linhas=' + rows.length + ' ' + rows.map((r) => r.name).join(','));
check('jogador em 1o no placar', Boolean(playerRow) && rows[0].name === 'Wemerson', rows.map((r) => r.name).join(','));
check('linha do jogador marcada como "me"', Boolean(playerRow) && playerRow.me === true);
check('linha do jogador tem o SELO no placar', Boolean(playerRow) && playerRow.badge === true, playerRow ? playerRow.src : 'sem linha');
check('selo usa ./assets/badge-check.png', Boolean(playerRow) && /assets\/badge-check\.png$/.test(playerRow.src), playerRow ? playerRow.src : '');
check('imagem do selo carregou', Boolean(playerRow) && playerRow.loaded === true, 'w=' + (playerRow ? playerRow.w : 0));
check('selo com 12px no placar', Boolean(playerRow) && playerRow.w === 12, 'w=' + (playerRow ? playerRow.w : 0));
check('bots NAO ganham selo', botRows.length > 0 && botRows.every((r) => r.badge === false), botRows.map((r) => r.name + ':' + (r.badge ? 'S' : '-')).join(' '));

const box = await ev(`
  const b = document.getElementById('v2-lb-box').getBoundingClientRect();
  return { l: b.left, r: b.right, t: b.top, b: b.bottom };
`);
check('selo fica dentro do painel (nao vaza)', rows.every((r) => r.left >= box.l - 1 && r.right <= box.r + 1), 'box=' + Math.round(box.l) + '..' + Math.round(box.r));

/* ------------------------------------------------------------------ */
/* 2. selo desligado: o placar nao mostra selo                         */
/* ------------------------------------------------------------------ */
await ev('globalThis.VERMES_SEAL.deactivate(); await globalThis.VERMES_PROFILE.refreshOwner(); return true;');
await sleep(500);
rows = await ev(readLb);
check('sem selo ativo o jogador nao tem selo no placar',
  rows.find((r) => r.name === 'Wemerson').badge === false,
  JSON.stringify(rows.map((r) => r.name + ':' + (r.badge ? 'S' : '-'))));

/* ------------------------------------------------------------------ */
/* 3. nome publicado pelo ONLINE como selado recebe selo               */
/* ------------------------------------------------------------------ */
const botName = await ev(`
  const bots = globalThis.__hybrid.arena.snakes.filter((s) => !s.isPlayer && !s.remote);
  const b = bots.find((x) => x.name === 'Cheeta') || bots[0];
  if (b) b.score = 8000;
  globalThis.VERMES_BADGED_NAMES = b ? [String(b.name).toLowerCase()] : [];
  return b ? String(b.name) : '';
`);
await sleep(500);
rows = await ev(readLb);
const cheeta = rows.find((r) => r.name === botName);
check('nome selado pelo ONLINE ganha selo', Boolean(cheeta) && cheeta.badge === true, botName + ' -> ' + (cheeta ? 'badge=' + cheeta.badge : 'sem linha'));
check('  e o jogador (sem selo local) continua sem', rows.find((r) => r.name === 'Wemerson').badge === false);

/* ------------------------------------------------------------------ */
/* 4. selo religado: volta para a linha do jogador                     */
/* ------------------------------------------------------------------ */
await ev('globalThis.VERMES_BADGED_NAMES = []; localStorage.setItem("va.seal.owner", "1"); await globalThis.VERMES_PROFILE.refreshOwner(); return true;');
await sleep(500);
rows = await ev(readLb);
check('selo religado volta para a linha do jogador', rows.find((r) => r.name === 'Wemerson').badge === true);
check('  e o bot nao selado fica sem selo', rows.filter((r) => r.name !== 'Wemerson').every((r) => r.badge === false));

/* ------------------------------------------------------------------ */
/* 5. o selo nao atrapalha o painel (X fecha / TOP reabre)             */
/* ------------------------------------------------------------------ */
await ev('document.getElementById("v2-lb-close").click(); return true;');
await sleep(150);
const closed = await ev('return document.getElementById("v2-lb-box").hidden === true');
await ev('document.getElementById("v2-lb-open").click(); return true;');
await sleep(150);
const reopened = await ev('return document.getElementById("v2-lb-box").hidden === false');
check('X fecha o placar e TOP reabre (com selo)', closed === true && reopened === true);

/* ------------------------------------------------------------------ */
/* 6. volta ao lobby e erros                                           */
/* ------------------------------------------------------------------ */
await ev('globalThis.__hybrid.toMenu(); return true;');
await sleep(250);
check('volta ao lobby', (await ev('return globalThis.__hybrid.state')) === 'menu');
await sleep(200);
check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 3).join(' | ') || 'limpo');

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');

try { chrome.kill(); } catch {}
server.close();
process.exit(fail ? 1 : 0);
