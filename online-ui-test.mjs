/**
 * online-ui-test.mjs
 *
 * Teste de UI em Chromium real (CDP): garante que o botao ONLINE que JA
 * EXISTE no jogo abre o painel novo (Supabase) em vez do painel de Wi-Fi do
 * bundle, e que a ponte (J.connected / J.sendState / arena) foi instalada.
 *
 * Nao testa a rede: o sandbox nao tem saida HTTPS. O protocolo e validado por
 * scripts/online-mock-test.mjs.
 *
 * Uso: node scripts/online-ui-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8097;
const DBG = 9341;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    `--user-data-dir=/tmp/online-ui-${process.pid}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitFor(fn, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(120);
  }
  throw new Error('timeout esperando o navegador');
}

const target = await waitFor(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/list`);
  const j = await r.json();
  return j.find((t) => t.type === 'page');
});

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('JS: ' + JSON.stringify(r.exceptionDetails));
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 393,
  height: 851,
  deviceScaleFactor: 2.6,
  mobile: true,
  screenWidth: 393,
  screenHeight: 851,
});
await send('Page.navigate', { url: `http://${HOST}:${PORT}/` });
await waitFor(async () => (await evaluate('document.readyState')) === 'complete');

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${label}${extra ? '  [' + extra + ']' : ''}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${label}${extra ? '  [' + extra + ']' : ''}`);
  }
}

/* 1. ponte e camada ONLINE carregadas */
await waitFor(async () => await evaluate('Boolean(globalThis.VERMES_ONLINE_NET)'), 15000);
check('ponte VERMES_BRIDGE exposta', await evaluate('Boolean(globalThis.VERMES_BRIDGE)'));

const hooks = await evaluate(`(()=>{
  const J = globalThis.VERMES_BRIDGE.online;
  const d = Object.getOwnPropertyDescriptor(J, 'connected');
  return {
    connected: Boolean(d && d.get),
    sendState: typeof J.sendState === 'function',
    onPeerNull: J.onPeer === null,
    arena: typeof globalThis.VERMES_BRIDGE.arena === 'function',
  };
})()`);
check('J.connected foi substituido (getter proprio)', hooks.connected);
check('J.sendState foi substituido', hooks.sendState);
check('caminho antigo WebRTC desligado (onPeer=null)', hooks.onPeerNull);

/* 2. o botao ONLINE que ja existe continua sendo o unico */
const botoes = await evaluate(
  `document.querySelectorAll('[data-sheet="online"]').length`,
);
check('existe exatamente 1 botao ONLINE (nao criei outro)', botoes === 1, String(botoes));

/* 3. clicar no botao ONLINE abre o painel NOVO */
const titulo = await evaluate(`(()=>{
  const b = document.querySelector('[data-sheet="online"]');
  b.click();
  const root = document.getElementById('sheet');
  return {
    aberto: !root.hidden && root.classList.contains('is-open'),
    titulo: document.getElementById('sheet-title').textContent,
    texto: document.getElementById('sheet-body').textContent,
  };
})()`);

check('painel abriu pelo botao existente', titulo.aberto);
check('titulo do painel e "Online"', titulo.titulo === 'Online', titulo.titulo);
check('painel novo tem "Criar sala"', /Criar sala/.test(titulo.texto));
check('painel novo tem campo de codigo', /Entrar com o codigo/.test(titulo.texto));
check('NAO mostra o painel antigo de Wi-Fi', !/Gerar c.digo da sala/.test(titulo.texto));

/* 4. o aviso antigo (exige a mesma rede Wi-Fi) nao aparece mais.
      Cuidado: a frase nova diz "nao precisa do mesmo Wi-Fi", que contem
      "mesmo Wi-Fi" - a assercao precisa ser pela frase antiga inteira. */
check('sem o aviso antigo de rede local', !/precisam estar no mesmo Wi-Fi/.test(titulo.texto));

/* 5. campo de codigo aceita 6 caracteres e forca maiusculas */
const campo = await evaluate(`(()=>{
  const i = document.querySelector('#sheet-body input.online-code');
  if (!i) return { ok:false };
  i.value = 'ab-12c9xyz';
  i.dispatchEvent(new Event('input', { bubbles: true }));
  return { ok:true, valor:i.value, max:i.maxLength };
})()`);
check('campo de codigo existe', campo.ok);
check('codigo normalizado para maiusculas e 6 chars', campo.valor === 'AB12C9', String(campo.valor));

/* 6. entrar com codigo invalido nao dispara rede e mostra erro */
const erro = await evaluate(`(()=>{
  const botoes = [...document.querySelectorAll('#sheet-body button')];
  const entrar = botoes.find(b => /Entrar na sala/.test(b.textContent));
  if (!entrar) return { ok:false };
  const i = document.querySelector('#sheet-body input.online-code');
  i.value = 'AB';
  i.dispatchEvent(new Event('input', { bubbles: true }));
  entrar.click();
  const st = document.querySelector('#sheet-body .online-status');
  return { ok:true, texto: st ? st.textContent : '', estado: st ? st.dataset.state : '' };
})()`);
check('validacao local de codigo curto', erro.ok && /6 caracteres/.test(erro.texto), erro.texto);
check('status marcado como error', erro.estado === 'error', erro.estado);

/* 7. o estado do painel e exposto para diagnostico */
const st = await evaluate('globalThis.VERMES_ONLINE_NET.status()');
check('status inicial desconectado', st && st.joined === false, JSON.stringify(st));

/* 8. botao COMEÇAR PARTIDA: visivel SO para o anfitriao */
const hostView = await evaluate(`(()=>{
  const c = globalThis.VermesOnline.client;
  c.joined = true;
  c.code = 'ABC123';
  c.isHost = true;
  globalThis.VERMES_ONLINE_NET.open();
  const txt = document.querySelector('#sheet-body').textContent.replace(/\\s+/g, ' ');
  return {
    btn: Boolean(document.querySelector('#online-start-btn')),
    rotulo: /COME[\\u00c7C]AR PARTIDA/.test(txt),
  };
})()`);
check('anfitriao ve o botao COMEÇAR PARTIDA', hostView.btn && hostView.rotulo);

const guestView = await evaluate(`(()=>{
  const c = globalThis.VermesOnline.client;
  c.joined = true;
  c.code = 'ABC123';
  c.isHost = false;
  globalThis.VERMES_ONLINE_NET.open();
  const txt = document.querySelector('#sheet-body').textContent.replace(/\\s+/g, ' ');
  return {
    btn: Boolean(document.querySelector('#online-start-btn')),
    espera: /Aguardando o anfitriao/.test(txt),
  };
})()`);
check('convidado NAO ve o botao e aguarda o anfitriao', !guestView.btn && guestView.espera);

/* 9. clique do anfitriao: marca playing, avisa e dispara o Jogar */
const iniciou = await evaluate(`(async () => {
  const c = globalThis.VermesOnline.client;
  c.joined = true;
  c.code = 'ABC123';
  c.isHost = true;
  let statusPedido = '';
  c.setRoomStatus = async (v) => { statusPedido = v; c.roomStatus = v; return v; };
  let avisos = 0;
  c.emit = (ev) => { if (ev === 'start') avisos += 1; return true; };

  let cliques = 0;
  const btn = document.getElementById('play-btn');
  const spy = () => { cliques += 1; };
  btn.addEventListener('click', spy);

  globalThis.VERMES_ONLINE_NET.open();
  const start = document.getElementById('online-start-btn');
  if (start) start.click();
  await new Promise((r) => setTimeout(r, 400));

  btn.removeEventListener('click', spy);
  return {
    statusPedido,
    avisos,
    cliques,
    painelAberto: !document.getElementById('sheet').hidden,
    roomStatus: globalThis.VERMES_ONLINE_NET.status().roomStatus,
  };
})()`);
check('anfitriao marca a sala como playing', iniciou.statusPedido === 'playing', iniciou.statusPedido);
check('host avisa os conectados pelo Realtime', iniciou.avisos >= 1, String(iniciou.avisos));
check('COMEÇAR PARTIDA dispara o botao Jogar do jogo', iniciou.cliques >= 1, String(iniciou.cliques));
check('painel fecha ao iniciar a partida', iniciou.painelAberto === false);
check('roomStatus guardado como playing', iniciou.roomStatus === 'playing', iniciou.roomStatus);

/* 10. convidado recebendo o aviso do anfitriao inicia tambem */
const convidadoIniciou = await evaluate(`(async () => {
  // a guarda anti-inicio-duplo do aparelho e de 1,5s: espera passar
  await new Promise((r) => setTimeout(r, 1700));
  const c = globalThis.VermesOnline.client;
  c.joined = true;
  c.code = 'ABC123';
  c.isHost = false;
  c.hostUid = 'host-uid-1';
  let cliques = 0;
  const btn = document.getElementById('play-btn');
  const spy = () => { cliques += 1; };
  btn.addEventListener('click', spy);

  // aviso de quem NAO e o anfitriao: tem de ser ignorado
  c.onEvent('start', { h: 'outro-uid' });
  await new Promise((r) => setTimeout(r, 200));
  const cliquesAposFalso = cliques;

  // aviso do anfitriao de verdade
  globalThis.VERMES_ONLINE_NET.open();
  c.onEvent('start', { h: 'host-uid-1' });
  await new Promise((r) => setTimeout(r, 400));

  btn.removeEventListener('click', spy);
  return { cliquesAposFalso, cliques, roomStatus: globalThis.VERMES_ONLINE_NET.status().roomStatus };
})()`);
check('aviso de start de uid que nao e o anfitriao e ignorado', convidadoIniciou.cliquesAposFalso === 0);
check('convidado inicia ao receber o aviso do anfitriao', convidadoIniciou.cliques >= 1, String(convidadoIniciou.cliques));

console.log(`\n${pass} passaram, ${fail} falharam`);

try {
  ws.close();
} catch {}
try {
  proc.kill('SIGKILL');
} catch {}
server.close();
process.exit(fail ? 1 : 0);
