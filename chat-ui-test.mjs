/**
 * chat-ui-test.mjs
 *
 * Teste do CHAT GLOBAL em navegador real (Chromium headless via CDP).
 *
 * Sobe um Supabase FALSO (auth anonima + REST da tabela chat_messages +
 * Realtime Broadcast no protocolo Phoenix) e abre DUAS instancias do jogo,
 * cada uma com o seu proprio perfil de navegador (user-data-dir separado =
 * localStorage separado = dois "celulares" diferentes).
 *
 * O que e provado:
 *   - a mensagem criada no aparelho A aparece no aparelho B em tempo real
 *     (Broadcast -> aviso -> GET no REST), que e o caminho usado de verdade;
 *   - limite de 200 caracteres;
 *   - mensagem vazia bloqueada;
 *   - repeticao bloqueada;
 *   - botao de denunciar existe so nas mensagens dos outros e grava a denuncia;
 *   - botao de fechar (X do sheet) derruba o modo chat;
 *   - o botao ONLINE continua funcionando (nada quebrado).
 *
 * LIMITE CONHECIDO: nao sao dois celulares fisicos e nao e o Supabase real
 * (o sandbox nao tem saida HTTPS). O protocolo e o mesmo que o cliente usa.
 *
 * Uso: node scripts/chat-ui-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8096;
const PORT_MOCK = 8101;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 15000, label = 'condicao') {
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

let upgrades = 0;
let joins = 0;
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

/* ------------------------------------------------------------------ */
/* Supabase falso                                                      */
/* ------------------------------------------------------------------ */

const messages = [];
let nextId = 0;
const reports = [];
const sessions = new Map(); // token -> uid
const sockets = new Map(); // socket -> { topic }

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachReader(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) === 0x80;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.subarray(off + len);
      if (opcode === 0x1) onText(payload.toString('utf8'));
      else if (opcode === 0x8) {
        socket.end();
        return;
      } else if (opcode === 0x9) socket.write(encodeFrame(payload.toString('utf8'), 0xa));
    }
  });
}

function send(socket, frame) {
  try {
    socket.write(encodeFrame(JSON.stringify(frame)));
  } catch {}
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const mock = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT_MOCK);
  // CORS: o jogo roda em outra porta, entao o navegador exige os cabecalhos.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader(
    'access-control-allow-headers',
    'apikey,authorization,content-type,prefer,accept,accept-profile,content-profile',
  );
  res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return undefined;
  }
  const json = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(body === null ? '' : JSON.stringify(body));
  };

  if (url.pathname === '/auth/v1/signup' && req.method === 'POST') {
    const uid = randomUUID();
    const token = 'tok-' + randomUUID();
    sessions.set(token, uid);
    return json(200, {
      access_token: token,
      refresh_token: 'ref-' + randomUUID(),
      expires_in: 3600,
      user: { id: uid },
    });
  }

  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const uid = sessions.get(bearer);

  if (url.pathname === '/rest/v1/chat_messages' && req.method === 'GET') {
    if (!uid) return json(401, { message: 'no session' });
    let out = messages.filter((m) => !m.hidden);
    const idq = url.searchParams.get('id');
    if (idq && idq.startsWith('gt.')) {
      const n = Number(idq.slice(3));
      out = out.filter((m) => m.id > n);
    }
    out = out.slice().sort((a, b) => (url.searchParams.get('order') === 'id.asc' ? a.id - b.id : b.id - a.id));
    const limit = Number(url.searchParams.get('limit') || 100);
    out = out.slice(0, limit);
    return json(200, out.map(({ id, uid: u, name, skin, body, created_at }) => ({ id, uid: u, name, skin, body, created_at })));
  }

  if (url.pathname === '/rest/v1/chat_messages' && req.method === 'POST') {
    if (!uid) return json(401, { message: 'no session' });
    const body = await readBody(req);
    const text = String(body.body == null ? '' : body.body).trim();
    if (text.length < 1 || text.length > 200) {
      return json(400, { code: '22001', message: 'mensagem com tamanho invalido' });
    }
    const mine = messages.filter((m) => m.uid === uid);
    const last = mine[mine.length - 1];
    if (last && Date.now() - last.t < 1500) {
      return json(400, { code: 'P0001', message: 'aguarde para enviar outra mensagem' });
    }
    const row = {
      id: ++nextId,
      uid,
      name: String(body.name || 'Jogador').slice(0, 14),
      skin: Number(body.skin) || 0,
      body: text,
      created_at: new Date().toISOString(),
      hidden: false,
      t: Date.now(),
    };
    messages.push(row);
    const { id, name, skin, created_at } = row;
    return json(201, [{ id, uid, name, skin, body: text, created_at }]);
  }

  if (url.pathname === '/rest/v1/chat_reports' && req.method === 'POST') {
    if (!uid) return json(401, { message: 'no session' });
    const body = await readBody(req);
    const mid = Number(body.message_id);
    if (reports.some((r) => r.message_id === mid && r.reporter_uid === uid)) {
      return json(409, { message: 'denuncia repetida' });
    }
    reports.push({ message_id: mid, reporter_uid: uid, reason: String(body.reason || '') });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end('');
    return undefined;
  }

  return json(404, { message: 'not found' });
});

await new Promise((r) => mock.listen(PORT_MOCK, HOST, r));

mock.on('upgrade', (req, socket) => {
  upgrades += 1;
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' +
      accept +
      '\r\n\r\n',
  );
  sockets.set(socket, { topic: '' });

  attachReader(socket, (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg) return;
    const st = sockets.get(socket);
    if (!st) return;

    if (msg.event === 'heartbeat') {
      return send(socket, {
        topic: 'phoenix',
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref: msg.ref,
      });
    }

    if (msg.event === 'phx_join') {
      joins += 1;
      st.topic = String(msg.topic || '');
      return send(socket, {
        topic: st.topic,
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref: msg.ref,
      });
    }

    if (msg.event === 'broadcast') {
      const inner = msg.payload || {};
      for (const [sock, other] of sockets) {
        if (sock === socket) continue; // self: false
        if (other.topic !== msg.topic) continue;
        send(sock, {
          topic: msg.topic,
          event: 'broadcast',
          payload: { type: 'broadcast', event: inner.event, payload: inner.payload },
        });
      }
    }
    return undefined;
  });
});

/* ------------------------------------------------------------------ */
/* Servidor do jogo (com a config apontando para o Supabase falso)     */
/* ------------------------------------------------------------------ */

const CONFIG_MOCK =
  'globalThis.VERMES_ONLINE_CONFIG = ' +
  JSON.stringify({ url: 'http://' + HOST + ':' + PORT_MOCK, anonKey: 'chave-de-teste' }) +
  ';\n';

const site = createServer(async (req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/assets/online-config.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(CONFIG_MOCK);
    return;
  }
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
/* Dois "celulares"                                                    */
/* ------------------------------------------------------------------ */

const procs = [];

async function phone(dbghPort, label) {
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--remote-debugging-port=${dbghPort}`,
      `--user-data-dir=/tmp/chat-ui-${label}-${process.pid}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  procs.push(proc);

  const target = await until(async () => {
    const r = await fetch(`http://${HOST}:${dbghPort}/json/list`);
    const j = await r.json();
    return j.find((t) => t.type === 'page');
  }, 20000, 'chrome ' + label);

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
    if (r.exceptionDetails) throw new Error('JS ' + label + ': ' + JSON.stringify(r.exceptionDetails));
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
  await until(async () => (await evaluate('document.readyState')) === 'complete', 20000, 'load ' + label);
  await until(async () => await evaluate('Boolean(globalThis.VERMES_BRIDGE) && Boolean(globalThis.VERMES_CHAT)'), 15000, 'ponte ' + label);
  return { label, evaluate };
}

const A = await phone(9351, 'a');
const B = await phone(9352, 'b');

/* ------------------------------------------------------------------ */
/* Login (nome + skin) nos dois aparelhos                              */
/* ------------------------------------------------------------------ */

async function enterGame(p, nick) {
  await p.evaluate(`(() => {
    const n = document.getElementById('nickname');
    if (!n) return false;
    n.value = ${JSON.stringify(nick)};
    n.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.getElementById('enter-btn');
    if (b) b.click();
    return true;
  })()`);
  await sleep(400);
  await p.evaluate(`(() => {
    const h = document.getElementById('home');
    return h ? !h.hidden : false;
  })()`);
}

await enterGame(A, 'Ana');
await enterGame(B, 'Bruno');

check('aparelho A na tela inicial', await A.evaluate("!document.getElementById('home').hidden"));
check('aparelho B na tela inicial', await B.evaluate("!document.getElementById('home').hidden"));

check('botao CHAT GLOBAL existe no lobby', await A.evaluate("Boolean(document.getElementById('chat-global-btn'))"));
check(
  'botao ONLINE continua existindo (nao foi removido)',
  await A.evaluate(`document.querySelectorAll('[data-sheet="online"]').length === 1`),
);
check('paleta de skins exposta para o avatar', await A.evaluate('Array.isArray(globalThis.VERMES_SKINS)'));

/* ------------------------------------------------------------------ */
/* Abrir o chat nos dois                                             */
/* ------------------------------------------------------------------ */

async function openChat(p) {
  await p.evaluate("document.getElementById('chat-global-btn').click()");
  await until(async () => await p.evaluate("Boolean(document.getElementById('chat-list'))"), 12000, 'chat aberto ' + p.label);
}

await openChat(A);
await openChat(B);

check('painel do chat abriu no aparelho A', await A.evaluate("Boolean(document.getElementById('chat-list'))"));
check('painel do chat abriu no aparelho B', await B.evaluate("Boolean(document.getElementById('chat-list'))"));
check(
  'campo de escrita e botao ENVIAR presentes',
  await A.evaluate("Boolean(document.querySelector('.chat-input')) && document.querySelector('.chat-send').textContent === 'ENVIAR'"),
);
check('botao de fechar (X do sheet) presente', await A.evaluate("Boolean(document.querySelector('#sheet [data-close]'))"));

try {
  await until(async () => await A.evaluate('globalThis.VERMES_CHAT.status().joined === true'), 12000, 'join A');
} catch (e) {
  console.log('DEBUG status A:', JSON.stringify(await A.evaluate('globalThis.VERMES_CHAT.status()')));
  console.log('DEBUG upgrades:', upgrades, 'joins:', joins);
  throw e;
}

await until(async () => await B.evaluate('globalThis.VERMES_CHAT.status().joined === true'), 12000, 'join B');
check('A entrou no canal do chat', await A.evaluate('globalThis.VERMES_CHAT.status().joined === true'));
check('B entrou no canal do chat', await B.evaluate('globalThis.VERMES_CHAT.status().joined === true'));

/* ------------------------------------------------------------------ */
/* A envia, B recebe                                                   */
/* ------------------------------------------------------------------ */

async function typeAndSend(p, text) {
  await p.evaluate(`(() => {
    const i = document.querySelector('.chat-input');
    i.value = ${JSON.stringify(text)};
    i.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.chat-send').click();
  })()`);
}

await typeAndSend(A, 'oi do aparelho A');
await until(async () => (await A.evaluate("document.querySelectorAll('.chat-msg').length")) > 0, 10000, 'msg em A');
check('A ve a propria mensagem', await A.evaluate("document.querySelector('.chat-text').textContent === 'oi do aparelho A'"));

await until(async () => await B.evaluate("Boolean(document.querySelector('.chat-text'))"), 15000, 'msg em B');
check('B recebeu a mensagem de A em tempo real', await B.evaluate("document.querySelector('.chat-text').textContent === 'oi do aparelho A'"));
check('B mostra o nome do autor', await B.evaluate("document.querySelector('.chat-name').textContent === 'Ana'"));
check(
  'B mostra o avatar da skin do autor',
  await B.evaluate("(() => { const a = document.querySelector('.chat-ava'); return Boolean(a) && /rgb|#/.test(a.style.background); })()"),
);
check(
  'mensagem de A nao mostra botao de denunciar no proprio A',
  await A.evaluate("document.querySelectorAll('.chat-flag').length === 0"),
);
check(
  'mensagem de A mostra botao denunciar no aparelho B',
  await B.evaluate("document.querySelectorAll('.chat-flag').length === 1"),
);

/* ------------------------------------------------------------------ */
/* Denunciar                                                           */
/* ------------------------------------------------------------------ */

await B.evaluate("document.querySelector('.chat-flag').click()");
await until(async () => reports.length > 0, 10000, 'denuncia');
check('denuncia gravada no banco', reports.length === 1);
check(
  'botao de denunciar fica desabilitado depois',
  await B.evaluate("document.querySelector('.chat-flag').disabled === true"),
);

/* ------------------------------------------------------------------ */
/* B responde: A recebe                                             */
/* ------------------------------------------------------------------ */

await typeAndSend(B, 'respondendo do B');
await until(async () => (await A.evaluate("document.querySelectorAll('.chat-text').length")) > 1, 15000, 'resposta em A');
check('A recebeu a resposta de B', await A.evaluate("[...document.querySelectorAll('.chat-text')].some(n => n.textContent === 'respondendo do B')"));
check('B aparece como autor no aparelho A', await A.evaluate("[...document.querySelectorAll('.chat-name')].some(n => n.textContent === 'Bruno')"));

/* ------------------------------------------------------------------ */
/* Regras: vazio, repetida, 200 caracteres                             */
/* ------------------------------------------------------------------ */

await sleep(1700);
await typeAndSend(A, '   ');
await sleep(400);
check(
  'mensagem vazia bloqueada',
  await A.evaluate("document.querySelector('.chat-status').textContent.includes('Escreva uma mensagem')"),
);

await sleep(1700);
await typeAndSend(A, 'oi do aparelho A');
await sleep(400);
check(
  'mensagem repetida bloqueada',
  await A.evaluate("document.querySelector('.chat-status').textContent.includes('ja mandou essa mensagem')"),
);

await sleep(1700);
const longText = 'x'.repeat(240);
await typeAndSend(A, longText);
await until(async () => messages.some((m) => m.uid && m.body.length > 190), 10000, 'msg longa');
const longa = messages[messages.length - 1];
check('mensagem cortada em 200 caracteres', longa.body.length === 200, 'len=' + longa.body.length);

/* ------------------------------------------------------------------ */
/* Fechar o chat                                                       */
/* ------------------------------------------------------------------ */

await A.evaluate("document.querySelector('#sheet [data-close]').click()");
await sleep(400);
check('fechar o chat tira o modo chat do sheet', await A.evaluate("!document.getElementById('sheet-body').classList.contains('chat-mode')"));
check('chat desmontado ao fechar', await A.evaluate('globalThis.VERMES_CHAT.status().open === false'));

/* ------------------------------------------------------------------ */
/* Nada do ONLINE foi quebrado                                         */
/* ------------------------------------------------------------------ */

await A.evaluate(`document.querySelector('[data-sheet="online"]').click()`);
await sleep(500);
check(
  'painel ONLINE continua abrindo',
  await A.evaluate("document.getElementById('sheet-title').textContent === 'Online'"),
);
check(
  'painel ONLINE nao herdou o modo chat',
  await A.evaluate("!document.getElementById('sheet-body').classList.contains('chat-mode')"),
);

/* ------------------------------------------------------------------ */

console.log(`\nchat: ${pass} PASS / ${fail} FAIL`);
for (const p of procs) {
  try {
    p.kill('SIGKILL');
  } catch {}
}
site.close();
mock.close();
process.exit(fail ? 1 : 0);
