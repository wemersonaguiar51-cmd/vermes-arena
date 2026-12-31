/*
 * scripts/typing-test.mjs
 *
 * Teste da DIGITACAO (apelido e chat) no jogo hibrido, em Chromium real.
 *
 * Por que existe
 *   O input.js da V2 registra WASD no `globalThis` e chamava preventDefault()
 *   sem olhar se o foco estava num campo de texto. Resultado: ao digitar
 *   "Wemerson" o W nao aparecia (idem A/S/D em Snake, Player007, Cobra) sempre
 *   que o motor da V2 ja tinha sido carregado (depois de uma partida).
 *
 * Como testa de verdade
 *   Usa Input.dispatchKeyEvent do CDP (tecla de verdade, com text), nao
 *   `value = ...`: e isso que passa pelo keydown e sofre o preventDefault.
 *
 * Usa o mesmo harness (servidor estatico + Chromium + CDP) do hybrid-test.
 * O site/index.html publicado NAO tem as tags do hibrido; o servidor deste
 * teste injeta as 4 linhas em memoria, sem tocar no arquivo.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8131;
const DBG = 9371;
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

const HY_TAGS =
  '  <link rel="stylesheet" href="./assets/hybrid.css" />\n' +
  '  <link rel="stylesheet" href="./assets/hybrid-hud.css" />\n' +
  '  <script type="module" src="./assets/hybrid.js"></script>\n' +
  '  <script defer src="./assets/hybrid-hud.js"></script>\n';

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
    if (uri === '/site/index.html' && !buf.includes('hybrid.js')) {
      const html = buf
        .toString('utf8')
        .replace('</head>', HY_TAGS + '</head>');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    });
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
    `--user-data-dir=/tmp/typing-test-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitFor(fn, ms = 20000, label = 'condicao') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(60);
  }
  throw new Error('timeout esperando ' + label);
}

const ver = await waitFor(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/version`);
  return r.ok ? r.json() : null;
}, 20000, 'devtools');

const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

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
  if (cond) { pass++; console.log('PASS  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
  else { fail++; console.log('FAIL  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
}

/* --------------------------------- teclado real --------------------------- */

function vk(ch) {
  if (/[a-z]/.test(ch)) return ch.toUpperCase().charCodeAt(0);
  if (/[A-Z]/.test(ch)) return ch.charCodeAt(0);
  if (/[0-9]/.test(ch)) return ch.charCodeAt(0);
  if (ch === ' ') return 32;
  return ch.charCodeAt(0);
}

function codeOf(ch) {
  if (/[a-z]/i.test(ch)) return 'Key' + ch.toUpperCase();
  if (/[0-9]/.test(ch)) return 'Digit' + ch;
  if (ch === ' ') return 'Space';
  return '';
}

/** digita de verdade: keyDown com text (passa pelo keydown -> preventDefault) */
async function typeText(str, gap = 12) {
  for (const ch of str) {
    const code = codeOf(ch);
    await send('Input.dispatchKeyEvent', {
      type: ch.charCodeAt(0) < 32 ? 'rawKeyDown' : 'keyDown',
      text: ch,
      unmodifiedText: ch,
      key: ch,
      code,
      windowsVirtualKeyCode: vk(ch),
      nativeVirtualKeyCode: vk(ch),
    }, sessionId);
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ch,
      code,
      windowsVirtualKeyCode: vk(ch),
      nativeVirtualKeyCode: vk(ch),
    }, sessionId);
    if (gap) await sleep(gap);
  }
}

async function pressKey(key, code, vkCode) {
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, windowsVirtualKeyCode: vkCode, nativeVirtualKeyCode: vkCode,
  }, sessionId);
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: vkCode, nativeVirtualKeyCode: vkCode,
  }, sessionId);
  await sleep(30);
}

/* ------------------------------------ 1 ----------------------------------- */

await send('Page.navigate', { url: `http://${HOST}:${PORT}/site/index.html` }, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'load');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID && globalThis.VERMES_BRIDGE)'), 20000, 'bridge');

// perfil limpo: tela de login (campo de apelido)
await ev(`localStorage.clear(); return true;`);
await send('Page.reload', {}, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'reload');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID)'), 20000, 'hybrid');
await sleep(200);

const login = await ev(`
  const n = document.getElementById('nickname');
  const l = document.getElementById('login');
  return { has: Boolean(n), loginHidden: l ? l.hidden : true };
`);
check('campo de apelido existe', login.has === true);
check('tela de login visivel (perfil limpo)', login.loginHidden === false);

async function clearNick() {
  await ev(`
    const n = document.getElementById('nickname');
    n.value = '';
    n.focus();
    return true;
  `);
}

async function nickValue() {
  return await ev('return document.getElementById("nickname").value;');
}

// --- nomes do pedido ---------------------------------------------------------
for (const name of ['Wemerson', 'Snake', 'Player007', 'Cobra']) {
  await clearNick();
  await typeText(name);
  const got = await nickValue();
  check('digita "' + name + '" no apelido', got === name, JSON.stringify(got));
}

// --- digitacao rapida (sem pausa entre teclas) --------------------------------
await clearNick();
await typeText('WASDwasd', 0);
check('digitacao rapida mantem todas as letras', (await nickValue()) === 'WASDwasd', await nickValue());

// --- acentos e numeros --------------------------------------------------------
await clearNick();
await typeText('Joao123');
check('numero aparece no apelido', (await nickValue()) === 'Joao123', await nickValue());

// --- backspace ----------------------------------------------------------------
await clearNick();
await typeText('Wemersonn');
const beforeDel = await nickValue();
await pressKey('Backspace', 'Backspace', 8);
const afterDel = await nickValue();
check('backspace apaga a ultima letra', beforeDel === 'Wemersonn' && afterDel === 'Wemerson', beforeDel + ' -> ' + afterDel);

// --- Shift continua funcionando no campo (nao arma turbo) ---------------------
await clearNick();
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }, sessionId);
await typeText('W');
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }, sessionId);
check('Shift + W digita W maiusculo', (await nickValue()) === 'W', await nickValue());

// --- Enter no campo nao deve ser engolido (sobe para o jogo) -----------------
await clearNick();
await typeText('Snake');
const beforeEnter = await nickValue();
await pressKey('Enter', 'Enter', 13);
check('Enter no campo nao perde o texto digitado', (await nickValue()) === beforeEnter, beforeNickInfo(beforeEnter));

function beforeNickInfo(v) { return 'antes=' + JSON.stringify(v); }

/* ------------------------------------ 2 ----------------------------------- */
/* depois de UMA PARTIDA o input da V2 esta carregado e escutando teclado      */

await ev(`
  localStorage.setItem('va.nickname', 'Teste');
  localStorage.setItem('va.coins', '0');
  localStorage.setItem('va.best', '0');
  localStorage.setItem('va.signed', '1');
  return true;
`);
await send('Page.reload', {}, sessionId);
await waitFor(async () => await ev('return document.readyState === "complete"'), 20000, 'reload2');
await waitFor(async () => await ev('return Boolean(globalThis.VERMES_HYBRID)'), 20000, 'hybrid2');
await sleep(250);

await ev('document.getElementById("play-btn").click(); return true;');
await waitFor(async () => await ev(`
  return Boolean(globalThis.__hybrid)
    && document.body.classList.contains('hy-playing')
    && globalThis.__hybrid.state === 'playing';
`), 20000, 'partida V2');

check('partida V2 iniciou (input carregado)', (await ev('return globalThis.__hybrid.state;')) === 'playing');

// teclado continua controlando a cobra durante a partida
const a0 = await ev('return __hybrid.player.wantAngle;');
await pressKey('ArrowRight', 'ArrowRight', 39);
const a1 = await ev('return __hybrid.player.wantAngle;');
check('seta controla a cobra durante a partida', Math.abs(a1 - 0) < 0.01, 'antes=' + a0.toFixed(2) + ' depois=' + a1.toFixed(2));

await pressKey('w', 'KeyW', 87);
const a2 = await ev('return __hybrid.player.wantAngle;');
check('W controla a cobra durante a partida', Math.abs(a2 - -Math.PI / 2) < 0.01, 'depois=' + a2.toFixed(2));

// com um campo focado, W/A/S/D NAO mexem na cobra e aparecem no campo
const guard = await ev(`
  const i = document.createElement('input');
  i.id = 'tmp-typing';
  i.style.position = 'fixed';
  i.style.left = '10px';
  i.style.top = '10px';
  i.style.zIndex = '9999';
  document.body.appendChild(i);
  i.focus();
  return { val: i.value, focused: document.activeElement === i };
`);
check('campo temporario focado durante a partida', guard.focused === true);
const beforeAngle = await ev('return __hybrid.player.wantAngle;');
await typeText('wasd');
const typed = await ev('return document.getElementById("tmp-typing").value;');
const afterAngle = await ev('return __hybrid.player.wantAngle;');
check('teclado nao mexe na cobra com campo focado', Math.abs(afterAngle - beforeAngle) < 1e-9,
  'antes=' + beforeAngle.toFixed(2) + ' depois=' + afterAngle.toFixed(2));
check('letras WASD aparecem no campo durante a partida', typed === 'wasd', JSON.stringify(typed));

await ev('const i = document.getElementById("tmp-typing"); i.blur(); i.remove(); return true;');
await pressKey('ArrowDown', 'ArrowDown', 40);
const a3 = await ev('return __hybrid.player.wantAngle;');
check('apos fechar o campo a cobra controla de novo', Math.abs(a3 - Math.PI / 2) < 0.01, 'depois=' + a3.toFixed(2));

/* ------------------------------------ 3 ----------------------------------- */
/* volta ao lobby e digita no CHAT (com o input da V2 ainda carregado)          */

await ev('if (globalThis.__hybrid && __hybrid.toMenu) __hybrid.toMenu(); return true;');
await waitFor(async () => await ev('return !document.body.classList.contains("hy-playing");'), 8000, 'volta ao lobby');
await sleep(250);

// digita no campo de apelido do lobby ainda na mesma sessao (input V2 vivo)
const nickLobby = await ev(`
  // a tela de login fica oculta com o perfil logado: abre pelo caminho do jogo
  try { VERMES_BRIDGE.ui.showLogin(); } catch (e) {}
  const n = document.getElementById('nickname');
  n.value = '';
  n.focus();
  return { focused: document.activeElement === n, hidden: document.getElementById('login').hidden };
`);
check('campo de apelido focavel depois da partida', nickLobby.focused === true, JSON.stringify(nickLobby));
await typeText('Wemerson');
check('digita Wemerson no apelido DEPOIS da partida', (await nickValue()) === 'Wemerson', await nickValue());

// chat global
const chatOpened = await ev(`
  const b = document.getElementById('chat-global-btn');
  if (!b) return { ok: false, why: 'sem botao' };
  b.click();
  return { ok: true };
`);
await sleep(600);
const chatInput = await ev(`
  const i = document.querySelector('#sheet-body .chat-input') || document.querySelector('.chat-input');
  if (!i) return { ok: false };
  i.value = '';
  i.focus();
  return { ok: true, focused: document.activeElement === i };
`);
check('painel do chat abriu com campo', chatOpened.ok === true && chatInput.ok === true, JSON.stringify(chatInput));
if (chatInput.ok) {
  await typeText('WASD wemerson 007');
  const cv = await ev('return (document.querySelector(".chat-input") || {}).value || "";');
  check('digita WASD/007 no chat global', cv === 'WASD wemerson 007', JSON.stringify(cv));
}

/* ------------------------------------ 4 ----------------------------------- */

const realErrors = errors.filter((e) => !/Failed to fetch|net::ERR|ERR_INTERNET|ERR_NAME|Load failed/i.test(e));
check('sem excecoes/erros de console', realErrors.length === 0, realErrors.slice(0, 3).join(' | ') || 'limpo');

console.log(`\n${pass} PASS / ${fail} FAIL`);

try { chrome.kill('SIGKILL'); } catch {}
server.close();
process.exit(fail ? 1 : 0);
