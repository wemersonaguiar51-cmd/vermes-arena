/**
 * online-mock-test.mjs
 *
 * Testa o cliente ONLINE (site/assets/online-client.js) contra um servidor
 * Phoenix/Realtime FALSO, local, com dois clientes em contextos isolados.
 *
 * Nao substitui o teste real em dois aparelhos (o sandbox nao tem saida de
 * rede), mas valida o protocolo: auth anonima, join de canal privado,
 * presence_state/presence_diff, broadcast, sanitizacao, rate limit e
 * reconexao.
 *
 * Uso: node scripts/online-mock-test.mjs
 */
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const CLIENT = path.join(ROOT, 'site/assets/online-client.js');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8098;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 8000, label = 'condicao') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + label);
    await sleep(25);
  }
}

/* ------------------------------------------------------------------ */
/* Frames WebSocket minimos                                            */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/* Servidor falso                                                      */
/* ------------------------------------------------------------------ */

const rooms = new Map(); // code -> { host, players, secret }
const sockets = new Map(); // socket -> { uid, topic, meta, ref }
// violacoes do protocolo esperado pela migration 0001 v4
const protocol = [];
let heartbeats = 0;

function send(socket, frame) {
  try {
    socket.write(encodeFrame(JSON.stringify(frame)));
  } catch {}
}

function channelSockets(topic) {
  const out = [];
  for (const [sock, st] of sockets) if (st.topic === topic) out.push([sock, st]);
  return out;
}

function presenceStatePayload(topic) {
  const state = {};
  for (const [sock, st] of channelSockets(topic)) {
    state[st.uid] = { metas: [st.meta] };
  }
  return state;
}

function relay(topic, from, frame) {
  for (const [sock] of channelSockets(topic)) {
    if (sock === from) continue;
    send(sock, frame);
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const body = await new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null);
      } catch {
        resolve(null);
      }
    });
  });

  const json = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(obj === null ? '' : JSON.stringify(obj));
  };

  if (url.pathname === '/auth/v1/signup') {
    const uid = randomUUID();
    return json(200, {
      access_token: 'tok-' + uid,
      refresh_token: 'ref-' + uid,
      expires_in: 3600,
      user: { id: uid },
    });
  }

  if (url.pathname === '/auth/v1/token') {
    return json(200, {
      access_token: 'tok-refreshed',
      refresh_token: 'ref-refreshed',
      expires_in: 3600,
      user: { id: randomUUID() },
    });
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'POST') {
    if (!body || !/^[A-Z0-9]{6}$/.test(body.code || '')) return json(400, { message: 'bad code' });
    if (rooms.has(body.code)) return json(409, { message: 'duplicate' });
    rooms.set(body.code, {
      host: body.host_id,
      players: new Map(),
      secret: randomBytes(16).toString('hex'),
      status: 'waiting',
    });
    return json(201, null);
  }

  if (url.pathname === '/rest/v1/online_players' && req.method === 'POST') {
    const room = rooms.get(body?.room_code);
    // Igual ao PostgREST real quando a sala nao existe: violacao de FK.
    if (!room) {
      return json(409, {
        code: '23503',
        message:
          'insert or update on table "online_players" violates foreign key constraint "online_players_room_code_fkey"',
      });
    }
    room.players.set(body.id, body);
    return json(201, null);
  }

  if (url.pathname === '/rest/v1/online_players' && req.method === 'DELETE') {
    const id = (url.searchParams.get('id') || '').replace(/^eq\./, '');
    for (const room of rooms.values()) room.players.delete(id);
    return json(204, null);
  }

  if (url.pathname === '/rest/v1/rpc/online_room_topic' && req.method === 'POST') {
    const room = rooms.get((body && body.p_code) || '');
    return json(200, room ? room.secret : null);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'GET') {
    const code = (url.searchParams.get('code') || '').replace(/^eq\./, '');
    const room = rooms.get(code);
    return json(200, room ? [{ host_id: room.host, status: room.status || 'waiting' }] : []);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'PATCH') {
    const code = (url.searchParams.get('code') || '').replace(/^eq\./, '');
    const room = rooms.get(code);
    if (!room) return json(404, { code: 'PGRST116', message: 'no rows' });
    if (body && typeof body.status === 'string') room.status = body.status;
    return json(204, null);
  }

  if (url.pathname === '/rest/v1/online_rooms' && req.method === 'DELETE') {
    const code = (url.searchParams.get('code') || '').replace(/^eq\./, '');
    rooms.delete(code);
    return json(204, null);
  }

  json(404, { message: 'not found' });
});

server.on('upgrade', (req, socket) => {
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

  sockets.set(socket, { uid: '', topic: '', meta: {}, ref: '' });

  attachReader(socket, (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const st = sockets.get(socket);
    if (!st || !msg) return;

    if (msg.event === 'heartbeat') {
      if (msg.topic !== 'phoenix') protocol.push('heartbeat fora do topico phoenix: ' + msg.topic);
      heartbeats += 1;
      return send(socket, { topic: 'phoenix', event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: msg.ref });
    }

    if (msg.event === 'phx_join') {
      const cfg = msg.payload?.config || {};
      const topic = String(msg.topic || '');
      const secret = topic.startsWith('realtime:room:') ? topic.slice('realtime:room:'.length) : '';
      let room = null;
      for (const r of rooms.values()) if (r.secret === secret) room = r;
      if (!room) {
        protocol.push('join sem segredo de sala valido no topico: ' + topic);
        return send(socket, { topic, event: 'phx_reply', payload: { status: 'error', response: { reason: 'topico invalido' } }, ref: msg.ref });
      }
      if (cfg.private !== false) protocol.push('phx_join com private diferente de false');
      if (msg.payload && Object.prototype.hasOwnProperty.call(msg.payload, 'access_token')) {
        protocol.push('access_token no payload de phx_join');
      }
      st.uid = cfg.presence?.key || '';
      st.topic = msg.topic;
      st.meta = { name: 'anon', skin: 0, effect: '' };
      send(socket, { topic: msg.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: msg.ref });
      send(socket, { topic: msg.topic, event: 'presence_state', payload: presenceStatePayload(msg.topic), ref: null });
      relay(msg.topic, socket, {
        topic: msg.topic,
        event: 'presence_diff',
        payload: { joins: { [st.uid]: { metas: [st.meta] } }, leaves: {} },
        ref: null,
      });
      return;
    }

    if (msg.event === 'presence') {
      if (msg.payload?.event === 'track') {
        if (!st.topic || !st.uid) protocol.push('presence track antes do join confirmado');
        st.meta = msg.payload.payload || st.meta;
        relay(st.topic, socket, {
          topic: st.topic,
          event: 'presence_diff',
          payload: { joins: { [st.uid]: { metas: [st.meta] } }, leaves: {} },
          ref: null,
        });
      }
      return;
    }

    if (msg.event === 'broadcast') {
      relay(st.topic, socket, { topic: st.topic, event: 'broadcast', payload: msg.payload, ref: null });
    }
  });

  socket.on('close', () => {
    const st = sockets.get(socket);
    if (st && st.topic && st.uid) {
      relay(st.topic, socket, {
        topic: st.topic,
        event: 'presence_diff',
        payload: { joins: {}, leaves: { [st.uid]: { metas: [st.meta] } } },
        ref: null,
      });
    }
    sockets.delete(socket);
  });
});

await new Promise((r) => server.listen(PORT, HOST, r));

/* ------------------------------------------------------------------ */
/* Dois clientes isolados                                              */
/* ------------------------------------------------------------------ */

const source = readFileSync(CLIENT, 'utf8');
const base = 'http://' + HOST + ':' + PORT;

function makeClient() {
  const sandbox = {
    fetch: (...a) => fetch(...a),
    WebSocket: globalThis.WebSocket,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: globalThis.crypto,
    VERMES_ONLINE_CONFIG: { url: base, anonKey: 'test-anon-key' },
    console,
  };
  createContext(sandbox);
  runInContext(source, sandbox);
  return sandbox.VermesOnline;
}

const results = [];
const check = (label, ok, extra = '') => {
  results.push({ label, ok, extra });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  [' + extra + ']' : ''));
};

try {
  const A = makeClient();
  const B = makeClient();
  check('cliente pronto com URL+key', A.ready() === true);

  const receivedA = [];
  const receivedB = [];
  const presenceA = [];
  A.client.onPeer = (p) => receivedA.push(p);
  B.client.onPeer = (p) => receivedB.push(p);
  A.client.onPresence = (list) => presenceA.push(list);

  const code = await A.client.createRoom({ name: 'Anfitriao', skin: 3, effect: '', face: 'classico' });
  check('sala criada com codigo de 6 chars', /^[A-Z0-9]{6}$/.test(code), code);

  await waitFor(() => A.client.joined, 5000, 'join do host');
  check('connect() so resolve depois do phx_join confirmado', A.client.joined === true);

  /* heartbeat tem de ir no topico phoenix */
  const hbBefore = heartbeats;
  A.client.lastPong = 0;
  A.client.push('heartbeat', {}, 'phoenix');
  await waitFor(() => A.client.lastPong > 0, 5000, 'resposta do heartbeat');
  check('heartbeat no topico phoenix e respondido', heartbeats > hbBefore && A.client.lastPong > 0);

  await B.client.joinRoom(code.toLowerCase(), { name: 'Convidado', skin: 7 });
  await waitFor(() => B.client.joined, 5000, 'join do convidado');
  check('convidado entrou (codigo em minusculas normalizado)', B.client.joined === true);

  await waitFor(() => Object.keys(A.client.presence).length === 2, 5000, 'presence com 2');
  check('presence lista os 2 jogadores', Object.keys(A.client.presence).length === 2);

  const uidA = A.client.uid;
  const uidB = B.client.uid;
  check('uids anonimos distintos', uidA !== uidB && Boolean(uidA) && Boolean(uidB));

  /* broadcast de estado */
  A.client.lastSend = 0;
  A.client.sendState({ name: 'Anfitriao', skin: 3, effect: '', x: 100, y: -200, angle: 1.5, lengthPx: 320, score: 900, boosting: true });
  await waitFor(() => receivedB.length > 0, 5000, 'broadcast do host');
  const got = receivedB[0];
  check('convidado recebeu o estado do host', got && got.id === uidA && got.x === 100 && got.y === -200 && got.boosting === true);

  /* sanitizacao de payload hostil vindo pela rede */
  B.client.push('broadcast', {
    type: 'broadcast',
    event: 'state',
    payload: {
      i: 'atacante',
      n: '\u0000<h1>x</h1>\u001b' + 'a'.repeat(80),
      sk: 1e9,
      fx: 'nao-existe',
      x: 1e12,
      y: -1e12,
      a: 999,
      l: 999999,
      sc: 1e15,
      b: 'sim',
    },
  });
  await waitFor(() => receivedA.length > 0, 5000, 'broadcast sanitizado');
  const hostile = receivedA[0];
  check(
    'payload hostil sanitizado',
    hostile.name.length <= 14 &&
      !/[\u0000-\u001f]/.test(hostile.name) &&
      hostile.skin === 63 &&
      hostile.effect === '' &&
      hostile.x <= 1e7 &&
      hostile.lengthPx === 6000 &&
      hostile.score === 99999999 &&
      hostile.boosting === false,
    JSON.stringify({ n: hostile.name, sk: hostile.skin, l: hostile.lengthPx }),
  );

  /* rate limit de entrada (240 msg/s depois do sync de estado a 16 Hz) */
  const before = receivedA.length;
  for (let i = 0; i < 400; i++) {
    B.client.push('broadcast', { type: 'broadcast', event: 'state', payload: { i: uidB, n: 'spam', sk: 1, x: 0, y: 0, a: 0, l: 150, sc: 0, b: false } });
  }
  await sleep(400);
  const got200 = receivedA.length - before;
  check('rate limit de entrada corta rajada', got200 > 0 && got200 <= 240, got200 + ' de 400 aceitos');

  /* reconexao */
  const joinedBefore = A.client.joined;
  const ws = A.client.ws;
  A.client.closing = false;
  ws.close();
  await sleep(300);
  check('host marcou queda', A.client.joined === false, 'joined antes=' + joinedBefore);
  await waitFor(() => A.client.joined, 8000, 'reconexao do host');
  check('host reconectou e reentrou sozinho', A.client.joined === true);

  /* inicio da partida: so o anfitriao marca a sala e avisa os outros */
  const eventsA = [];
  const eventsB = [];
  A.client.onEvent = (ev, p) => eventsA.push({ ev, p });
  B.client.onEvent = (ev, p) => eventsB.push({ ev, p });

  check(
    'somente o anfitriao e reconhecido como host',
    A.client.isHost === true && B.client.isHost === false,
  );

  let deniedErr = null;
  try {
    await B.client.setRoomStatus('playing');
  } catch (e) {
    deniedErr = e;
  }
  check(
    'convidado nao consegue marcar a sala como playing',
    Boolean(deniedErr) && deniedErr.status === 403,
    deniedErr ? deniedErr.code : 'nao lancou erro',
  );

  const applied = await A.client.setRoomStatus('playing');
  check(
    'anfitriao marca a sala como playing no banco',
    applied === 'playing' && rooms.get(code).status === 'playing',
    rooms.get(code).status,
  );

  const sent = A.client.emit('start', { h: A.client.uid, t: Date.now() });
  await waitFor(() => eventsB.length > 0, 5000, 'evento start no convidado');
  check(
    'convidado recebe o aviso de inicio do anfitriao',
    sent === true && eventsB[0].ev === 'start' && eventsB[0].p.h === A.client.uid,
  );

  /* evento fora da lista branca nao chega ao callback */
  const beforeUnknown = eventsB.length;
  A.client.emit('hack', { x: 1 }); // bloqueado no emit
  A.client.push('broadcast', { type: 'broadcast', event: 'hack', payload: { x: 1 } });
  await sleep(300);
  check('evento fora da lista branca e ignorado', eventsB.length === beforeUnknown);

  /* saida */
  await B.client.leave();
  await waitFor(() => Object.keys(A.client.presence).length === 1, 5000, 'presence com 1 apos saida');
  check('saida do convidado limpa a presence', Object.keys(A.client.presence).length === 1);

  /* codigo inexistente: erro amigavel e com o passo marcado (nao erro cru) */
  let joinErr = null;
  try {
    await B.client.joinRoom('ZZZZZZ', { name: 'Convidado', skin: 7 });
  } catch (e) {
    joinErr = e;
  }
  check(
    'codigo inexistente -> mensagem amigavel com passo player',
    Boolean(joinErr) && /sala inexistente/i.test(joinErr.message) && joinErr.step === 'player',
    joinErr ? joinErr.message + ' / step=' + joinErr.step : 'nao lancou erro',
  );

  check('protocolo do join conforme a v4 (publico, sem token, topico secreto)', protocol.length === 0, protocol.join('; '));

  A.client.close();
} catch (err) {
  check('execucao do teste', false, err.message);
}

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' verificacoes passaram');
server.close();
sockets.forEach((_, s) => s.destroy());
process.exit(failed.length ? 1 : 0);
