/*
 * scripts/apk-audit.mjs
 *
 * Auditoria do PACOTE (nao do disco): extrai `assets/public` de um APK para
 * uma pasta temporaria, serve por HTTP e roda o jogo no Chromium real.
 *
 * A rede e interceptada no proprio navegador (fetch/WebSocket simulados),
 * entao a auditoria nao depende de internet nem toca no Supabase de verdade.
 *
 * Uso:
 *   node scripts/apk-audit.mjs v2-test.apk
 */

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const APK = path.resolve(ROOT, process.argv[2] || 'v2-test.apk');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8117;
const DBG = 9351;
const CHROME =
  process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------- extracao do APK ------------------------------- */

const TMP = path.join(os.tmpdir(), 'apk-audit-' + process.pid);
await mkdir(TMP, { recursive: true });

execFileSync('python3', [
  '-c',
  `
import zipfile, sys, os
z = zipfile.ZipFile(sys.argv[1])
dst = sys.argv[2]
for n in z.namelist():
    if not n.startswith('assets/public/'):
        continue
    rel = n[len('assets/public/'):]
    if not rel or rel.endswith('/'):
        continue
    out = os.path.join(dst, rel)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'wb') as f:
        f.write(z.read(n))
print('extraidos')
`,
  APK,
  TMP,
]);

async function walk(dir, base = dir, acc = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, acc);
    else acc.push(path.relative(base, full));
  }
  return acc;
}
const extracted = await walk(TMP);
console.log('APK auditado: ' + path.basename(APK));
console.log('arquivos extraidos de assets/public: ' + extracted.length + '\n');

/* ------------------------------ servidor -------------------------------- */

const server = createServer(async (req, res) => {
  let uri = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (uri.endsWith('/')) uri += 'index.html';
  const file = path.join(TMP, uri);
  if (!file.startsWith(TMP)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(PORT, HOST, r));

/* ------------------------------ chromium -------------------------------- */

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/apk-audit-chrome-${process.pid}`,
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
const failedReq = [];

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
  if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
    failedReq.push(m.params.response.status + ' ' + m.params.response.url);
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
await send('Network.enable', {}, sessionId);
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 678, height: 305, deviceScaleFactor: 2, mobile: true },
  sessionId,
);

/* Rede interceptada: o auditor nao depende de internet. */
const NET_STUB = `
  (function () {
    var realFetch = globalThis.fetch ? globalThis.fetch.bind(globalThis) : null;
    globalThis.fetch = function (url, opts) {
      var u = String(url || '');
      if (u.indexOf('127.0.0.1') >= 0 || u.indexOf('localhost') >= 0) {
        return realFetch ? realFetch(url, opts) : Promise.reject(new Error('sem fetch'));
      }
      var body = '[]';
      if (u.indexOf('/auth/v1/signup') >= 0 || u.indexOf('/auth/v1/token') >= 0) {
        body = JSON.stringify({
          access_token: 'stub-token', refresh_token: 'stub-refresh',
          expires_in: 3600, user: { id: 'stub-uid-0001', email: null },
        });
      } else if (u.indexOf('/auth/v1/user') >= 0) {
        body = JSON.stringify({ id: 'stub-uid-0001', email: null });
      } else if (u.indexOf('owner_email_hash') >= 0) {
        body = 'null';
      }
      return Promise.resolve(new Response(body, {
        status: 200, headers: { 'content-type': 'application/json' },
      }));
    };
    globalThis.WebSocket = function (url) {
      this.url = url;
      this.readyState = 1;
      this.onopen = null; this.onclose = null; this.onerror = null; this.onmessage = null;
      this.addEventListener = function () {};
      this.removeEventListener = function () {};
      this.send = function () {};
      this.close = function () { this.readyState = 3; };
    };
    globalThis.WebSocket.OPEN = 1;
  })();
`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: NET_STUB }, sessionId);

await send('Page.navigate', { url: `http://${HOST}:${PORT}/` }, sessionId);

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

  /* ---------------- 1. arranque e motor novo ---------------- */
  const boot = await ev(`
    return {
      app: typeof globalThis.__v2 === 'object',
      arenaAntesDoJogo: globalThis.__v2.arena,
      api: ['start', 'onlineHost', 'onlineJoin', 'toMenu', 'pause']
        .filter((k) => typeof globalThis.__v2[k] === 'function'),
    };
  `);
  check('pagina do PACOTE carrega e expoe o app', boot.app === true);
  check(
    'motor novo expoe a API do jogo (start/onlineHost/onlineJoin/toMenu/pause)',
    boot.api.length === 5,
    boot.api.join(','),
  );
  check('arena ainda nao existe antes de jogar (motor sob demanda)', boot.arenaAntesDoJogo === null);

  const cfg = await ev(`
    const c = globalThis.VERMES_ONLINE_CONFIG || {};
    return {
      url: String(c.url || ''),
      hasKey: Boolean(c.anonKey),
      client: Boolean(globalThis.VermesOnline && globalThis.VermesOnline.client),
      hasCreate: Boolean(globalThis.VermesOnline && typeof globalThis.VermesOnline.client.createRoom === 'function'),
      hasJoin: Boolean(globalThis.VermesOnline && typeof globalThis.VermesOnline.client.joinRoom === 'function'),
    };
  `);
  check('config do Supabase presente no pacote', cfg.url.indexOf('supabase.co') >= 0, cfg.url.slice(0, 44));
  check('chave publica presente (nao vazia)', cfg.hasKey === true);
  check('cliente Supabase real carregado', cfg.client === true && cfg.hasCreate && cfg.hasJoin);

  /* ---------------- 2. menu, skins ---------------- */
  check(
    'menu visivel no inicio',
    (await ev('return !document.getElementById("home").classList.contains("v2-hidden")')) === true,
  );
  check('16 skins no menu', (await ev('return document.querySelectorAll(".v2-skin").length')) === 16);
  const cat = await ev(`
    const ef = Object.keys(globalThis.__v2Effects || {});
    const fc = Object.keys(globalThis.__v2Faces || {});
    return {
      faces: fc.length,
      effects: ef.filter((k) => k !== '').length,
      comSemEfeito: ef.length,
      skins: (globalThis.__v2Skins || []).length,
      nomesEfeito: ef.filter((k) => k !== '').join(','),
    };
  `);
  check('6 rostos no catalogo', cat.faces === 6, 'n=' + cat.faces);
  check('11 efeitos especiais (+ sem efeito)', cat.effects === 11 && cat.comSemEfeito === 12, cat.effects + ' efeitos, ' + cat.comSemEfeito + ' chaves');
  check('16 skins no catalogo do renderizador', cat.skins === 16, 'n=' + cat.skins);
  check(
    'efeitos sao os mesmos do jogo antigo',
    cat.nomesEfeito === 'fogo,gelo,agua,luz,ouro,plasma,arcoiris,colorido,sombra,trovao,veneno',
    cat.nomesEfeito,
  );

  await ev('document.querySelectorAll(".v2-skin")[3].click(); return true;');
  check(
    'skin escolhida persiste em va.skin',
    (await ev('return localStorage.getItem("va.skin")')) === '3',
  );

  /* ---------------- 3. solo ---------------- */
  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(220);

  const solo = await ev(`
    return {
      state: __v2.state,
      snakes: __v2.arena.snakes.length,
      food: __v2.arena.food.length,
      menuHidden: document.getElementById("home").classList.contains("v2-hidden"),
      skin: __v2.player.skin,
      x: __v2.player.x,
      sweep: typeof __v2.arena.collide === 'function' && typeof __v2.arena.buildGrids === 'function',
      bots: __v2.bots.length,
    };
  `);
  check('Jogar inicia a partida solo', solo.state === 'playing', 'state=' + solo.state);
  check('15 vermes (jogador + 14 bots)', solo.snakes === 15, 'n=' + solo.snakes);
  check('700 comidas na arena', solo.food === 700, 'n=' + solo.food);
  check('colisao por varredura ativa na arena', solo.sweep === true);
  check('menu fecha ao jogar', solo.menuHidden === true);
  check('skin do jogador vai para o jogo', solo.skin === 3, 'skin=' + solo.skin);

  await sleep(320);
  const x2 = await ev('return __v2.player.x;');
  check('jogador se move', Math.abs(x2 - solo.x) > 20, 'dx=' + (x2 - solo.x).toFixed(1));

  const painted = await ev(`
    const c = document.getElementById("v2-game");
    const ctx = c.getContext("2d");
    const img = ctx.getImageData(0, 0, c.width, c.height).data;
    const uniq = new Set();
    let notBg = 0, alpha0 = 0;
    for (let i = 0; i < img.length; i += 4) {
      const r = img[i], g = img[i+1], b = img[i+2], a = img[i+3];
      uniq.add(r + "," + g + "," + b);
      if (a === 0) alpha0 += 1;
      if (Math.abs(r - 18) + Math.abs(g - 48) + Math.abs(b - 94) > 24) notBg += 1;
    }
    return { w: c.width, h: c.height, colors: uniq.size, notBg, alpha0 };
  `);
  check('canvas dimensionado', painted.w > 600 && painted.h > 200, painted.w + 'x' + painted.h);
  check(
    'canvas pintado (nao tela vazia)',
    painted.colors >= 3 && painted.notBg > 500 && painted.alpha0 === 0,
    'cores=' + painted.colors + ' notBg=' + painted.notBg + ' alpha0=' + painted.alpha0,
  );

  /* ---------------- 4. HUD compacto e habilidades ---------------- */
  const hud = await ev(`
    const q = (s) => document.querySelector(s);
    const box = document.getElementById("v2-lb-box");
    return {
      hud: Boolean(q(".v2-hud")),
      abilities: document.querySelectorAll(".v2-abil").length,
      lbClose: Boolean(document.getElementById("v2-lb-close")),
      lbOpen: Boolean(document.getElementById("v2-lb-open")),
      quest: Boolean(document.getElementById("v2-quest-chip")),
      score: Boolean(q(".v2-chip")),
      missao: (document.querySelector(".v2-quest-name") || {}).textContent || "",
      placarLinhas: document.querySelectorAll("#v2-lb .v2-lb-row").length,
      boxVisivel: box ? !box.classList.contains("v2-hidden") : null,
    };
  `);
  check('HUD presente', hud.hud === true);
  check('3 botoes de habilidade', hud.abilities === 3, 'n=' + hud.abilities);
  check('placar com botao X', hud.lbClose === true && hud.boxVisivel === true);
  check('placar preenchido com jogadores', hud.placarLinhas >= 1, 'linhas=' + hud.placarLinhas);
  check('chip de pontuacao presente', hud.score === true);
  check('chip de missao presente', hud.quest === true, hud.missao);

  const lbClosed = await ev(`
    document.getElementById("v2-lb-close").click();
    const b = document.getElementById("v2-lb-box");
    const t = document.getElementById("v2-lb-open");
    return { boxHidden: b.hidden === true, topVisivel: t.hidden === false };
  `);
  check('X fecha o placar e mostra o chip TOP', lbClosed.boxHidden === true && lbClosed.topVisivel === true, JSON.stringify(lbClosed));

  const lbReopen = await ev(`
    document.getElementById("v2-lb-open").click();
    const b = document.getElementById("v2-lb-box");
    const t = document.getElementById("v2-lb-open");
    return { boxHidden: b.hidden === true, topHidden: t.hidden === true };
  `);
  check('chip TOP reabre o placar', lbReopen.boxHidden === false && lbReopen.topHidden === true, JSON.stringify(lbReopen));

  /* ---------------- 5. morte, GAME OVER, reinicio, menu --------------- */
  await ev('__v2.player.kill("teste"); return true;');
  await sleep(300);

  const dead = await ev(`
    const card = document.querySelector(".v2-card--over");
    const ov = card ? card.closest(".v2-overlay") : null;
    const vis = ov && !ov.classList.contains("v2-hidden");
    const btns = [...(ov ? ov.querySelectorAll("button") : [])].map((b) => b.textContent.trim());
    const st = __v2.state;
    const r = card ? card.getBoundingClientRect() : null;
    return {
      vis: Boolean(vis), btns, state: st,
      titulo: (document.querySelector(".v2-title--over") || {}).textContent || "",
      w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0,
    };
  `);
  check('GAME OVER aparece depois da morte', dead.vis === true && dead.titulo === 'GAME OVER', 'state=' + dead.state + ' titulo=' + dead.titulo);
  check(
    'GAME OVER tem reiniciar e voltar ao menu',
    dead.btns.some((t) => /novamente/i.test(t)) && dead.btns.some((t) => /inicio|menu/i.test(t)),
    dead.btns.join(' | '),
  );
  check('card do GAME OVER cabe na tela', dead.w > 100 && dead.w <= 678 && dead.h > 40, dead.w + 'x' + dead.h);

  await ev('document.getElementById("v2-again-btn").click(); return true;');
  await sleep(320);
  const after = await ev('return { state: __v2.state, alive: __v2.player.alive, food: __v2.arena.food.length, snakes: __v2.arena.snakes.length };');
  check('Jogar novamente reinicia a partida', after.state === 'playing' && after.alive === true, JSON.stringify(after));

  await ev('__v2.player.kill("teste2"); return true;');
  await sleep(300);
  await ev('document.getElementById("v2-menu-btn").click(); return true;');
  await sleep(320);
  const back = await ev(`
    return {
      state: __v2.state,
      menu: !document.getElementById("home").classList.contains("v2-hidden"),
      hudHidden: document.querySelector(".v2-hud").classList.contains("v2-hidden"),
    };
  `);
  check('Voltar ao inicio retorna ao lobby', back.state === 'menu' && back.menu === true, JSON.stringify(back));

  /* ---------------- 6. botoes de paridade presentes ------------------- */
  const par = await ev(`
    return {
      chat: Boolean(document.getElementById("chat-global-btn")),
      adm: Boolean(document.getElementById("adm-home-btn")),
      seal: Boolean(document.getElementById("seal-fab") || document.querySelector(".seal-fab, #seal-menu-btn")),
      google: Boolean(document.getElementById("google-btn")),
      sheet: Boolean(document.getElementById("v2-sheet")),
    };
  `);
  check('botao do chat global presente', par.chat === true);
  check('botao ADM presente', par.adm === true);
  check('botao do selo presente', par.seal === true);
  check('caixa Google presente', par.google === true);
  check('sheet (contrato dos modulos reais) presente', par.sheet === true);

  /* ---------------- 7. online: aciona o cliente real ---------------- */
  const online = await ev(`
    return {
      fn: typeof __v2.onlineHost === 'function',
      joinFn: typeof __v2.onlineJoin === 'function',
      leaveFn: typeof __v2.onlineLeave === 'function',
    };
  `);
  check('app expoe onlineHost/onlineJoin/onlineLeave', online.fn && online.joinFn && online.leaveFn);

  const no404 = failedReq.filter((r) => r.startsWith('404') && !/favicon/.test(r));
  check('sem erros/excecoes no console', errors.length === 0, errors.slice(0, 2).join(' | '));
  check('nenhuma requisicao 404 no pacote (assets resolvem)', no404.length === 0, no404.slice(0, 4).join(' | '));
} catch (e) {
  fail += 1;
  console.log('FAIL  execucao: ' + e.message);
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
if (errors.length) console.log('erros capturados:\n  ' + errors.slice(0, 6).join('\n  '));
if (failedReq.length) console.log('requisicoes com erro:\n  ' + failedReq.slice(0, 6).join('\n  '));

try {
  ws.close();
} catch (e) {}
chrome.kill('SIGKILL');
server.close();
process.exit(fail ? 1 : 0);
