/**
 * admin-test.mjs
 *
 * Teste do PROPRIETARIO/ADMIN em navegador real (Chromium headless via CDP)
 * contra um Supabase FALSO.
 *
 * O que e provado:
 *   1. Sem login Google -> nao e admin, nao existe chip ADMIN, o selo do
 *      lobby fica ESCONDIDO mesmo que alguem force o e-mail do dono no
 *      localStorage (o check local do bundle nao vale mais).
 *   2. Clicar no ADM local sem ser admin e bloqueado (o clique nem chega ao
 *      handler do jogo).
 *   3. Com a sessao Google do dono -> my_powers devolve admin=true, o chip
 *      ADMIN aparece, o selo do lobby acende.
 *   4. O painel administrativo abre, lista jogadores e chama as RPCs
 *      (admin_grant_badge / admin_set_coins) - e o servidor falso RECUSA
 *      essas mesmas RPCs quando o token nao e do dono (prova que a barreira
 *      esta no servidor, nao no botao).
 *   5. O dono continua conseguindo abrir o painel ADM local.
 *   6. Chat global e botao ONLINE continuam funcionando (nada quebrado).
 *
 * LIMITE CONHECIDO: nao e o Supabase real (o sandbox nao tem saida HTTPS) e
 * nao sao celulares fisicos. O protocolo HTTP/RPC e o mesmo do cliente.
 *
 * Uso: node scripts/admin-test.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.join(ROOT, 'site');
const HOST = ['127', '0', '0', '1'].join('.');
const PORT_SITE = 8097;
const PORT_MOCK = 8103;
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

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) { pass += 1; console.log(`PASS  ${label}${extra ? '  [' + extra + ']' : ''}`); }
  else { fail += 1; console.log(`FAIL  ${label}${extra ? '  [' + extra + ']' : ''}`); }
}

/* ------------------------------------------------------------------ */
/* Supabase falso                                                     */
/* ------------------------------------------------------------------ */

const OWNER_UID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const GUEST_UID = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const OWNER_MAIL = 'dono@exemplo.com';
const OWNER_MAIL_HASH = createHash('sha256').update(OWNER_MAIL.trim().toLowerCase()).digest('hex');

const tokens = new Map([
  ['tok-owner', { uid: OWNER_UID, email: OWNER_MAIL }],
  ['tok-guest', { uid: GUEST_UID, email: null }],
]);

const players = [
  { uid: GUEST_UID, name: 'Convidado', coins: 300, badges: [], online: true, last_seen: new Date().toISOString() },
  { uid: OWNER_UID, name: 'Dono', coins: 900, badges: [], online: false, last_seen: new Date().toISOString() },
];

const calls = [];
let anonSeq = 0;
let googleEnabled = false;   // provedor Google: desligado ate o teste ligar
const profileCalls = [];
const handoffs = new Map();     // nonce -> code (ponte navegador -> app)     // payloads recebidos em profile_sync

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

const mock = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    });
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://' + HOST);
  const p = url.pathname;

  let raw = '';
  for await (const c of req) raw += c;
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }

  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const who = tokens.get(token) || null;

  calls.push({ path: p, token: who ? (who.uid === OWNER_UID ? 'owner' : 'guest') : 'anon' });

  // ---- auth
  if (p === '/auth/v1/signup') {
    anonSeq += 1;
    const uid = 'cccccccc-3333-4333-8333-' + String(anonSeq).padStart(12, '0');
    return json(res, 200, {
      access_token: 'tok-anon-' + anonSeq,
      refresh_token: 'ref-anon-' + anonSeq,
      expires_in: 3600,
      user: { id: uid },
    });
  }
  if (p === '/auth/v1/user') {
    if (!who) return json(res, 401, { message: 'invalid token' });
    return json(res, 200, {
      id: who.uid,
      email: who.email,
      user_metadata: { full_name: 'Dono Vermes', name: 'Dono Vermes' },
    });
  }
  // Troca do code (grant_type=pkce) usada pelo login Google no navegador
  // externo do app. Devolve a sessao do dono quando o verifier vem junto.
  if (p === '/auth/v1/token') {
    if (!body || !body.auth_code || !body.code_verifier) {
      return json(res, 400, { error: 'invalid_grant', error_description: 'missing code or verifier' });
    }
    if (body.auth_code === 'CODE-EXPIRADO') {
      return json(res, 400, { error: 'invalid_grant', error_description: 'invalid flow state' });
    }
    return json(res, 200, {
      access_token: 'tok-owner',
      refresh_token: 'ref-owner-pkce',
      expires_in: 3600,
      user: { id: OWNER_UID, email: OWNER_MAIL },
    });
  }
  if (p === '/auth/v1/logout') return json(res, 204, {});

  // ---- Google OAuth (o preflight do login bate aqui)
  if (p === '/auth/v1/authorize') {
    if (!googleEnabled) {
      return json(res, 400, {
        code: 400,
        error_code: 'validation_failed',
        msg: 'Unsupported provider: provider is not enabled',
      });
    }
    res.writeHead(302, {
      location: 'https://accounts.google.com/o/oauth2/v2/auth',
      'access-control-allow-origin': '*',
    });
    res.end();
    return;
  }

  // ---- chat (so para o teste de nao-regressao)
  if (p === '/rest/v1/chat_messages' && req.method === 'GET') return json(res, 200, []);

  // ---- RPCs
  if (p.startsWith('/rest/v1/rpc/')) {
    const name = p.slice('/rest/v1/rpc/'.length);
    const isOwner = Boolean(who && who.uid === OWNER_UID);

    if (name === 'owner_email_hash') {
      // so o hash do e-mail oficial (nunca o e-mail)
      return json(res, 200, OWNER_MAIL_HASH);
    }
    if (name === 'owner_claim') {
      return json(res, 200, isOwner);
    }
    if (name === 'my_powers') {
      return json(res, 200, {
        uid: who ? who.uid : null,
        admin: isOwner,
        role: isOwner ? 'owner' : '',
        email: who && who.email ? who.email : '',
        confirmed: Boolean(who && who.email),
        badges: [],
        coins: 0,
      });
    }
    if (name === 'shop_catalog') return json(res, 200, []);
    if (name === 'oauth_handoff_put') {
      handoffs.set(String(body.p_nonce || ''), String(body.p_code || ''));
      return json(res, 200, true);
    }
    if (name === 'oauth_handoff_take') {
      const key = String(body.p_nonce || '');
      const v = handoffs.get(key);
      if (!v) return json(res, 200, null);
      handoffs.delete(key);
      return json(res, 200, v);
    }
    if (name === 'profile_sync') {
      if (!who) return json(res, 403, { code: '42501', message: 'progresso exige sessao' });
      profileCalls.push(body && body.p ? body.p : null);
      // ecoa o payload: nada muda, entao o cliente nao recarrega a pagina
      return json(res, 200, body && body.p ? body.p : {});
    }

    // Tudo abaixo e administrativo: o servidor recusa quem nao e owner.
    if (name === 'admin_list_players') {
      if (!isOwner) return json(res, 403, { code: '42501', message: 'acesso restrito ao administrador' });
      return json(res, 200, players);
    }
    if (name === 'admin_grant_badge') {
      if (!isOwner) return json(res, 403, { code: '42501', message: 'acesso restrito ao administrador' });
      const target = players.find((x) => x.uid === body.p_uid);
      if (target && !target.badges.includes(body.p_badge)) target.badges.push(body.p_badge);
      return json(res, 204, {});
    }
    if (name === 'admin_revoke_badge') {
      if (!isOwner) return json(res, 403, { code: '42501', message: 'acesso restrito ao administrador' });
      const target = players.find((x) => x.uid === body.p_uid);
      if (target) target.badges = target.badges.filter((b) => b !== body.p_badge);
      return json(res, 204, {});
    }
    if (name === 'admin_set_coins') {
      if (!isOwner) return json(res, 403, { code: '42501', message: 'acesso restrito ao administrador' });
      const target = players.find((x) => x.uid === body.p_uid);
      if (target) target.coins = body.p_coins;
      return json(res, 200, body.p_coins);
    }
    if (name === 'admin_save_shop_item') {
      if (!isOwner) return json(res, 403, { code: '42501', message: 'acesso restrito ao administrador' });
      return json(res, 204, {});
    }
    return json(res, 404, { code: 'PGRST202', message: 'function not found: ' + name });
  }

  return json(res, 404, { code: 'PGRST205', message: 'nao encontrado' });
});

await new Promise((r) => mock.listen(PORT_MOCK, HOST, r));

const site = createServer(async (req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u.endsWith('/')) u += 'index.html';
  if (u === '/assets/online-config.js') {
    const cfg =
      'globalThis.VERMES_ONLINE_CONFIG = ' +
      JSON.stringify({ url: `http://${HOST}:${PORT_MOCK}`, anonKey: 'test-anon-key', siteUrl: 'https://skzixekfwj.secvibecloud.com/' }) +
      ';\n';
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(cfg);
    return;
  }
  const f = path.join(DIR, u);
  if (!f.startsWith(DIR)) return res.writeHead(403).end();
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
/* Chromium + CDP                                                     */
/* ------------------------------------------------------------------ */

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
  `--remote-debugging-port=${DBG}`,
  `--user-data-dir=/tmp/admin-test-${process.pid}`,
  'about:blank',
], { stdio: 'ignore' });

async function waitFor(fn, ms = 20000, label = 'condicao') {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + label);
    await sleep(80);
  }
}

const pageTarget = await waitFor(async () => {
  const r = await fetch(`http://${HOST}:${DBG}/json/list`);
  const list = await r.json();
  return list.find((t) => t.type === 'page');
}, 20000, 'devtools');

const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});

let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
function send(method, params = {}) {
  seq += 1;
  const id = seq;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const sid = undefined;

await send('Page.enable');
await send('Runtime.enable');

const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
  if (r.result && r.result.exceptionDetails) {
    throw new Error('excecao: ' + JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails));
  }
  return r.result && r.result.result ? r.result.result.value : undefined;
};

const SITE = `http://${HOST}:${PORT_SITE}/index.html`;

async function goto() {
  await send('Page.navigate', { url: SITE }, sid);
  await waitFor(async () => await ev('Boolean(globalThis.VERMES_ADMIN && globalThis.VERMES_ADMIN.status)'), 20000, 'boot');
}

/* ------------------------------------------------------------------ */
/* 1. Visitante (sem login Google) com e-mail do dono no localStorage  */
/* ------------------------------------------------------------------ */

await goto();

// Simula o ataque antigo: por o e-mail do dono no localStorage e pedir o
// refresh do lobby. O selo NAO pode acender.
await ev(`(() => {
  try {
    localStorage.setItem('vermes.online.session.v1', JSON.stringify({}));
    localStorage.setItem('vermes.auth.session.v1', '');
    localStorage.setItem('va.email', ${JSON.stringify(OWNER_MAIL)});
  } catch (e) {}
  return true;
})()`);

await goto();

const guestStatus = await ev('globalThis.VERMES_ADMIN.status()');
check('visitante nao e admin', guestStatus && guestStatus.admin === false, JSON.stringify(guestStatus && { admin: guestStatus.admin, signed: guestStatus.signed }));
check('visitante nao tem chip ADMIN', (await ev('Boolean(document.getElementById("admin-chip"))')) === false);

// O bundle acende o selo por e-mail local; o observador precisa apagar.
await ev(`(() => {
  const b = document.getElementById('home-badge');
  if (b) b.hidden = false;
  return true;
})()`);
await sleep(250);
const badgeAfterForce = await ev('document.getElementById("home-badge") ? document.getElementById("home-badge").hidden : null');
check('selo do lobby nao acende com e-mail forcado no cliente', badgeAfterForce === true, 'hidden=' + badgeAfterForce);

// ADM local bloqueado para visitante
const blocked = await ev(`(() => {
  window.__admSpy = 0;
  const b = document.getElementById('adm-home-btn');
  if (!b) return 'sem-botao';
  b.addEventListener('click', () => { window.__admSpy += 1; });
  b.click();
  return window.__admSpy;
})()`);
check('clique no ADM local e bloqueado para visitante', blocked === 0, 'spy=' + blocked);

/* ------------------------------------------------------------------ */
/* 2. Sessao do dono: poderes do servidor, chip, selo, painel         */
/* ------------------------------------------------------------------ */

await ev(`(() => {
  localStorage.setItem('vermes.auth.session.v1', JSON.stringify({
    access_token: 'tok-owner',
    refresh_token: '',
    expires_at: Date.now() + 3600000,
    uid: ${JSON.stringify(OWNER_UID)},
    email: ${JSON.stringify(OWNER_MAIL)},
  }));
  return true;
})()`);

await goto();
await waitFor(async () => (await ev('globalThis.VERMES_ADMIN.status().admin')) === true, 10000, 'admin');

const ownerStatus = await ev('globalThis.VERMES_ADMIN.status()');
check('dono vem como admin do servidor', ownerStatus.admin === true, JSON.stringify(ownerStatus && { admin: ownerStatus.admin, role: ownerStatus.role }));
check('owner_claim foi chamado na carga', calls.some((c) => c.path === '/rest/v1/rpc/owner_claim' && c.token === 'owner'));

await sleep(200);
check('chip ADMIN aparece para o dono', (await ev('Boolean(document.getElementById("admin-chip"))')) === true);

const badgeOwner = await ev('document.getElementById("home-badge") ? document.getElementById("home-badge").hidden : null');
check('selo do lobby aceso para o dono', badgeOwner === false, 'hidden=' + badgeOwner);

// Abre o painel administrativo
const panel = await ev(`(() => {
  document.getElementById('admin-chip').click();
  return document.getElementById('sheet') ? document.getElementById('sheet').hidden : null;
})()`);
check('painel administrativo abre', panel === false, 'sheet.hidden=' + panel);
check('titulo do painel e Administracao', (await ev('(document.getElementById("sheet-title")||{}).textContent')) === 'Administracao');

await waitFor(async () => (await ev('document.querySelectorAll(".admin-player").length')) > 0, 10000, 'lista de jogadores');
const listed = await ev('document.querySelectorAll(".admin-player").length');
check('lista de jogadores carregada', listed >= 2, 'linhas=' + listed);

// Concede o selo verificado ao convidado pelo painel
const before = players.find((p) => p.uid === GUEST_UID).badges.length;
const clicked = await ev(`(() => {
  const rows = Array.from(document.querySelectorAll('.admin-player'));
  const row = rows.find((r) => r.textContent.includes('Convidado'));
  if (!row) return 'sem-linha';
  const btn = Array.from(row.querySelectorAll('button')).find((b) => /verificado/i.test(b.textContent));
  if (!btn) return 'sem-botao';
  btn.click();
  return 'ok';
})()`);
check('conceder selo pelo painel chama a RPC', clicked === 'ok', String(clicked));
await waitFor(async () => players.find((p) => p.uid === GUEST_UID).badges.includes('verified'), 10000, 'selo gravado');
check('selo verificado foi gravado no servidor', players.find((p) => p.uid === GUEST_UID).badges.includes('verified'), 'antes=' + before);

// Define moedas de um jogador
const coinsOk = await ev(`(() => {
  const rows = Array.from(document.querySelectorAll('.admin-player'));
  const row = rows.find((r) => r.textContent.includes('Convidado'));
  if (!row) return 'sem-linha';
  const input = row.querySelector('input[type=number]');
  if (!input) return 'sem-input';
  input.value = '1234';
  const btn = Array.from(row.querySelectorAll('button')).find((b) => /definir/i.test(b.textContent));
  if (!btn) return 'sem-botao';
  btn.click();
  return 'ok';
})()`);
check('definir moedas pelo painel chama a RPC', coinsOk === 'ok', String(coinsOk));
await waitFor(async () => players.find((p) => p.uid === GUEST_UID).coins === 1234, 10000, 'moedas');
check('moedas gravadas no servidor', players.find((p) => p.uid === GUEST_UID).coins === 1234);

/* ------------------------------------------------------------------ */
/* 3. O dono continua com o painel ADM local                          */
/* ------------------------------------------------------------------ */

const ownerAdm = await ev(`(() => {
  window.__admSpy2 = 0;
  const b = document.getElementById('adm-home-btn');
  if (!b) return 'sem-botao';
  b.addEventListener('click', () => { window.__admSpy2 += 1; });
  b.click();
  return window.__admSpy2;
})()`);
check('dono nao e bloqueado no ADM local', ownerAdm === 1, 'spy=' + ownerAdm);

/* ------------------------------------------------------------------ */
/* 4. Nada quebrado: chat global e botao ONLINE                       */
/* ------------------------------------------------------------------ */

await ev(`(() => { const s = document.getElementById('sheet'); if (s) s.hidden = true; })()`);
const chatBtn = await ev(`Boolean(document.getElementById('chat-global-btn'))`);
check('botao do CHAT GLOBAL continua na tela', chatBtn === true);
const onlineBtn = await ev(`Boolean(document.querySelector('[data-sheet="online"]'))`);
check('botao ONLINE continua na tela', onlineBtn === true);

const chatOpen = await ev(`(() => {
  const b = document.getElementById('chat-global-btn');
  b.click();
  return (document.getElementById('sheet-title') || {}).textContent || '';
})()`);
check('chat global ainda abre', chatOpen === 'Chat global', 'titulo=' + chatOpen);

/* ------------------------------------------------------------------ */
/* 4b. Login Google: o preflight avisa em vez de mostrar JSON cru      */
/* ------------------------------------------------------------------ */

const chkOff = JSON.parse(
  await ev(`(async () => { const r = await globalThis.VERMES_ADMIN.googleCheck(); return JSON.stringify(r); })()`),
);
check('preflight detecta provedor Google desligado', chkOff.ok === false, 'ok=' + chkOff.ok);
check(
  'mensagem do provedor desligado e acionavel',
  /Google/i.test(String(chkOff.message)) && /(habilitad|nao ligado)/i.test(String(chkOff.message)),
  String(chkOff.message).slice(0, 70),
);
check(
  'mensagem traz a URL de callback do Google Cloud',
  String(chkOff.message).indexOf('/auth/v1/callback') > -1,
  String(chkOff.message).slice(0, 110),
);

const clickMsg = await ev(`(async () => {
  const b = document.getElementById('google-btn');
  if (!b) return 'sem-botao';
  b.click();
  for (let i = 0; i < 60; i++) {
    const m = document.getElementById('google-msg');
    if (m && !m.hidden && /(habilitad|nao ligado)/i.test(m.textContent || '')) return m.textContent;
    await new Promise((r) => setTimeout(r, 50));
  }
  return (document.getElementById('google-msg') || {}).textContent || '';
})()`);
check(
  'clique no botao mostra a causa na tela (sem sair da pagina)',
  /(habilitad|nao ligado)/i.test(String(clickMsg)),
  String(clickMsg).slice(0, 80),
);
check(
  'clique no botao oferece o link do painel do Supabase',
  (await ev('Boolean(document.getElementById("google-action"))')) === true,
);
const actionHref = String(await ev('(document.getElementById("google-action")||{}).href || ""'));
check(
  'link do painel aponta para o painel do Supabase',
  actionHref.indexOf('https://supabase.com/dashboard') === 0,
  actionHref.slice(0, 90),
);
const cbUrl = String(await ev('globalThis.VERMES_ADMIN.googleCallback()'));
const gBase = String(await ev('(globalThis.VERMES_ONLINE_CONFIG||{}).url || ""'));
check(
  'callback do Google Cloud derivado da URL do projeto',
  cbUrl === gBase + '/auth/v1/callback',
  cbUrl,
);
check('navegador comum nao e tratado como WebView', (await ev('globalThis.VERMES_ADMIN.inWebView()')) === false);

const gurl = String(await ev('globalThis.VERMES_ADMIN.googleUrl()'));
check('url de autorizacao usa provider=google', /\/auth\/v1\/authorize\?provider=google/.test(gurl), gurl.slice(0, 80));

/* ------------------------------------------------------------------ */
/* 4d. Login Google dentro do APP: PKCE pelo navegador externo          */
/* ------------------------------------------------------------------ */

const siteUrlCfg = String(await ev('(globalThis.VERMES_ONLINE_CONFIG||{}).siteUrl || ""'));
const pkceUrl = String(await ev(`globalThis.VERMES_ADMIN.googleBrowserUrl('CHALLENGE123')`));
check(
  'url do navegador leva code_challenge + s256',
  /code_challenge=CHALLENGE123/.test(pkceUrl) && /code_challenge_method=s256/.test(pkceUrl),
  pkceUrl.slice(0, 110),
);
check(
  'url do navegador redireciona para o site publico',
  pkceUrl.indexOf('redirect_to=' + encodeURIComponent(siteUrlCfg)) > -1,
  pkceUrl.slice(0, 140),
);
check('sem login iniciado nao ha PKCE pendente', (await ev('globalThis.VERMES_ADMIN.googlePending()')) === null);

// simula o WebView do app instalado (UA Android com "wv")
await ev(
  "Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 13; Pixel 6 wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36', configurable: true }); 1",
);
check('WebView do app e detectado', (await ev('globalThis.VERMES_ADMIN.inWebView()')) === true);

// o app guarda o verifier (so no aparelho) e recebe o codigo do navegador
await ev(
  "localStorage.setItem('vermes.google.pkce.v1', JSON.stringify({ verifier: 'verifier-de-teste-1234567890', at: Date.now() })); 1",
);
check('PKCE pendente aparece depois de iniciar', (await ev('Boolean(globalThis.VERMES_ADMIN.googlePending())')) === true);

const finRaw = await ev(
  "(async () => { const r = await globalThis.VERMES_ADMIN.googleFinish('CODE-DO-NAVEGADOR'); return JSON.stringify({ ok: r, st: globalThis.VERMES_ADMIN.status() }); })()",
);
const finObj = JSON.parse(String(finRaw));
check(
  'troca do codigo cria a sessao no app',
  finObj.ok === true && finObj.st.signed === true,
  JSON.stringify(finObj.st).slice(0, 90),
);
check(
  'sessao do app fica com a conta que fez o login',
  Boolean(finObj.st.email) && finObj.st.admin === true,
  String(finObj.st.email) + ' admin=' + finObj.st.admin,
);
check('verifier e apagado depois do uso', (await ev("localStorage.getItem('vermes.google.pkce.v1')")) === null);
check(
  'progresso e sincronizado depois do login no app',
  calls.some((c) => c.path === '/rest/v1/rpc/profile_sync'),
);
check(
  'no app o botao salva a conta no aparelho',
  /Entrar com a conta/i.test(String(await ev("(document.getElementById('google-btn')||{}).textContent || ''"))),
);
check(
  'no app o campo aceita o e-mail (conta local, sem navegador)',
  (await ev("(document.getElementById('google-email')||{}).disabled")) === false,
);
check(
  'no app existe o botao secundario do login real pelo navegador',
  (await ev("Boolean(document.getElementById('google-browser-btn'))")) === true,
);
const localRaw = await ev(
  "(() => { const mail = 'dono' + '@' + 'exemplo.com'; const r = globalThis.VERMES_ADMIN.localAccount(mail); const m = document.getElementById('google-msg'); return JSON.stringify({ ok: r, saved: localStorage.getItem('va.email'), msg: (m || {}).textContent || '' }); })()",
);
const localObj = JSON.parse(String(localRaw));
check(
  'e-mail no app salva a conta local em va.email',
  localObj.ok === true && String(localObj.saved) === 'dono@exemplo.com',
  'saved=' + localObj.saved,
);
check(
  'conta local avisa que o Google nao foi consultado',
  /local/i.test(String(localObj.msg)) && !/Codigo invalido/i.test(String(localObj.msg)),
  String(localObj.msg).slice(0, 90),
);

// Deposito da conta local TEM de abrir o jogo (o submitGoogle original
// chamava submitLogin). Sem isso a tela ficava presa no login. Tambem limpa
// o PKCE pendente (senao o rotulo ficava em "Codigo do login").
const enterRaw = await ev(
  "(() => {" +
  " const mail = 'dono' + '@' + 'exemplo.com';" +
  " localStorage.setItem('vermes.google.pkce.v1', JSON.stringify({ verifier: 'pend-1234567890abcdef', at: Date.now() }));" +
  " localStorage.setItem('va.owner', 'afe32f3ff74fe5a10f982d165bd641f6628a03741cccdf790b2fbe160100cdc0');" +
  " const nick = document.getElementById('nickname'); if (nick) nick.value = '';" +
  " globalThis.VERMES_ADMIN.localAccount(mail);" +
  " const home = document.getElementById('home');" +
  " const login = document.getElementById('login');" +
  " const badge = document.getElementById('home-badge');" +
  " const out = {" +
  "  pkce: localStorage.getItem('vermes.google.pkce.v1')," +
  "  signed: localStorage.getItem('va.signed')," +
  "  nick: (document.getElementById('nickname') || {}).value || ''," +
  "  homeHidden: !!(home && home.hidden), loginHidden: !!(login && login.hidden)," +
  "  badgeHidden: !!(badge && badge.hidden)," +
  " };" +
  " localStorage.removeItem('va.owner');" +
  " return JSON.stringify(out);" +
  "})()",
);
const enterObj = JSON.parse(String(enterRaw));
check('salvar a conta local ABRE o jogo (lobby)', enterObj.homeHidden === false && enterObj.loginHidden === true,
  'homeHidden=' + enterObj.homeHidden + ' loginHidden=' + enterObj.loginHidden);
check('salvar a conta local marca o jogador como conectado', String(enterObj.signed) === '1', 'signed=' + enterObj.signed);
check('apelido e preenchido a partir do e-mail', String(enterObj.nick).length >= 2, 'nick=' + enterObj.nick);
check('salvar a conta local limpa o PKCE pendente', enterObj.pkce === null, 'pkce=' + String(enterObj.pkce).slice(0, 30));
check('no app o selo aparece para a conta local do dono', enterObj.badgeHidden === false, 'badgeHidden=' + enterObj.badgeHidden);

// O hash do e-mail oficial vem do servidor (RPC owner_email_hash) e vai para
// va.owner - e a chave que o proprio bundle usa (funcao Ue) para reconhecer o
// dono. O e-mail oficial nunca sai do banco: so o hash.
await ev('globalThis.VERMES_ADMIN.syncOwnerHash()');
await sleep(200);
const ownerHashSaved = await ev("localStorage.getItem('va.owner')");
check(
  'va.owner recebe o hash do e-mail oficial (so o hash)',
  String(ownerHashSaved) === OWNER_MAIL_HASH,
  'va.owner=' + String(ownerHashSaved).slice(0, 12),
);

// App instalado SEM sessao do Google: o login real e impossivel ali, entao o
// painel local volta a abrir como no jogo original (protegido pela senha).
await ev('globalThis.VERMES_ADMIN.signOut()');
await sleep(150);
const appAdm = await ev(`(() => {
  window.__admSpyApp = 0;
  const b = document.getElementById('adm-home-btn');
  if (!b) return 'sem-botao';
  b.addEventListener('click', () => { window.__admSpyApp += 1; });
  b.click();
  return window.__admSpyApp;
})()`);
check(
  'no app sem sessao o painel ADM local abre (como no jogo original)',
  appAdm === 1,
  'spy=' + appAdm,
);

// e-mail digitado no campo em vez do codigo: mensagem propria e campo limpo
const mailRaw = await ev(
  "(async () => { const f = document.getElementById('google-email'); f.value = 'wemersomaguiar51@exemplo.com'; const r = await globalThis.VERMES_ADMIN.googleFinish('wemersomaguiar51@exemplo.com'); const m = document.getElementById('google-msg'); return JSON.stringify({ ok: r, msg: (m||{}).textContent || '', field: f.value }); })()",
);
const mailObj = JSON.parse(String(mailRaw));
check(
  'e-mail no campo do app explica que nao e codigo',
  mailObj.ok === false && /Isso e um e-mail/i.test(String(mailObj.msg)),
  String(mailObj.msg).slice(0, 90),
);
check('e-mail digitado nao fica no campo', mailObj.field === '');

// e-mail no campo + toque no botao: o fluxo NAO pode morrer em "Codigo
// invalido" - tem de limpar o campo e seguir para abrir o navegador.
const mailClickRaw = await ev(
  "(async () => {" +
  " const f = document.getElementById('google-email');" +
  " f.value = 'dono' + '@' + 'exemplo.com';" +
  " await globalThis.VERMES_ADMIN.signIn();" +
  " const m = document.getElementById('google-msg');" +
  " return JSON.stringify({ field: f.value, msg: (m || {}).textContent || '' });" +
  "})()",
);
const mailClick = JSON.parse(String(mailClickRaw));
check(
  'e-mail no campo do app nao vira Codigo invalido (salva a conta local)',
  !/Codigo invalido/i.test(String(mailClick.msg)) &&
    (/local/i.test(String(mailClick.msg)) || /Conta salva/i.test(String(mailClick.msg))),
  'msg=' + String(mailClick.msg).slice(0, 90),
);

// abertura do navegador: window.open e usado quando existe (Capturado aqui);
// intent:// cobre o caso em que o WebView engole a navegacao normal.
const openRaw = JSON.parse(
  String(
    await ev(
      "(() => {" +
      " const cap = [];" +
      " const orig = window.open;" +
      " window.open = function (u) { cap.push(String(u)); return {}; };" +
      " const how = globalThis.VERMES_ADMIN.openExternal('https://exemplo.test/auth/v1/authorize?provider=google');" +
      " window.open = orig;" +
      " return JSON.stringify({ how: how, cap: cap, intent: globalThis.VERMES_ADMIN.intentUrl('https://exemplo.test/a?b=c') });" +
      "})()",
    ),
  ),
);
check(
  'openExternal usa window.open quando disponivel',
  openRaw.how === 'window' && /authorize\?provider=google/.test(String(openRaw.cap[0] || '')),
  'how=' + openRaw.how + ' url=' + String(openRaw.cap[0] || '').slice(0, 70),
);
check(
  'intentUrl preserva host e caminho (fallback quando o WebView engole)',
  openRaw.intent === 'intent://exemplo.test/a?b=c#Intent;scheme=https;action=android.intent.action.VIEW;end',
  String(openRaw.intent),
);

// com o navegador aberto (PKCE pendente) o campo passa a receber o codigo
const pendRaw = await ev(
  "(async () => { localStorage.setItem('vermes.google.pkce.v1', JSON.stringify({ verifier: 'verifier-pendente-1234567890', nonce: 'abc', at: Date.now() })); globalThis.VERMES_ADMIN.applyUI(); const f = document.getElementById('google-email'); const b = document.getElementById('google-btn'); return JSON.stringify({ disabled: f.disabled, label: (b||{}).textContent || '', ph: f.placeholder }); })()",
);
const pendObj = JSON.parse(String(pendRaw));
check(
  'com login pendente o campo habilita e o botao vira Conectar',
  pendObj.disabled === false && /Conectar com o codigo/i.test(String(pendObj.label)),
  'disabled=' + pendObj.disabled + ' label=' + pendObj.label,
);
check('placeholder diz que o campo e o codigo', /codigo/i.test(String(pendObj.ph)), String(pendObj.ph));

// codigo expirado: erro claro e nenhuma sessao nova
await ev(
  "localStorage.setItem('vermes.google.pkce.v1', JSON.stringify({ verifier: 'verifier-de-teste-1234567890', at: Date.now() })); 1",
);
const badRaw = await ev(
  "(async () => { const r = await globalThis.VERMES_ADMIN.googleFinish('CODE-EXPIRADO'); const m = document.getElementById('google-msg'); return JSON.stringify({ ok: r, msg: (m||{}).textContent || '' }); })()",
);
const badObj = JSON.parse(String(badRaw));
check(
  'codigo expirado devolve mensagem clara',
  badObj.ok === false && /Nao foi possivel concluir o login/i.test(String(badObj.msg)),
  String(badObj.msg).slice(0, 90),
);

/* ------------------------------------------------------------------ */
/* 4e. Deep link com.vermesarena.app://auth/callback (retorno ao app)  */
/* ------------------------------------------------------------------ */

const dlUrl = String(await ev('globalThis.VERMES_ADMIN.deepLink()'));
check('deep link usa o applicationId real do app', dlUrl === 'com.vermesarena.app://auth/callback', dlUrl);

check(
  'extrai o code do deep link (query)',
  (await ev("globalThis.VERMES_ADMIN.deepLinkCode('com.vermesarena.app://auth/callback?code=ABC123xyz')")) === 'ABC123xyz',
);
check(
  'extrai o code do deep link (fragmento)',
  (await ev("globalThis.VERMES_ADMIN.deepLinkCode('com.vermesarena.app://auth/callback#code=FRAG456')")) === 'FRAG456',
);
check(
  'recusa deep link de outro esquema',
  (await ev("globalThis.VERMES_ADMIN.deepLinkCode('outro.app://auth/callback?code=ABC123')")) === '',
);
check(
  'recusa deep link com caminho diferente',
  (await ev("globalThis.VERMES_ADMIN.deepLinkCode('com.vermesarena.app://auth/other?code=ABC123')")) === '',
);
check(
  'recusa deep link sem code',
  (await ev("globalThis.VERMES_ADMIN.deepLinkCode('com.vermesarena.app://auth/callback')")) === '',
);
check('sem plugin App o listener fica inerte', (await ev('globalThis.VERMES_ADMIN.deepLinkReady()')) === false);

// Simula o plugin @capacitor/app (quando o APK for recompilado com ele).
await ev(`(() => {
  window.__urlOpen = null;
  globalThis.Capacitor = {
    isNativePlatform: function () { return true; },
    Plugins: {
      App: {
        addListener: function (ev, cb) { if (ev === 'appUrlOpen') window.__urlOpen = cb; return Promise.resolve(); },
        getLaunchUrl: function () { return Promise.resolve({ url: '' }); },
      },
    },
  };
  return 1;
})()`);

check(
  'listener do deep link e registrado com o plugin',
  (await ev('(() => { const ok = globalThis.VERMES_ADMIN.deepLinkBind(); return ok === true && typeof window.__urlOpen === "function"; })()')) === true,
);
check('deepLinkReady fica true com o plugin', (await ev('globalThis.VERMES_ADMIN.deepLinkReady()')) === true);

// Retorno pelo deep link: mesma troca PKCE, sem copiar e colar.
// Sai da conta primeiro: senao o `session` em memoria continua valendo e o
// teste passaria sem o deep link fazer nada.
await ev('(async () => { await globalThis.VERMES_ADMIN.signOut(); return 1; })()');
await ev(
  "localStorage.setItem('vermes.google.pkce.v1', JSON.stringify({ verifier: 'verifier-de-teste-1234567890', at: Date.now() })); 1",
);
check('conta desconectada antes do deep link', (await ev('globalThis.VERMES_ADMIN.status().signed')) === false);

const dlRaw = await ev(`(async () => {
  window.__urlOpen({ url: 'com.vermesarena.app://auth/callback?code=CODE-VIA-DEEPLINK' });
  for (let i = 0; i < 80; i++) {
    const st = globalThis.VERMES_ADMIN.status();
    // Espera a sessao, o verifier apagado E os poderes (admin vem do RPC
    // my_powers, que roda depois da troca do codigo).
    if (st.signed && st.admin === true && localStorage.getItem('vermes.google.pkce.v1') === null) {
      return JSON.stringify({ signed: st.signed, email: st.email, admin: st.admin, pkce: null });
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return JSON.stringify({
    signed: globalThis.VERMES_ADMIN.status().signed,
    email: globalThis.VERMES_ADMIN.status().email,
    admin: globalThis.VERMES_ADMIN.status().admin,
    pkce: localStorage.getItem('vermes.google.pkce.v1'),
  });
})()`);
const dlObj = JSON.parse(String(dlRaw));
check(
  'deep link conclui o login sozinho',
  dlObj.signed === true && dlObj.admin === true,
  String(dlObj.email) + ' admin=' + dlObj.admin,
);
check('deep link apaga o verifier depois do uso', dlObj.pkce === null, String(dlObj.pkce).slice(0, 20));

const noPkce = JSON.parse(
  await ev("(async () => { const r = await globalThis.VERMES_ADMIN.googleFinish('com.vermesarena.app://auth/callback?code=SEMPKCE1'); const m = document.getElementById('google-msg'); return JSON.stringify({ ok: r, msg: (m||{}).textContent || '' }); })()"),
);
check(
  'deep link sem PKCE pendente pede para iniciar o login',
  noPkce.ok === false && /Entrar com Google/i.test(String(noPkce.msg)),
  String(noPkce.msg).slice(0, 70),
);

const noCode = JSON.parse(
  await ev("(async () => { const r = await globalThis.VERMES_ADMIN.googleFinish('https://skzixekfwj.secvibecloud.com/'); const m = document.getElementById('google-msg'); return JSON.stringify({ ok: r, msg: (m||{}).textContent || '' }); })()"),
);
check(
  'URL sem code explica que falta o parametro',
  noCode.ok === false && /parametro code=/i.test(String(noCode.msg)),
  String(noCode.msg).slice(0, 90),
);

// Remove o mock do Capacitor: sem ele o app deixa de ser detectado como
// WebView nativo e os testes da versao web voltam a valer.
await ev('(() => { delete globalThis.Capacitor; return 1; })()');

await ev(
  "Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', configurable: true }); 1",
);
// reaplica a pintura do botao no modo web (o label do app nao pode ficar)
await ev('globalThis.VERMES_ADMIN.applyUI(); 1');
check('navegador comum volta a ser tratado como web', (await ev('globalThis.VERMES_ADMIN.inWebView()')) === false);
check(
  'redirect_to e a URL publica do jogo',
  gurl.indexOf('redirect_to=https%3A%2F%2Fskzixekfwj.secvibecloud.com%2F') > -1,
  gurl.slice(0, 130),
);
check('botao diz Entrar com Google', (await ev(`(document.getElementById('google-btn') || {}).textContent`)) === 'Entrar com Google');

check(
  'botao "Como ativar" aparece com o provedor desligado',
  (await ev('Boolean(document.getElementById("google-help-btn"))')) === true,
);

// Abre a ajuda: passo a passo com as URLs do SEU projeto.
await ev('(globalThis.VERMES_ADMIN.googleHelp(), true)');
await waitFor(
  async () => (await ev(`(document.getElementById('sheet-title')||{}).textContent||''`)) === 'Ativar login Google',
  6000,
  'sheet de ajuda do Google',
);
const helpBody = String(await ev(`(document.getElementById('sheet-body')||{}).textContent||''`));
check('ajuda do Google mostra a URL de callback', helpBody.indexOf('/auth/v1/callback') > -1);
check(
  'ajuda do Google lista os 3 passos (Google Cloud, Providers, URL Configuration)',
  /Google Cloud/.test(helpBody) && /Sign In \/ Providers/.test(helpBody) && /URL Configuration/.test(helpBody),
);
await ev('(globalThis.VERMES_BRIDGE.ui.sheet.close(), true)');
await new Promise((r) => setTimeout(r, 300));

// Chip de conta no lobby (porta de entrada do login para quem ja esta no jogo).
const chipLabel = String(await ev(`(document.getElementById('google-account-chip')||{}).textContent||''`));
check('chip CONTA GOOGLE aparece no lobby', /CONTA/.test(chipLabel), chipLabel);

// Apelido sugerido a partir do nome da conta Google (so quando o campo esta vazio).
const pre = String(
  await ev(`(() => {
    const i = document.getElementById('nickname');
    if (!i) return 'sem-campo';
    i.value = '';
    globalThis.VERMES_ADMIN.prefill();
    return i.value;
  })()`),
);
check('apelido sugerido a partir da conta Google', pre === 'Dono', pre);

// liga o provedor no mock: o preflight tem de passar
googleEnabled = true;
const chkOn = JSON.parse(
  await ev(`(async () => { const r = await globalThis.VERMES_ADMIN.googleCheck(); return JSON.stringify(r); })()`),
);
check('preflight passa com o provedor ligado', chkOn.ok === true, 'ok=' + chkOn.ok);

/* ------------------------------------------------------------------ */
/* 4b3. Ponte navegador -> app (oauth_handoff): put/take de uso unico   */

const handoffRes = JSON.parse(await ev(`(async () => {
  const cfg = globalThis.VERMES_ONLINE_CONFIG || {};
  const s = await globalThis.VermesOnline.ensureSession();
  const H = { apikey: cfg.anonKey, authorization: 'Bearer ' + s.access_token, 'content-type': 'application/json' };
  const rpc = (n, b) => fetch(cfg.url + '/rest/v1/rpc/' + n, { method: 'POST', headers: H, body: JSON.stringify(b) }).then((r) => r.text());
  const nonce = '0123456789abcdef0123456789abcdef';
  const put = await rpc('oauth_handoff_put', { p_nonce: nonce, p_code: 'CODE-XYZ-1' });
  const t1 = await rpc('oauth_handoff_take', { p_nonce: nonce });
  const t2 = await rpc('oauth_handoff_take', { p_nonce: nonce });
  return JSON.stringify({ put: put.trim(), t1: t1.trim(), t2: t2.trim() });
})()`));
check('handoff deposita o codigo (put)', /true/.test(String(handoffRes.put)), String(handoffRes.put));
check('handoff entrega o codigo (take)', /CODE-XYZ-1/.test(String(handoffRes.t1)), String(handoffRes.t1));
check('handoff e de uso unico (apaga ao retirar)', /null/.test(String(handoffRes.t2)), String(handoffRes.t2));

/* 4c. Progresso vinculado a conta (RPC profile_sync)                  */
/* ------------------------------------------------------------------ */

await waitFor(async () => (await ev('Boolean(globalThis.VERMES_ADMIN.status().synced)')) === true, 10000, 'sync do progresso');
const syncSt = await ev('globalThis.VERMES_ADMIN.status()');
check('progresso foi sincronizado com a conta', syncSt.synced === true, 'synced=' + syncSt.synced);

const lastSync = profileCalls[profileCalls.length - 1] || {};
check(
  'payload do sync carrega as chaves do jogo',
  ['coins', 'best', 'skin', 'ownedSkins', 'records', 'questLevel'].every((k) => k in lastSync),
  Object.keys(lastSync).join(','),
);
check(
  'sync usa o token da conta (nao anonimo)',
  calls.some((c) => c.path === '/rest/v1/rpc/profile_sync' && c.token === 'owner'),
);

/* ------------------------------------------------------------------ */
/* 5. A barreira esta no servidor: RPC administrativa sem token do dono */
/* ------------------------------------------------------------------ */

const denied = await fetch(`http://${HOST}:${PORT_MOCK}/rest/v1/rpc/admin_grant_badge`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer tok-guest' },
  body: JSON.stringify({ p_uid: OWNER_UID, p_badge: 'vip' }),
});
check('servidor recusa RPC administrativa de quem nao e admin', denied.status === 403, 'HTTP ' + denied.status);

const deniedAnon = await fetch(`http://${HOST}:${PORT_MOCK}/rest/v1/rpc/admin_set_coins`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ p_uid: GUEST_UID, p_coins: 999999 }),
});
check('servidor recusa RPC administrativa sem sessao', deniedAnon.status === 403, 'HTTP ' + deniedAnon.status);

/* ------------------------------------------------------------------ */

console.log(`\nResumo: ${pass} PASS, ${fail} FAIL`);

try { ws.close(); } catch {}
try { chrome.kill('SIGKILL'); } catch {}
await new Promise((r) => mock.close(r));
await new Promise((r) => site.close(r));
process.exit(fail ? 1 : 0);
