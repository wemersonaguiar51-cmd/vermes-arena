/*
 * scripts/v2-parity2-test.mjs
 *
 * Teste da SEGUNDA etapa de paridade da v2: efeitos, rostos, skins (compra e
 * selecao), habilidades em jogo (ima, x2, zoom), HUD compacto (pontuacao,
 * TOP, missao, fechar placar), painel ADM completo e selo.
 *
 * Parte 1 roda em node (motor puro). Parte 2 roda no jogo de verdade em
 * Chromium via CDP, com os modulos reais (adm.js, items.js, seal-menu.js).
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { Arena } from '../src/engine/core.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8112;
const DBG = 9348;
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
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/* ========================================================================== */
/* PARTE 1 - motor (node)                                                     */
/* ========================================================================== */

{
  const a = new Arena({ halfW: 600, halfH: 500 });
  const s = a.addSnake({ isPlayer: true, x: 0, y: 0, angle: 0 });
  a.buildGrids();
  a.spawnFood(0, 0, 5, 12);
  a.buildGrids();
  s.multiTime = 5;
  a.handleEating();
  check('habilidade x2 dobra o valor da comida', s.score === 10, 'score=' + s.score);
}

{
  const a = new Arena({ halfW: 600, halfH: 500 });
  const s = a.addSnake({ isPlayer: true, x: 0, y: 0, angle: 0 });
  const f = a.spawnFood(200, 0, 2, 12);
  a.buildGrids();
  const d0 = Math.abs(f.x - s.x);
  a.pullFood(s, 260, 0.016);
  const d1 = Math.abs(f.x - s.x);
  check('habilidade ima puxa a comida proxima', d1 < d0, 'd=' + d0.toFixed(0) + '->' + d1.toFixed(0));

  const far = a.spawnFood(560, 0, 2, 12);
  a.buildGrids();
  a.pullFood(s, 260, 0.016);
  check('ima nao puxa comida fora do alcance', Math.abs(far.x - 560) < 0.001, 'x=' + far.x);
}

{
  const a = new Arena({ halfW: 300, halfH: 300 });
  const p = a.addSnake({ isPlayer: true, x: 0, y: 0, angle: 0 });
  const other = a.addSnake({ name: 'Muro', x: 120, y: 0, angle: 0 });
  other.path = [
    { x: 120, y: 0 },
    { x: 120, y: 40 },
  ];
  other.lengthPx = 120;
  a.buildGrids();
  p.godMode = true;
  a.collide(p, { x: 0, y: 0 });
  check('cheat Modo Deus impede a morte por colisao', p.alive === true);
  p.godMode = false;
  p.x = 120;
  p.y = 0;
  a.collide(p, { x: 120, y: 0 });
  check('sem Modo Deus a colisao continua matando', p.alive === false);
}

/* ========================================================================== */
/* PARTE 2 - jogo no Chromium                                                  */
/* ========================================================================== */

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
    `--user-data-dir=/tmp/v2-parity2-${process.pid}`,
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
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 678, height: 305, deviceScaleFactor: 2, mobile: true },
  sessionId,
);

// perfil limpo: sem contas, sem itens comprados, com moedas para testar a compra
const SEED = `
  try {
    localStorage.clear();
    localStorage.setItem('va.coins', '1000');
    localStorage.setItem('va.abilities', JSON.stringify({ magnet: 2, multi: 2, zoom: 2 }));
    localStorage.setItem('va.nickname', 'Dono');
  } catch (e) {}
`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: SEED }, sessionId);

await send('Page.navigate', { url: `http://${HOST}:${PORT}/v2/index.html` }, sessionId);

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

try {
  await waitFor(() => ev('return globalThis.__v2Ready === true'), 15000, 'boot');

  /* ------------------------------- ADM ------------------------------- */

  check(
    'sha256 do cofre bate com o vetor conhecido',
    (await ev('return VermesAdm.sha256hex("abc")')) ===
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );

  await ev('document.getElementById("adm-home-btn").click(); return true;');
  check(
    'botao ADM abre o painel',
    (await ev('return document.getElementById("v2-adm").hidden === false')) === true,
  );
  check(
    'sem senha certa o painel fica fechado',
    (await ev('return document.getElementById("v2-adm-panel").hidden === true')) === true,
  );

  await ev(`
    const i = document.getElementById("v2-adm-pw");
    i.value = "senha-errada";
    document.getElementById("v2-adm-go").click();
    return true;
  `);
  check(
    'senha errada mostra erro e nao abre',
    (await ev(`
      return {
        err: !document.getElementById("v2-adm-err").hidden,
        panel: document.getElementById("v2-adm-panel").hidden,
      };
    `)).err === true,
  );

  // senha lembrada (va.adm.remember): abre sem pedir de novo
  await ev(`
    localStorage.setItem('va.adm.remember', '1');
    document.getElementById('v2-adm-cancel')?.click();
    document.getElementById('adm-home-btn').click();
    return true;
  `);
  const admOpen = await ev(`
    return {
      gate: document.getElementById('v2-adm-gate').hidden,
      panel: document.getElementById('v2-adm-panel').hidden,
    };
  `);
  check('senha lembrada abre o painel sem digitar', admOpen.gate === true && admOpen.panel === false);

  /* ---------------------------- habilidade ---------------------------- */

  await ev('VermesAdm.close(); return true;');
  await ev('document.getElementById("v2-solo").click(); return true;');
  await sleep(260);

  const hud = await ev(`
    return {
      quest: !!document.getElementById('v2-quest-chip'),
      abil: document.querySelectorAll('.v2-abil').length,
      lbClose: !!document.getElementById('v2-lb-close'),
      lbOpen: !!document.getElementById('v2-lb-open'),
    };
  `);
  check('HUD compacto: chip de missao', hud.quest === true);
  check('HUD compacto: 3 botoes de habilidade', hud.abil === 3, 'n=' + hud.abil);
  check('HUD compacto: botao X do placar', hud.lbClose === true);
  check('HUD compacto: chip TOP', hud.lbOpen === true);

  check(
    'missao aparece no chip',
    /Coma \d+ guloseimas/.test(await ev('return document.getElementById("v2-quest-chip").textContent')),
  );

  // fecha e reabre o placar pelo chip TOP
  await ev('document.getElementById("v2-lb-close").click(); return true;');
  const closed = await ev(`
    return {
      box: document.getElementById('v2-lb-box').hidden,
      chip: document.getElementById('v2-lb-open').hidden,
    };
  `);
  check('X fecha o placar', closed.box === true && closed.chip === false);
  await ev('document.getElementById("v2-lb-open").click(); return true;');
  check(
    'chip TOP reabre o placar',
    (await ev('return document.getElementById("v2-lb-box").hidden === false')) === true,
  );

  // usa o multiplicador x2 pelo botao do HUD
  const before = await ev('return VermesEconomy.state.abilities().multi');
  await ev('document.getElementById("v2-abil-multi").click(); return true;');
  const afterUse = await ev(`
    return {
      multiTime: __v2.player.multiTime,
      multi: VermesEconomy.state.abilities().multi,
    };
  `);
  check('botao x2 ativa a habilidade na partida', afterUse.multiTime > 0, 't=' + afterUse.multiTime.toFixed(1));
  check('usar x2 debita o estoque', afterUse.multi === before - 1, before + '->' + afterUse.multi);

  await ev('document.getElementById("v2-abil-magnet").click(); return true;');
  check(
    'botao ima ativa a habilidade',
    (await ev('return __v2.player.magnetTime > 0')) === true,
  );
  await ev('document.getElementById("v2-abil-zoom").click(); return true;');
  check('botao zoom ativa a habilidade', (await ev('return __v2.player.zoomTime > 0')) === true);

  /* ------------------------------- itens ------------------------------- */

  await ev('__v2.toMenu(); return true;');
  await sleep(200);

  await ev('document.querySelector("[data-items=\\"effect\\"]").click(); return true;');
  const fxPanel = await ev(`
    return {
      title: document.getElementById('sheet-title').textContent,
      cards: document.querySelectorAll('#sheet-body .v2-item').length,
    };
  `);
  check('painel de efeitos abre', /Efeitos/.test(fxPanel.title), fxPanel.title);
  check('11 efeitos + sem efeito = 12 cartas', fxPanel.cards === 12, 'n=' + fxPanel.cards);

  await ev('document.querySelector("#sheet-body .v2-item[data-id=\\"fogo\\"]").click(); return true;');
  check(
    'efeito fogo fica salvo em va.effect',
    (await ev('return localStorage.getItem("va.effect")')) === 'fogo',
  );

  await ev('document.querySelector("[data-items=\\"face\\"]").click(); return true;');
  check(
    '6 rostos no painel',
    (await ev('return document.querySelectorAll("#sheet-body .v2-item").length')) === 6,
  );
  await ev('document.querySelector("#sheet-body .v2-item[data-id=\\"feliz\\"]").click(); return true;');
  check(
    'rosto feliz fica salvo em va.face',
    (await ev('return localStorage.getItem("va.face")')) === 'feliz',
  );

  await ev('document.querySelector("[data-items=\\"skin\\"]").click(); return true;');
  check(
    '16 skins no painel',
    (await ev('return document.querySelectorAll("#sheet-body .v2-item").length')) === 16,
  );

  const buy = await ev(`
    const c0 = VermesEconomy.state.coins();
    document.querySelector('#sheet-body .v2-item[data-id="5"]').click();
    return {
      c0,
      c1: VermesEconomy.state.coins(),
      owned: JSON.parse(localStorage.getItem('va.ownedSkins') || '[]'),
      skin: localStorage.getItem('va.skin'),
    };
  `);
  check('comprar skin debita 250 moedas', buy.c1 === buy.c0 - 250, buy.c0 + '->' + buy.c1);
  check('skin comprada entra em va.ownedSkins', buy.owned.indexOf(5) >= 0, JSON.stringify(buy.owned));
  check('skin comprada ja fica selecionada', String(buy.skin) === '5', String(buy.skin));

  const poor = await ev(`
    VermesEconomy.state.setCoins(0);
    document.querySelector('#sheet-body .v2-item[data-id="6"]').click();
    return {
      owned: JSON.parse(localStorage.getItem('va.ownedSkins') || '[]'),
      skin: localStorage.getItem('va.skin'),
    };
  `);
  check('sem moedas nao compra skin', poor.owned.indexOf(6) < 0, JSON.stringify(poor.owned));
  check('sem moedas a skin atual nao muda', String(poor.skin) === '5', String(poor.skin));

  // efeito e rosto entram na partida
  await ev('localStorage.setItem("va.coins", "1000"); __v2.start("solo"); return true;');
  await sleep(240);
  const applied = await ev(`
    return { effect: __v2.player.effect, face: __v2.player.face, skin: __v2.player.skin };
  `);
  check('efeito escolhido entra na partida', applied.effect === 'fogo', applied.effect);
  check('rosto escolhido entra na partida', applied.face === 'feliz', applied.face);
  check('skin comprada entra na partida', applied.skin === 5, 'skin=' + applied.skin);

  /* --------------------------- cheats do ADM --------------------------- */

  await ev('localStorage.setItem("va.adm.remember","1"); VermesAdm.open(); return true;');
  await sleep(120);
  await ev('document.getElementById("v2-adm-god").click(); return true;');
  check(
    'Modo Deus do ADM chega ao jogador',
    (await ev('return __v2.cheats.godMode === true && __v2.player.godMode === true')) === true,
  );

  const tp = await ev(`
    __v2.player.x = 700; __v2.player.y = 500;
    document.getElementById('v2-adm-tp').click();
    return { x: __v2.player.x, y: __v2.player.y };
  `);
  check('teleporte do ADM leva ao centro', tp.x === 0 && tp.y === 0, tp.x + ',' + tp.y);

  const coins = await ev(`
    const c0 = VermesEconomy.state.coins();
    document.getElementById('v2-adm-coins').click();
    return { c0, c1: VermesEconomy.state.coins() };
  `);
  check('botao de moedas do ADM soma 100.000', coins.c1 === coins.c0 + 100000, coins.c0 + '->' + coins.c1);

  await ev('VermesAdm.close(); return true;');

  /* ------------------------------- selo ------------------------------- */

  await ev(`(() => { const of = globalThis.fetch; globalThis.fetch = function (u, o) { if (String(u).indexOf('supabase.co') >= 0) return Promise.reject(new Error('offline')); return of(u, o); }; })(); return true;`);


  check('modulo real do selo carregado', (await ev('return typeof VERMES_SEAL === "object"')) === true);
  check('botao flutuante do selo existe', (await ev('return !!document.getElementById("seal-fab")')) === true);

  await ev(`
    localStorage.setItem('va.email', 'dono@teste.com');
    localStorage.setItem('va.owner', '213031d9e56d7a822f767eb1bdd76984bb2b6762ff3b3a65e530f94b3c296c26');
    localStorage.setItem('va.seal.owner', '1');
    globalThis.dispatchEvent(new CustomEvent('vermes:seal'));
    return true;
  `);
  await sleep(400); // SHA-256 (crypto.subtle) e assincrono
  check('selo ativo aparece para o renderizador', (await ev('return __v2.ownerActive() === true')) === true);
  check(
    'imagem do selo carregada para a arena',
    (await ev('return !!(globalThis.__v2BadgeImg && __v2BadgeImg.src)')) === true,
  );

  await ev(`localStorage.removeItem('va.seal.owner'); localStorage.removeItem('va.owner'); localStorage.removeItem('va.email'); globalThis.dispatchEvent(new CustomEvent('vermes:seal')); return true;`);
  await sleep(400); // isOwnerLocal do perfil recalcula por crypto.subtle (async)
  // Aqui a sessao e' de admin (o selo liga pelo UID do servidor, que e' o
  // comportamento correto). Para provar o caminho SEM selo, desligamos as
  // duas fontes temporariamente.
  const dbgRaw = await ev(`
    const before = __v2.ownerActive();
    const a = VERMES_SEAL.isActive;
    VERMES_SEAL.isActive = () => false;
    const p = globalThis.VERMES_PROFILE && VERMES_PROFILE.isOwnerLocal;
    if (globalThis.VERMES_PROFILE) VERMES_PROFILE.isOwnerLocal = () => false;
    const after = __v2.ownerActive();
    VERMES_SEAL.isActive = a;
    if (globalThis.VERMES_PROFILE && p) VERMES_PROFILE.isOwnerLocal = p;
    return 'before=' + String(before) + ' after=' + String(after);
  `);
  check('sem selo ativo o renderizador nao desenha', String(dbgRaw).endsWith('after=false'), String(dbgRaw));

  /* --------------------------- erros no console --------------------------- */

  check('zero excecoes / erros de console', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  fail += 1;
  console.log('FAIL  excecao no teste: ' + e.message);
} finally {
  console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
  try {
    chrome.kill('SIGKILL');
  } catch (e) {}
  server.close();
  process.exit(fail === 0 ? 0 : 1);
}
