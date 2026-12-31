/*
 * scripts/online-hybrid-test.mjs
 *
 * Teste do MODO ONLINE da versao HIBRIDA, com DOIS navegadores isolados
 * (perfis separados = dois uid anonimos diferentes) contra um Supabase FALSO
 * que responde salas, jogadores, RPC do segredo, presence e broadcast.
 *
 * O caminho exercitado e o do jogo de verdade:
 *   aparelho A: ONLINE -> "Criar sala"  -> recebe o codigo
 *   aparelho B: ONLINE -> digita o codigo -> "Entrar na sala"
 *   aparelho A: "COMEÇAR PARTIDA" (aviso `start` pelo canal)
 *   os dois:   partida V2 deve abrir COM o verme do outro dentro da arena
 *
 * Uso: node scripts/online-hybrid-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const SITE_DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8131;
const PORT_MOCK = 8132;
const CHROME =
  process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 15000, label = 'condicao') {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + label);
    await sleep(40);
  }
}

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass++;
    console.log('PASS  ' + label + (extra ? '  [' + extra + ']' : ''));
  } else {
    fail++;
    console.log('FAIL  ' + label + (extra ? '  [' + extra + ']' : ''));
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket minimo (mesmo do chat-ui-test)                            */
/* ------------------------------------------------------------------ */

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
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

/* ------------------------------------------------------------------ */
/* Supabase FALSO: auth + salas + jogadores + RPC + Realtime            */
/* ------------------------------------------------------------------ */

const sessions = new Map(); // token -> uid
const rooms = new Map(); // code -> { code, host_id, status, max_players, topic_secret }
const players = new Map(); // uid -> { id, room_code, name, skin, effect, face }
const sockets = new Map(); // socket -> { topic, key, track }
const presence = new Map(); // topic -> Map(key -> payload)

function secretOf(code) {
  const r = rooms.get(code);
  return r ? r.topic_secret : null;
}

const mock = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT_MOCK);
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
  const empty = (code) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end('');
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

  /* --- RPC do segredo do topico ------------------------------------ */
  if (url.pathname === '/rest/v1/rpc/online_room_topic' && req.method === 'POST') {
    const body = await readBody(req);
    const s = secretOf(String(body.p_code || ''));
    return json(200, s || null);
  }

  /* --- salas -------------------------------------------------------- */
  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'POST') {
    const body = await readBody(req);
    const code = String(body.code || '');
    if (!code) return json(400, { code: '23514', message: 'bad code' });
    if (rooms.has(code)) return json(409, { code: '23505', message: 'duplicate' });
    rooms.set(code, {
      code,
      host_id: String(body.host_id || ''),
      status: String(body.status || 'waiting'),
      max_players: Number(body.max_players) || 4,
      topic_secret: randomUUID().replace(/-/g, ''),
    });
    return empty(201);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'GET') {
    const q = String(url.searchParams.get('code') || '');
    const code = q.startsWith('eq.') ? q.slice(3) : q;
    const r = rooms.get(code);
    if (!r) return json(200, []);
    return json(200, [{ host_id: r.host_id, status: r.status }]);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'PATCH') {
    const q = String(url.searchParams.get('code') || '');
    const code = q.startsWith('eq.') ? q.slice(3) : q;
    const r = rooms.get(code);
    if (!r) return json(404, { message: 'no room' });
    const body = await readBody(req);
    if (body.status) r.status = String(body.status);
    return empty(204);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'DELETE') {
    const q = String(url.searchParams.get('code') || '');
    const code = q.startsWith('eq.') ? q.slice(3) : q;
    rooms.delete(code);
    return empty(204);
  }

  /* --- jogadores ---------------------------------------------------- */
  if (url.pathname === '/rest/v1/online_players' && req.method === 'POST') {
    if (!uid) return json(401, { message: 'no session' });
    const body = await readBody(req);
    rooms.has(String(body.room_code || ''));
    if (!rooms.has(String(body.room_code || ''))) {
      return json(409, { code: '23503', message: 'sala inexistente' });
    }
    players.set(uid, {
      id: uid,
      room_code: String(body.room_code),
      name: String(body.name || 'Jogador'),
      skin: Number(body.skin) || 0,
      effect: String(body.effect || ''),
      face: String(body.face || 'classico'),
    });
    return empty(201);
  }

  if (url.pathname === '/rest/v1/online_players' && req.method === 'DELETE') {
    if (!uid) return json(401, { message: 'no session' });
    players.delete(uid);
    return empty(204);
  }

  if (url.pathname === '/rest/v1/online_players' && req.method === 'GET') {
    return json(200, [...players.values()]);
  }

  return json(404, { message: 'not found' });
});

await new Promise((r) => mock.listen(PORT_MOCK, HOST, r));

mock.on('upgrade', (req, socket) => {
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
  const st = { topic: '', key: '', track: null };
  sockets.set(socket, st);

  attachReader(socket, (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg) return;

    if (msg.event === 'heartbeat') {
      return send(socket, {
        topic: 'phoenix',
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref: msg.ref,
      });
    }

    if (msg.event === 'phx_join') {
      st.topic = String(msg.topic || '');
      const cfg = (msg.payload && msg.payload.config) || {};
      st.key = String((cfg.presence && cfg.presence.key) || '');
      send(socket, {
        topic: st.topic,
        event: 'phx_reply',
        payload: { status: 'ok', response: {} },
        ref: msg.ref,
      });
      // presence_state com quem ja esta no topico (formato Phoenix)
      const state = {};
      const cur = presence.get(st.topic);
      if (cur) for (const [k, v] of cur) state[k] = { metas: [v] };
      return send(socket, { topic: st.topic, event: 'presence_state', payload: state });
    }

    if (msg.event === 'presence') {
      const body = msg.payload || {};
      st.track = body.payload || {};
      if (st.key) {
        if (!presence.has(st.topic)) presence.set(st.topic, new Map());
        presence.get(st.topic).set(st.key, st.track);
        // Phoenix manda o diff de presence para TODOS do topico, inclusive
        // para quem acabou de dar track (e assim que o cliente passa a se ver
        // na lista).
        for (const [s2, o] of sockets) {
          if (o.topic !== st.topic) continue;
          send(s2, {
            topic: st.topic,
            event: 'presence_diff',
            payload: { joins: { [st.key]: { metas: [st.track] } }, leaves: {} },
          });
        }
      }
      return undefined;
    }

    if (msg.event === 'broadcast') {
      const inner = msg.payload || {};
      for (const [s2, o] of sockets) {
        if (s2 === socket) continue; // self: false
        if (o.topic !== msg.topic) continue;
        send(s2, {
          topic: msg.topic,
          event: 'broadcast',
          payload: { type: 'broadcast', event: inner.event, payload: inner.payload },
        });
      }
    }
    return undefined;
  });

  socket.on('close', () => {
    const cur = sockets.get(socket);
    sockets.delete(socket);
    if (cur && cur.key && presence.has(cur.topic)) {
      presence.get(cur.topic).delete(cur.key);
      for (const [s2, o] of sockets) {
        if (o.topic !== cur.topic) continue;
        send(s2, {
          topic: cur.topic,
          event: 'presence_diff',
          payload: { joins: {}, leaves: { [cur.key]: {} } },
        });
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* Servidor do jogo (index.html com as 4 tags do HIBRIDO injetadas)    */
/* ------------------------------------------------------------------ */

const CONFIG_MOCK =
  'globalThis.VERMES_ONLINE_CONFIG = ' +
  JSON.stringify({ url: 'http://' + HOST + ':' + PORT_MOCK, anonKey: 'chave-de-teste' }) +
  ';\n';

const HYBRID_TAGS =
  '    <link rel="stylesheet" href="./assets/hybrid.css" />\n' +
  '    <link rel="stylesheet" href="./assets/hybrid-hud.css" />\n' +
  '    <script type="module" src="./assets/hybrid.js"></script>\n' +
  '    <script defer src="./assets/hybrid-hud.js"></script>\n';

const site = createServer(async (req, res) => {
  let u = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (u === '/assets/online-config.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(CONFIG_MOCK);
    return;
  }
  if (u.endsWith('/')) u += 'index.html';
  const f = path.join(SITE_DIR, u);
  if (!f.startsWith(SITE_DIR)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (u === '/index.html') {
      let html = await readFile(f, 'utf8');
      if (!html.includes('assets/hybrid.js')) {
        html = html.replace('</body>', HYBRID_TAGS + '</body>');
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    const buf = await readFile(f);
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => site.listen(PORT_SITE, HOST, r));

/* ------------------------------------------------------------------ */
/* Dois "aparelhos" (perfis isolados = dois uid anonimos)              */
/* ------------------------------------------------------------------ */

const procs = [];

async function phone(dbgPort, label) {
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=/tmp/online-hybrid-${label}-${process.pid}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  procs.push(proc);

  const target = await until(async () => {
    const r = await fetch(`http://${HOST}:${dbgPort}/json/list`);
    const j = await r.json();
    return j.find((t) => t.type === 'page');
  }, 20000, 'chrome ' + label);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(String(m.params && m.params.exceptionDetails && m.params.exceptionDetails.text));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push('console:' + m.params.args.map((a) => a.value || a.description || '').join(' '));
    }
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
    const r = await sendCmd('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error('JS ' + label + ': ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  await sendCmd('Page.enable');
  await sendCmd('Runtime.enable');
  await sendCmd('Emulation.setDeviceMetricsOverride', {
    width: 678,
    height: 305,
    deviceScaleFactor: 2,
    mobile: true,
    screenWidth: 678,
    screenHeight: 305,
  });
  await sendCmd('Page.navigate', { url: `http://${HOST}:${PORT_SITE}/` });
  await until(async () => (await evaluate('document.readyState')) === 'complete', 20000, 'load ' + label);
  await until(
    async () => await evaluate('Boolean(globalThis.VERMES_BRIDGE) && Boolean(globalThis.VERMES_HYBRID)'),
    20000,
    'ponte+hybrid ' + label,
  );
  return { label, evaluate, errors };
}

const A = await phone(9361, 'host');
const B = await phone(9362, 'guest');

/* ------------------------------ login ------------------------------ */

async function enterGame(p, nick) {
  await p.evaluate(`(() => {
    const n = document.getElementById('nickname');
    if (n) {
      n.value = ${JSON.stringify(nick)};
      n.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const b = document.getElementById('enter-btn');
    if (b) b.click();
    return true;
  })()`);
  await until(async () => await p.evaluate("!document.getElementById('home').hidden"), 12000, 'home ' + p.label);
}

await enterGame(A, 'Ana');
await enterGame(B, 'Bruno');

/* --------------------------- painel ONLINE -------------------------- */

async function openOnline(p) {
  await p.evaluate(`document.querySelector('[data-sheet="online"]').click()`);
  await until(
    async () => await p.evaluate("Boolean(document.querySelector('#sheet-body .online-code'))"),
    12000,
    'painel online ' + p.label,
  );
}

async function clickText(p, text) {
  const ok = await p.evaluate(`(() => {
    const bs = Array.from(document.querySelectorAll('#sheet-body button'));
    const b = bs.find((x) => (x.textContent || '').trim().indexOf(${JSON.stringify(text)}) >= 0);
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error('botao nao encontrado: ' + text + ' (' + p.label + ')');
}

await openOnline(A);
await openOnline(B);
check('painel ONLINE abre nos dois aparelhos', true);

await clickText(A, 'Criar sala');
await until(
  async () => await A.evaluate('Boolean(VERMES_ONLINE_NET.status().code) && VERMES_ONLINE_NET.status().joined === true'),
  15000,
  'sala criada no host',
);
const code = await A.evaluate('VERMES_ONLINE_NET.status().code');
check('host criou a sala', /^[A-Z0-9]{6}$/.test(String(code)), 'code=' + code);

await B.evaluate(`(() => {
  const inp = document.querySelector('#sheet-body .online-code');
  inp.value = ${JSON.stringify(code)};
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await clickText(B, 'Entrar na sala');
await until(
  async () => await B.evaluate('VERMES_ONLINE_NET.status().joined === true'),
  15000,
  'convidado entrou',
);
check('convidado entrou na sala', true, 'code=' + code);

/* presenca nos dois */
await until(
  async () => await A.evaluate('VERMES_ONLINE_NET.status().players === 2'),
  12000,
  'presence 2 jogadores no host',
).catch(() => {});
const pA = await A.evaluate('Object.keys(globalThis.VermesOnline.client.presence || {}).length');
const pB = await B.evaluate('Object.keys(globalThis.VermesOnline.client.presence || {}).length');
check('host ve 2 conectados na sala', pA === 2, 'presence=' + pA);
check('convidado ve 2 conectados na sala', pB === 2, 'presence=' + pB);

/* ----------------------- host começa a partida ---------------------- */

const hasStartBtn = await A.evaluate("Boolean(document.getElementById('online-start-btn'))");
check('host tem o botao COMEÇAR PARTIDA', hasStartBtn === true);
await A.evaluate("document.getElementById('online-start-btn').click()");

// Os BOTS sao locais de cada aparelho. Uma morte legitima contra bot no meio
// das checagens de sincronizacao pararia a partida e derrubaria o resto do
// teste. Assim que a partida comeca nos dois lados, os bots sao neutralizados
// (respawnTimer enorme) - o que se mede aqui e a sincronia ENTRE JOGADORES.
const armNoBots = (pg) =>
  pg.evaluate(
    '(() => { if (!VERMES_HYBRID.playing) return 0; const a = VERMES_HYBRID.app; if (!a || !a.player || !a.arena) return 0; for (const b of a.arena.snakes) { if (!b.isPlayer && !b.remote) { b.kill("teste"); b.respawnTimer = 1e9; } } return 1; })()',
  );
await until(async () => (await armNoBots(A)) === 1, 20000, 'host em partida');
check('host entrou na partida V2', true, 'state=' + (await A.evaluate('VERMES_HYBRID.app.state')));

await until(async () => (await armNoBots(B)) === 1, 20000, 'convidado em partida');
check('convidado entrou na partida V2 (aviso start)', true, 'state=' + (await B.evaluate('VERMES_HYBRID.app.state')));


/* diagnostico */
const diag = (p) =>
  p.evaluate(`JSON.stringify({
    mode: VERMES_HYBRID.app.mode,
    hasNet: Boolean(VERMES_HYBRID.app.net),
    netJoined: VERMES_HYBRID.app.net ? VERMES_HYBRID.app.net.joined : null,
    peers: VERMES_HYBRID.app.peers.size,
    remotes: VERMES_HYBRID.app.remotes.size,
    clientJoined: globalThis.VermesOnline.client.joined,
    code: globalThis.VermesOnline.client.code,
    uid: globalThis.VermesOnline.client.uid,
    hostUid: globalThis.VermesOnline.client.hostUid,
    isHost: globalThis.VermesOnline.client.isHost,
    inCount: globalThis.VermesOnline.client.inCount,
    onPeer: String(globalThis.VermesOnline.client.onPeer && globalThis.VermesOnline.client.onPeer.name),
    onPresence: String(globalThis.VermesOnline.client.onPresence && globalThis.VermesOnline.client.onPresence.name),
    onEvent: String(globalThis.VermesOnline.client.onEvent && globalThis.VermesOnline.client.onEvent.name),
  })`);
console.log('DIAG host   ', await diag(A));
console.log('DIAG guest  ', await diag(B));


/* ------------------ o verme do outro aparece? ----------------------- */

const remoteA = await A.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).length');
const remoteB = await B.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).length');
check('host ve o verme do convidado na arena', remoteA >= 1, 'remotos=' + remoteA);
check('convidado ve o verme do host na arena', remoteB >= 1, 'remotos=' + remoteB);

const namesA = await A.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).map((s) => s.name).join(",")');
const namesB = await B.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).map((s) => s.name).join(",")');
check('host ve o nome do convidado', /Bruno/.test(String(namesA)), 'nomes=' + namesA);
check('convidado ve o nome do host', /Ana/.test(String(namesB)), 'nomes=' + namesB);

/* -------------------------- movimento suave ------------------------- */

const pos1 = await A.evaluate(
  '(() => { const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote); return s ? [s.x, s.y] : null; })()',
);
await sleep(700);
const pos2 = await A.evaluate(
  '(() => { const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote); return s ? [s.x, s.y] : null; })()',
);
const moved = pos1 && pos2 ? Math.hypot(pos2[0] - pos1[0], pos2[1] - pos1[1]) : 0;
check('o verme remoto se move (posicao muda)', moved > 5, 'd=' + moved.toFixed(1) + 'px em 700ms');

/* quadros seguidos: o remoto nao pode ficar parado em todos */
const samples = await A.evaluate(`(async () => {
  const out = [];
  const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote);
  if (!s) return out;
  for (let i = 0; i < 30; i++) {
    out.push([s.x, s.y]);
    await new Promise((r) => setTimeout(r, 30));
  }
  return out;
})()`);
let steps = 0;
for (let i = 1; i < samples.length; i++) {
  if (Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1]) > 0.2) steps++;
}
check('remoto anda em varios quadros seguidos', steps >= 15, 'quadros com movimento=' + steps + '/29');

/* maior salto entre amostras de 30 ms (movimento nao pode ser brusco) */
let maxStep = 0;
for (let i = 1; i < samples.length; i++) {
  maxStep = Math.max(maxStep, Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1]));
}
check('remoto sem salto brusco entre quadros', maxStep < 60, 'maior passo=' + maxStep.toFixed(1) + 'px');

/* ---------------- sincronizacao de pontos e aparencia ----------------- */

await B.evaluate(
  '(() => { const p = VERMES_HYBRID.app.player; p.score = 4321; p.skin = 5; p.effect = "gelo"; p.face = "feliz"; return 1; })()',
);
await sleep(900);
const syncState = await A.evaluate(
  '(() => { const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote); return s ? { score: s.score, skin: s.skin, effect: s.effect, face: s.face } : null; })()',
);
const syncBscore = await B.evaluate('VERMES_HYBRID.app.player.score');
check(
  'pontuacao do remoto sincroniza',
  Boolean(syncState) && syncState.score >= 4321 && Math.abs(syncState.score - syncBscore) <= 40,
  'remoto=' + (syncState && syncState.score) + ' remetente=' + syncBscore,
);
check('skin do remoto sincroniza', Boolean(syncState) && syncState.skin === 5, 'skin=' + (syncState && syncState.skin));
check('efeito do remoto sincroniza', Boolean(syncState) && syncState.effect === 'gelo', 'fx=' + (syncState && syncState.effect));
check('rosto do remoto sincroniza', Boolean(syncState) && syncState.face === 'feliz', 'face=' + (syncState && syncState.face));

/* ------------- sem sinal (o outro pausou) e retomada ---------------- */

await B.evaluate('(() => { VERMES_HYBRID.app.pause(); return 1; })()');
await sleep(2200);
const stale = await A.evaluate(
  '(() => { const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote); return s ? s.stale === true : null; })()',
);
check('remoto sem pacote fica marcado como sem sinal', stale === true, 'stale=' + stale);

// afasta o convidado e retoma: o pacote volta depois de >700 ms de silencio,
// entao o remoto deve COLAR no alvo (antes deslizava pelo mapa).
await B.evaluate(
  '(() => { const p = VERMES_HYBRID.app.player; p.x += 800; p.y += 260; p.path = [{ x: p.x, y: p.y }]; VERMES_HYBRID.app.resume(); return 1; })()',
);
await sleep(140);
const snapPos = await A.evaluate(
  '(() => { const s = VERMES_HYBRID.app.arena.snakes.find((x) => x.remote); return s ? [s.x, s.y, s.stale === true] : null; })()',
);
const bp = await B.evaluate('(() => { const p = VERMES_HYBRID.app.player; return [p.x, p.y]; })()');
const err = snapPos && bp ? Math.hypot(snapPos[0] - bp[0], snapPos[1] - bp[1]) : 9999;
check('depois de um silencio o remoto cola no alvo (sem deslizar)', err < 60, 'erro=' + err.toFixed(1) + 'px');
check('marca de sem sinal sai quando os pacotes voltam', Boolean(snapPos) && snapPos[2] === false, 'stale=' + (snapPos && snapPos[2]));

/* ---------------- diagnostico da conexao (VERMES_DIAG) ----------------- */

const diagReady = async (p) =>
  await p.evaluate("Boolean(globalThis.VERMES_DIAG && typeof globalThis.VERMES_DIAG.state === 'function')");
await until(async () => await diagReady(A), 8000, 'VERMES_DIAG no host').catch(() => {});
await until(async () => await diagReady(B), 8000, 'VERMES_DIAG no convidado').catch(() => {});
check('diagnostico carregou nos dois aparelhos', (await diagReady(A)) && (await diagReady(B)));

const dA = await A.evaluate('JSON.stringify(VERMES_DIAG.state())');
const dB = await B.evaluate('JSON.stringify(VERMES_DIAG.state())');
const sA = JSON.parse(dA);
const sB = JSON.parse(dB);
console.log('DIAG2 host    ' + dA.slice(0, 240));
console.log('DIAG2 guest   ' + dB.slice(0, 240));

check('diag host: presenca 2', sA.presenca.n === 2, 'presence=' + sA.presenca.n);
check('diag host: 1 verme remoto na arena', sA.arena.remotos === 1, 'remotos=' + sA.arena.remotos);
check('diag host: veredito ok', /^ok:/.test(sA.veredito), sA.veredito);
check('diag host: pacotes recebidos > 0', sA.pacotes.total > 0, 'pacotes=' + sA.pacotes.total);
check('diag host: status e texto (nao funcao)', typeof sA.status === 'string' && sA.status.indexOf('function') < 0, JSON.stringify(sA.status).slice(0, 60));
check('diag convidado: presenca 2', sB.presenca.n === 2, 'presence=' + sB.presenca.n);
check('diag convidado: 1 verme remoto na arena', sB.arena.remotos === 1, 'remotos=' + sB.arena.remotos);
check('diag convidado: veredito ok', /^ok:/.test(sB.veredito), sB.veredito);

const txtA = await A.evaluate('VERMES_DIAG.text()');
const txtB = await B.evaluate('VERMES_DIAG.text()');
check('diag host lista o nome do convidado', /Bruno/.test(txtA), String(txtA).split('\n')[1]);
check('diag convidado lista o nome do host', /Ana/.test(txtB), String(txtB).split('\n')[1]);
check('diag host mostra o codigo da sala', String(txtA).indexOf(code) >= 0, 'code=' + code);

const btnVisible = await A.evaluate("(() => { const b = document.getElementById('v2-diag-btn'); return Boolean(b) && b.hidden === false; })()");
check('botao DIAG aparece com sala ativa', btnVisible === true);

await A.evaluate('VERMES_DIAG.show()');
const panel = await A.evaluate("(() => { const p = document.getElementById('v2-diag-panel'); return { ok: Boolean(p) && p.hidden === false, txt: (document.getElementById('v2-diag-text') || {}).textContent || '' }; })()");
check('painel do diagnostico abre', panel.ok === true);
check('painel mostra CONEXAO ONLINE e JOGADORES', /CONEXAO ONLINE/.test(panel.txt) && /JOGADORES/.test(panel.txt));
check('painel mostra o veredito real', /veredito: ok:/.test(panel.txt), String(panel.txt).split('\n')[1]);
await A.evaluate('VERMES_DIAG.close()');
const closed = await A.evaluate("(() => { const p = document.getElementById('v2-diag-panel'); return Boolean(p) && p.hidden === true; })()");
check('painel do diagnostico fecha', closed === true);

/* ---------------- os dois sobrevivem ao inicio da partida -------------- */

// Os bots sao LOCAIS de cada aparelho e andam sozinhos: um deles pode bater
// no jogador em 1 s de jogo (morte legitima, mas fora-escopo deste teste).
// Aqui eles sao neutralizados nos DOIS aparelhos para o teste ficar
// deterministico - o que se quer medir e a presenca/sincronia entre jogadores.
const clearBots = `(() => {
  for (const b of VERMES_HYBRID.app.arena.snakes) {
    if (!b.isPlayer && !b.remote) { b.kill('teste'); b.respawnTimer = 1e9; }
  }
  return 1;
})()`;
await A.evaluate(clearBots);
await B.evaluate(clearBots);

await sleep(1200);
const stA = await A.evaluate('VERMES_HYBRID.app.state');
const stB = await B.evaluate('VERMES_HYBRID.app.state');
check('host continua vivo depois do inicio', stA === 'playing', 'state=' + stA);
if (stA !== 'playing') {
  console.log(
    'DIAG morte do host:',
    await A.evaluate(
      `JSON.stringify({ cause: VERMES_HYBRID.app.player.deathCause, x: Math.round(VERMES_HYBRID.app.player.x), y: Math.round(VERMES_HYBRID.app.player.y), bots: VERMES_HYBRID.app.arena.snakes.filter((s) => !s.isPlayer && !s.remote).map((b) => [b.name, Math.round(Math.hypot(b.x - VERMES_HYBRID.app.player.x, b.y - VERMES_HYBRID.app.player.y))]).sort((a, b) => a[1] - b[1]).slice(0, 3) })`,
    ),
  );
}
check('convidado continua vivo depois do inicio', stB === 'playing', 'state=' + stB);

/* -------------------- queda de rede e reconexao ---------------------- */

await B.evaluate('(() => { try { globalThis.VermesOnline.client.ws.close(); } catch (e) {} return 1; })()');
await until(
  async () => await B.evaluate('globalThis.VermesOnline.client.joined === true'),
  25000,
  'reconexao do convidado',
);
check('convidado reconecta sozinho depois de cair a conexao', true);

await until(
  async () =>
    (await A.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).length')) === 1,
  15000,
  'remoto de volta no host',
).catch(() => {});
const backA = await A.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).length');
check('host volta a ver o convidado depois da reconexao', backA === 1, 'remotos=' + backA);

const presA = await A.evaluate('Object.keys(globalThis.VermesOnline.client.presence || {}).length');
check('lista de conectados se restaura depois da reconexao', presA === 2, 'presence=' + presA);

/* ------------------ saida de um jogador atualiza a lista ------------- */

await B.evaluate("globalThis.VermesOnline.client.leave()");
await sleep(1200);
const afterLeave = await A.evaluate('VERMES_HYBRID.app.arena.snakes.filter((s) => s.remote).length');
check('quando o convidado sai, o verme dele some', afterLeave === 0, 'remotos=' + afterLeave);

const diagAfter = await A.evaluate('JSON.stringify(VERMES_DIAG.state())');
const sAfter = JSON.parse(diagAfter);
check('diag host reflete a saida (presence=1)', sAfter.presenca.n === 1, 'presence=' + sAfter.presenca.n);
check('diag host veredito depois da saida', /so voce na sala/.test(sAfter.veredito), sAfter.veredito);

/* ---- convidado com conexao oscilando ainda entra em modo ONLINE ----- */

await B.evaluate('(() => { try { VERMES_HYBRID.exit(); } catch (e) {} return 1; })()');
await sleep(300);
await B.evaluate(
  "(() => { const c = globalThis.VermesOnline.client; c.code = 'ABC123'; c.joined = false; return c.code; })()",
);
await B.evaluate(
  "(() => { const b = document.getElementById('play-btn'); if (b) b.click(); return Boolean(b); })()",
);
await until(
  async () => (await B.evaluate('VERMES_HYBRID.app.state')) === 'playing',
  12000,
  'partida do convidado depois da oscilacao',
).catch(() => {});
const oscMode = await B.evaluate('VERMES_HYBRID.app.mode');
const oscHook = await B.evaluate('globalThis.VermesOnline.client.__v2hooked === true');
check('convidado com joined=false mas com sala entra ONLINE (nao solo)', oscMode === 'join', 'mode=' + oscMode);
check('net da V2 fica ligado mesmo com joined=false', oscHook === true);

/* ----------------------------- console ------------------------------ */

check('host sem erros no console', A.errors.length === 0, A.errors.slice(0, 2).join(' | '));
check('convidado sem erros no console', B.errors.length === 0, B.errors.slice(0, 2).join(' | '));

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');

for (const p of procs) {
  try {
    p.kill('SIGKILL');
  } catch {}
}
site.close();
mock.close();
process.exit(fail ? 1 : 0);
