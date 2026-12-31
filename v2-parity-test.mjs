/*
 * scripts/v2-parity-test.mjs
 *
 * Teste de PARIDADE da v2 em Chromium real via CDP.
 *
 * A pagina /v2/index.html carrega os modulos REAIS do jogo antigo
 * (global-chat.js, admin-auth.js, profile-extra.js) atraves da ponte
 * v2/parity/bridge.js. Aqui se prova que eles funcionam de verdade contra um
 * Supabase falso com o mesmo protocolo (auth anonima, PostgREST/RPC e
 * WebSocket do Realtime).
 *
 * Cobre: moedas/XP/nivel nas chaves antigas, missao comendo de verdade,
 * liquido da morte (recorde + ranking), loja pelo catalogo do servidor,
 * recompensa diaria, sincronizacao profile_sync, chat global lendo do banco,
 * selo de dono por hash, poderes de admin vindos do servidor e o bloco de
 * foto/selo injetado no painel Configuracoes.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const HOST = ['127', '0', '0', '1'].join('.');
const PORT = 8113; // site estatico (raiz do projeto)
const FAKE_PORT = 8114; // Supabase falso
const DBG = 9349;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const OWNER_EMAIL = 'dono@vermes.test';
const OWNER_HASH = crypto.createHash('sha256').update(OWNER_EMAIL).digest('hex');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Supabase falso                                                      */
/* ------------------------------------------------------------------ */

const seen = { rpc: {}, chatInserts: [], sync: null };

function fakeHandler(req, res) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors).end();
    return;
  }
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (code, data) => {
      res.writeHead(code, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const p = url.pathname;

    if (p === '/auth/v1/signup') {
      return json(200, {
        access_token: 'tok-anon',
        refresh_token: 'ref-anon',
        expires_in: 3600,
        user: { id: 'uid-test' },
      });
    }
    if (p === '/auth/v1/user') {
      return json(200, { id: 'uid-owner', email: OWNER_EMAIL });
    }
    if (p.startsWith('/rest/v1/rpc/')) {
      const name = p.slice('/rest/v1/rpc/'.length);
      seen.rpc[name] = (seen.rpc[name] || 0) + 1;
      let args = {};
      try {
        args = JSON.parse(body || '{}');
      } catch (e) {}
      if (name === 'owner_email_hash') return json(200, OWNER_HASH);
      if (name === 'owner_claim') return json(200, true);
      if (name === 'my_powers') {
        return json(200, { admin: true, badges: ['verified', 'vip'], role: 'owner' });
      }
      if (name === 'profile_sync') {
        seen.sync = args.p || null;
        return json(200, seen.sync || {});
      }
      if (name === 'shop_catalog') {
        return json(200, [
          { id: 'magnet', name: 'Ima', price: 300, stock: 5, enabled: true },
          { id: 'multi', name: 'Multiplicador x2', price: 500, stock: 5, enabled: true },
        ]);
      }
      if (name === 'admin_list_players') return json(200, []);
      return json(404, { code: 'PGRST202', message: 'function ' + name + ' not found' });
    }
    if (p === '/rest/v1/chat_messages') {
      if (req.method === 'POST') {
        try {
          seen.chatInserts.push(JSON.parse(body || '{}'));
        } catch (e) {}
        res.writeHead(201, { ...cors, 'content-type': 'application/json' });
        return res.end('[]');
      }
      return json(200, [
        {
          id: 7,
          uid: 'uid-outro',
          name: 'OutroJogador',
          skin: 2,
          body: 'mensagem que veio do banco',
          created_at: new Date().toISOString(),
          verified: false,
          claim: false,
        },
      ]);
    }
    if (p === '/rest/v1/player_photos') return json(200, []);
    if (p.startsWith('/rest/v1/online_players')) return json(200, []);
    if (p.startsWith('/rest/v1/online_rooms')) return json(200, []);
    return json(404, { message: 'not found' });
  });
}

const fake = createServer(fakeHandler);
// WebSocket do Realtime: aceita o handshake e nao manda nada (sem erro no console)
fake.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n',
  );
});
await new Promise((r) => fake.listen(FAKE_PORT, HOST, r));

/* ------------------------------------------------------------------ */
/* site estatico (aponta online-config para o Supabase falso)           */
/* ------------------------------------------------------------------ */

const server = createServer(async (req, res) => {
  let uri = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (uri.endsWith('/')) uri += 'index.html';
  if (uri.endsWith('/online-config.js')) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(
      'globalThis.VERMES_ONLINE_CONFIG = ' +
        JSON.stringify({ url: `http://${HOST}:${FAKE_PORT}`, anonKey: 'test-key', siteUrl: 'http://x/' }) +
        ';',
    );
    return;
  }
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

/* ------------------------------------------------------------------ */
/* Chromium + CDP                                                      */
/* ------------------------------------------------------------------ */

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/v2-parity-${process.pid}-${Date.now()}`,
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
// UA de WebView Android: e o cenario do APK (onde o selo local vale)
await send(
  'Emulation.setUserAgentOverride',
  {
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; SM-A536E) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36; wv',
  },
  sessionId,
);

// Sessao Google simulada (como se o login OAuth tivesse voltado): e o que faz
// admin-auth.js chamar loadUser -> my_powers. Sem ela, nada de poderes.
await send(
  'Page.addScriptToEvaluateOnNewDocument',
  {
    source: `try { localStorage.setItem('vermes.auth.session.v1', JSON.stringify({ access_token: 'tok-owner', refresh_token: 'ref-owner', uid: 'uid-owner', email: '${OWNER_EMAIL}', expires_at: Date.now() + 3600000 })); } catch (e) {}`,
  },
  sessionId,
);

await send('Page.navigate', { url: `http://${HOST}:${PORT}/v2/index.html` }, sessionId);

async function ev(body) {
  const r = await send(
    'Runtime.evaluate',
    { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (r.exceptionDetails) {
    throw new Error(
      'eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text),
    );
  }
  return r.result ? r.result.value : undefined;
}

let pass = 0;
let fail = 0;
function check(name, ok, info) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? '  [' + info + ']' : ''}`);
}

/* ------------------------------------------------------------------ */
/* casos                                                               */
/* ------------------------------------------------------------------ */

await waitFor(async () => await ev('return Boolean(globalThis.__v2Ready)'), 20000, 'boot v2');

const mods = await ev(`
  return {
    chat: typeof globalThis.VERMES_CHAT,
    admin: typeof globalThis.VERMES_ADMIN,
    profile: typeof globalThis.VERMES_PROFILE,
    econ: typeof globalThis.VermesEconomy,
    bridge: Boolean(globalThis.VERMES_BRIDGE && globalThis.VERMES_BRIDGE.ui.sheet),
  };
`);
check('modulos reais carregados (chat/admin/perfil)', mods.chat === 'object' && mods.admin === 'object' && mods.profile === 'object', JSON.stringify(mods));
check('ponte de paridade ativa (bridge + sheet)', mods.bridge === true && mods.econ === 'object');

/* 1. moedas e nivel nas MESMAS chaves do jogo antigo */
const money = await ev(`
  // estado limpo: o teste precisa ser deterministico
  for (const k of Object.keys(localStorage)) if (k.indexOf('va.') === 0) localStorage.removeItem(k);
  localStorage.setItem('va.coins', '1234');
  localStorage.setItem('va.best', '2400');
  VermesEconomy.paint();
  return {
    coins: document.getElementById('v2-coins').textContent,
    level: document.getElementById('v2-level').textContent,
    econLevel: VermesEconomy.state.level(),
    econCoins: VermesEconomy.state.coins(),
  };
`);
check('moedas vem de va.coins (paridade de dados)', money.coins === '1234' && money.econCoins === 1234, money.coins);
check('nivel = 1 + floor(best/1200)', money.econLevel === 3 && money.level === '3', 'level=' + money.econLevel);

/* 2. missao: comer de verdade (arena.onEat do motor v2) */
const quest = await ev(`
  __v2.start('solo');
  __v2.pause();                     // congela o jogo: so as chamadas do teste contam
  const p = __v2.player;
  const before = VermesEconomy.state.quest();
  const coinsBefore = VermesEconomy.state.coins();
  for (let i = 0; i < 80; i++) __v2.arena.onEat(p, { value: 2 });
  const after = VermesEconomy.state.quest();
  return {
    before: before,
    level: after.level,
    progress: after.progress,
    coinsDelta: VermesEconomy.state.coins() - coinsBefore,
    stored: localStorage.getItem('va.questLevel'),
  };
`);
check(
  'missao completa ao comer 80 guloseimas',
  quest.level === quest.before.level + 1 && quest.progress === 0,
  JSON.stringify(quest),
);
check('missao paga 120 moedas', quest.coinsDelta === 120, quest.coinsDelta);

/* 3. morte: recorde, ranking e moedas */
const death = await ev(`
  const before = VermesEconomy.state.coins();
  const recsBefore = VermesEconomy.state.records().length;
  VermesEconomy.settle(900);
  return {
    best: VermesEconomy.state.best(),
    recsDelta: VermesEconomy.state.records().length - recsBefore,
    coinsDelta: VermesEconomy.state.coins() - before,
  };
`);
check('morte grava recorde e entrada no ranking', death.best === 2400 && death.recsDelta === 1, JSON.stringify(death));
check('morte paga moedas (score/2)', death.coinsDelta === 450, death.coinsDelta);

/* 4. loja: catalogo do SERVIDOR (shop_catalog) e compra real */
const shop = await ev(`
  VermesEconomy.open('shop');
  await new Promise((r) => setTimeout(r, 900));
  const body = document.getElementById('sheet-body');
  const text = body ? body.textContent : '';
  const src = (text.match(/Catalogo: ([^.]+)/) || [])[1] || '';
  const btn = [...body.querySelectorAll('button')].find((b) => b.textContent === 'Comprar');
  const before = VermesEconomy.state.coins();
  const abBefore = VermesEconomy.state.abilities().magnet;
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 400));
  return {
    title: document.getElementById('sheet-title').textContent,
    src,
    hasBuy: Boolean(btn),
    before,
    after: VermesEconomy.state.coins(),
    abDelta: VermesEconomy.state.abilities().magnet - abBefore,
  };
`);
check('painel Loja abre pelo menu', shop.title === 'Loja');
check('catalogo veio do servidor (shop_catalog)', /servidor/.test(shop.src), shop.src);
check(
  'compra debita moedas e entrega a habilidade',
  shop.after === shop.before - 300 && shop.abDelta === 1,
  JSON.stringify({ b: shop.before, a: shop.after, ab: shop.abDelta }),
);

/* 5. recompensa diaria (uma vez por dia) */
const daily = await ev(`
  const storedBefore = localStorage.getItem('va.daily');
  localStorage.removeItem('va.daily');
  const coinsBefore = VermesEconomy.state.coins();
  const a = VermesEconomy.claimDaily();
  const b = VermesEconomy.claimDaily();
  return {
    storedBefore,
    first: a,
    second: b,
    coinsDelta: VermesEconomy.state.coins() - coinsBefore,
    stored: localStorage.getItem('va.daily'),
  };
`);
check(
  'recompensa diaria: 1x e depois recusa',
  /Recompensa diaria/.test(daily.first) && /ja pegou/.test(daily.second) && daily.coinsDelta === 250,
  JSON.stringify(daily),
);

/* 6. sincronizacao profile_sync (RPC real) com as chaves do jogo */
const sync = await ev(`
  const r = await VermesEconomy.sync();
  return { last: r, payload: VermesEconomy.payload().p };
`);
check('profile_sync chamado e respondeu ok', sync.last === 'ok', sync.last);
check(
  'payload do sync leva as chaves antigas',
  sync.payload &&
    typeof sync.payload.coins === 'number' &&
    typeof sync.payload.best === 'number' &&
    Array.isArray(sync.payload.records) &&
    typeof sync.payload.abilities === 'object',
  Object.keys(sync.payload || {}).slice(0, 6).join(','),
);

/* 7. chat global: le do banco e envia de verdade */
const chat = await ev(`
  document.getElementById('chat-global-btn').click();
  await new Promise((r) => setTimeout(r, 1200));
  const list = document.getElementById('chat-list');
  const seen = list ? list.textContent : '';
  const ta = document.querySelector('#sheet-body textarea, #sheet-body input[type=text]');
  let sent = false;
  if (ta) {
    ta.value = 'oi do teste';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = [...document.querySelectorAll('#sheet-body button')].find((b) => /ENVIAR/i.test(b.textContent));
    if (btn) { btn.click(); sent = true; }
    await new Promise((r) => setTimeout(r, 800));
  }
  return { title: document.getElementById('sheet-title').textContent, seen, sent };
`);
check('chat global abre pelo botao', chat.title === 'Chat global', chat.title);
check('chat mostra a mensagem que veio do banco', /mensagem que veio do banco/.test(chat.seen), chat.seen.slice(0, 40));
check('chat enviou a mensagem (POST real)', seen.chatInserts.length > 0, 'inserts=' + seen.chatInserts.length);

/* 8. selo de dono por hash + injecao no painel Configuracoes */
const badge = await ev(`
  localStorage.setItem('va.email', '${OWNER_EMAIL}');
  localStorage.setItem('va.owner', '${OWNER_HASH}');
  localStorage.setItem('va.owner.src', 'server');
  await VermesEconomy.sync();
  await globalThis.VERMES_PROFILE.refreshOwner();
  const b = document.getElementById('home-badge');
  VermesEconomy.open('settings');
  await new Promise((r) => setTimeout(r, 300));
  const body = document.getElementById('sheet-body');
  return {
    badgeHidden: b ? b.hidden : null,
    status: (document.getElementById('pe-badge-status') || {}).textContent || '',
    photoBox: Boolean(body && body.querySelector('.pe-photo')),
    title: document.getElementById('sheet-title').textContent,
  };
`);
check('selo de dono acende com o hash oficial', badge.badgeHidden === false, 'hidden=' + badge.badgeHidden);
check('status do selo diz ATIVO', /ATIVO/.test(badge.status), badge.status.slice(0, 40));
check('painel Configuracoes recebe o bloco de foto (modulo real)', badge.photoBox === true && badge.title === 'Configuracoes');

/* 9. poderes administrativos vindos do SERVIDOR (my_powers) */
const adm = await ev(`
  const ok = await new Promise((resolve) => {
    const t0 = Date.now();
    (function loop() {
      if (document.getElementById('admin-chip') || Date.now() - t0 > 6000) return resolve(Boolean(document.getElementById('admin-chip')));
      setTimeout(loop, 120);
    })();
  });
  const st = globalThis.VERMES_ADMIN && globalThis.VERMES_ADMIN.status ? globalThis.VERMES_ADMIN.status() : null;
  return { chip: ok, admin: st && st.admin, rpcMyPowers: ${JSON.stringify(seen.rpc.my_powers || 0)} };
`);
check('poderes de admin vem do servidor -> chip ADMIN', adm.admin === true || adm.chip === true, JSON.stringify(adm));
check('RPC my_powers foi chamada', (seen.rpc.my_powers || 0) > 0, 'chamadas=' + (seen.rpc.my_powers || 0));
check('RPC owner_email_hash foi chamada', (seen.rpc.owner_email_hash || 0) > 0, 'chamadas=' + (seen.rpc.owner_email_hash || 0));

/* 10. nada de erro no console */
check('zero excecoes / erros de console', errors.length === 0, errors.slice(0, 2).join(' | '));

console.log(`\n${pass} PASS / ${fail} FAIL`);
chrome.kill('SIGKILL');
server.close();
fake.close();
process.exit(fail === 0 ? 0 : 1);
