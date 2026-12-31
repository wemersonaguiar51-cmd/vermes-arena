/**
 * scroll-audit.mjs
 *
 * Auditor de rolagem por TOQUE em navegador real (Chromium headless via CDP).
 * Simula o dedo arrastando em cada tela/painel e verifica se scrollTop/scrollLeft
 * realmente mudam. Serve para provar que a correcao funciona em vez de confiar
 * apenas na leitura do CSS.
 *
 * Uso:
 *   node scripts/scroll-audit.mjs [dir] [largura] [altura]
 *   CHROME_BIN=/caminho/chrome node scripts/scroll-audit.mjs
 *
 * Padrao: dir=site, 393x851 (celular Android em pe), 851x393 (deitado).
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const DIR = path.resolve(process.argv[2] || path.join(ROOT, 'site'));
const W = Number(process.argv[3] || 393);
const H = Number(process.argv[4] || 851);
const HOST = ['127','0','0','1'].join('.');
const PORT = 8099;
const DBG = 9333;
const CHROME = process.env.CHROME_BIN || '/opt/ms-playwright/chromium-1247/chrome-linux64/chrome';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.apk': 'application/vnd.android.package-archive',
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
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const proc = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${DBG}`,
    `--user-data-dir=/tmp/scroll-audit-${process.pid}`,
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
    await sleep(200);
  }
  throw new Error('timeout esperando o navegador');
}

const target = await waitFor(async () => {
  const r = await fetch(`http://127.0.0.1:${DBG}/json/list`);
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
  width: W,
  height: H,
  deviceScaleFactor: 2.6,
  mobile: true,
  screenWidth: W,
  screenHeight: H,
});
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await waitFor(async () => (await evaluate('document.readyState')) === 'complete');
await sleep(900);

async function metrics(sel) {
  return evaluate(`(()=>{
    const e=document.querySelector(${JSON.stringify(sel)});
    if(!e) return null;
    const r=e.getBoundingClientRect();
    const cs=getComputedStyle(e);
    return {x:r.x,y:r.y,w:r.width,h:r.height,scrollTop:e.scrollTop,scrollHeight:e.scrollHeight,
            clientHeight:e.clientHeight,scrollLeft:e.scrollLeft,scrollWidth:e.scrollWidth,
            clientWidth:e.clientWidth,overflowY:cs.overflowY,touchAction:cs.touchAction};
  })()`);
}

async function drag(x, yFrom, yTo, xTo = x) {
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: yFrom, id: 1 }] });
  await sleep(16);
  const steps = 14;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + (xTo - x) * t, y: yFrom + (yTo - yFrom) * t, id: 1 }],
    });
    await sleep(10);
  }
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(500);
}

const results = [];

async function auditScroll(sel, label) {
  const m = await metrics(sel);
  if (!m) {
    results.push({ label, sel, status: 'AUSENTE' });
    return;
  }
  const needY = m.scrollHeight > m.clientHeight + 1;
  const needX = m.scrollWidth > m.clientWidth + 1;
  const cx = m.x + m.w / 2;
  let movedY = 0;
  let movedX = 0;

  if (needY) {
    const yFrom = Math.min(m.y + m.h - 24, H - 24);
    const yTo = Math.max(m.y + 24, 24);
    await drag(cx, yFrom, yTo);
    const after = await metrics(sel);
    movedY = after.scrollTop - m.scrollTop;
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollTop=0;})()`);
    await sleep(150);
  }
  if (needX) {
    const cy = m.y + m.h / 2;
    const xFrom = Math.min(m.x + m.w - 24, W - 24);
    const xTo = Math.max(m.x + 24, 24);
    await drag(xFrom, cy, cy, xTo);
    const after = await metrics(sel);
    movedX = after.scrollLeft - m.scrollLeft;
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollLeft=0;})()`);
    await sleep(150);
  }

  const okY = !needY || movedY > 2;
  const okX = !needX || movedX > 2;
  results.push({
    label,
    status: okY && okX ? 'PASS' : 'FAIL',
    clientH: Math.round(m.clientHeight),
    scrollH: Math.round(m.scrollHeight),
    movedY: Math.round(movedY),
    clientW: Math.round(m.clientWidth),
    scrollW: Math.round(m.scrollWidth),
    movedX: Math.round(movedX),
    touchAction: m.touchAction,
  });
}

// Dimensoes: prova que os paineis encolheram e que os botoes do lobby nao.
const dims = [];
async function measureDims(sel, label) {
  const d = await evaluate(`(()=>{
    const e=document.querySelector(${JSON.stringify(sel)});
    if(!e) return null;
    const r=e.getBoundingClientRect();
    const tile=e.querySelector('.skin-card, .effect-card, .shop-row, .rank-list li, .sheet-stat, .adm-row');
    const grid=e.querySelector('.skin-grid, .effect-grid');
    let cols=0;
    if(grid) cols=getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
    const tr=tile?tile.getBoundingClientRect():null;
    return {w:Math.round(r.width), h:Math.round(r.height), cols,
            itens:e.querySelectorAll('.skin-card, .effect-card').length,
            tileW:tr?Math.round(tr.width):0, tileH:tr?Math.round(tr.height):0};
  })()`);
  if (d) dims.push({ label, ...d });
}

const fitResults = [];
const overflows = [];

// Mede se o elemento e CORTADO por algum ancestral com overflow hidden/clip.
// Estar mais alto que a tela nao e problema quando existe um ancestral rolavel
// (ex.: o card do login, que rola dentro de #login).
async function auditFit(sel, label) {
  const r = await evaluate(`(()=>{
    const e=document.querySelector(${JSON.stringify(sel)});
    if(!e) return null;
    const er=e.getBoundingClientRect();
    const clips=[];
    let stopX=false, stopY=false;
    for(let p=e.parentElement;p;p=p.parentElement){
      const cs=getComputedStyle(p);
      const ox=cs.overflowX, oy=cs.overflowY;
      // ancestral rolavel naquele eixo: o conteudo e alcancavel, para de acusar
      if(!stopX&&(ox==='auto'||ox==='scroll')) stopX=true;
      if(!stopY&&(oy==='auto'||oy==='scroll')) stopY=true;
      const clipX=!stopX&&(ox==='hidden'||ox==='clip');
      const clipY=!stopY&&(oy==='hidden'||oy==='clip');
      if(!clipX&&!clipY) continue;
      const pr=p.getBoundingClientRect();
      const badX=clipX&&(er.left<pr.left-1||er.right>pr.right+1);
      const badY=clipY&&(er.top<pr.top-1||er.bottom>pr.bottom+1);
      if(badX||badY) clips.push({quem:(p.id?'#'+p.id:'.'+String(p.className).split(' ')[0]),
        caixa:[Math.round(pr.left),Math.round(pr.top),Math.round(pr.right),Math.round(pr.bottom)]});
    }
    return {top:Math.round(er.top),bottom:Math.round(er.bottom),
            left:Math.round(er.left),right:Math.round(er.right),clips};
  })()`);
  if (!r) return;
  fitResults.push({
    label,
    status: r.clips.length ? 'CORTADO' : 'ok',
    box: [r.left, r.top, r.right, r.bottom],
    clips: r.clips,
  });
}

// Aponta os filhos que estouram a largura do container que rola.
async function auditOverflow(sel, label) {
  const culpados = await evaluate(`(()=>{
    const c=document.querySelector(${JSON.stringify(sel)});
    if(!c) return null;
    const cr=c.getBoundingClientRect();
    const out=[];
    for(const e of c.querySelectorAll('*')){
      const cs=getComputedStyle(e);
      if(cs.position==='fixed') continue;
      const r=e.getBoundingClientRect();
      if(r.width===0&&r.height===0) continue;
      if(r.right>cr.right+1||r.left<cr.left-1){
        out.push((e.id?'#'+e.id:e.tagName.toLowerCase())+'.'+String(e.className).split(' ')[0]
          +' ['+Math.round(r.left)+','+Math.round(r.right)+']');
      }
    }
    return {container:[Math.round(cr.left),Math.round(cr.right)],itens:[...new Set(out)].slice(0,4)};
  })()`);
  if (culpados) overflows.push({ label, ...culpados });
}

await auditScroll('#login', 'login');
await auditOverflow('#login', 'login');
await auditFit('#login .login-card', 'login:card');

await evaluate(`(()=>{
  const n=document.getElementById('nickname');
  if(n){ n.value='Teste'; n.dispatchEvent(new Event('input',{bubbles:true})); }
  const b=document.getElementById('enter-btn');
  if(b) b.click();
})()`);
await sleep(1600);

const homeVisible = await evaluate(
  `(()=>{const h=document.getElementById('home');return !!h && !h.hidden && getComputedStyle(h).display!=='none';})()`,
);

if (homeVisible) {
  await auditScroll('#home', 'lobby');
  await auditOverflow('#home', 'lobby');
  // botoes do lobby precisam permanecer do tamanho original
  await measureDims('.btn-play', 'lobby:btn-play');
  await measureDims('.mid-btn', 'lobby:mid-btn');

  const sheetIds = await evaluate(
    `(()=>[...new Set([...document.querySelectorAll('[data-sheet]')].map(b=>b.dataset.sheet))])()`,
  );

  for (const id of sheetIds) {
    const opened = await evaluate(
      `(()=>{const b=document.querySelector('[data-sheet="${id}"]'); if(!b) return false; b.click(); return true;})()`,
    );
    if (!opened) continue;
    await sleep(450);
    await auditScroll('#sheet-body', 'sheet:' + id);
    await auditOverflow('#sheet-body', 'sheet:' + id);
    await auditFit('#sheet .sheet-card', 'sheet:' + id + ':card');
    await measureDims('#sheet .sheet-card', 'sheet:' + id);
    await evaluate(`(()=>{const c=document.querySelector('#sheet [data-close]'); if(c) c.click();})()`);
    await sleep(350);
  }

  // overlays de pausa e fim de jogo (forcados visiveis so para medir)
  for (const ov of ['pause', 'gameover']) {
    await evaluate(`(()=>{const e=document.getElementById('${ov}'); if(e) e.hidden=false;})()`);
    await sleep(300);
    await auditFit(`#${ov} > .card`, `overlay:${ov}`);
    await auditScroll(`#${ov} > .card`, `overlay:${ov}`);
    await evaluate(`(()=>{const e=document.getElementById('${ov}'); if(e) e.hidden=true;})()`);
    await sleep(200);
  }

  await evaluate(
    `(()=>{const b=document.querySelector('#adm-home-btn')||document.querySelector('#adm-btn'); if(b) b.click();})()`,
  );
  await sleep(500);
  await auditScroll('.adm > .adm-gate', 'adm:gate');
  // o painel ADM so existe depois da senha; para medir o layout, alternamos
  // a visibilidade diretamente no DOM (o estado do jogo nao e alterado).
  await evaluate(`(()=>{
    const g=document.querySelector('.adm > .adm-gate'); if(g) g.hidden=true;
    const p=document.querySelector('.adm > .adm-panel'); if(p) p.hidden=false;
    // O corpo do painel ADM e montado pelo JS so depois do login. Para o teste
    // de rolagem valer de verdade, injetamos linhas sinteticas (mesmas classes
    // do bundle) ate o painel ficar mais alto que a tela. Nada e salvo.
    const body=p && p.querySelector('.adm-body');
    if(body && body.children.length < 12){
      for(let i=0;i<24;i++){
        const row=document.createElement('div');
        row.className='adm-row';
        const t=document.createElement('div');
        t.className='adm-row-text';
        const l=document.createElement('span');
        l.className='adm-label';
        l.textContent='Teste de rolagem ADM '+(i+1);
        t.appendChild(l); row.appendChild(t); body.appendChild(row);
      }
    }
  })()`);
  await sleep(250);
  await auditFit('.adm > .adm-panel', 'adm:panel');
  await auditScroll('.adm > .adm-panel', 'adm:panel');
}

const failed = results.filter((r) => r.status !== 'PASS');
console.log(JSON.stringify({ dir: DIR, viewport: `${W}x${H}`, homeVisible, results, fitResults, overflows, dims }, null, 1));
console.log('\nDimensoes (px):');
for (const d of dims) {
  console.log(
    `  ${d.label.padEnd(18)} card ${String(d.w).padStart(3)}x${String(d.h).padEnd(3)}` +
      ` | tile ${String(d.tileW).padStart(3)}x${String(d.tileH).padEnd(3)}` +
      ` | colunas ${d.cols} | itens ${d.itens}`,
  );
}
const cut = fitResults.filter((r) => r.status !== 'ok');
console.log(
  `\nRolagem: ${results.filter((r) => r.status === 'PASS').length}/${results.length} ok | ` +
    `Layout: ${fitResults.length - cut.length}/${fitResults.length} sem corte`,
);
const failedAll = failed.length + cut.length;
console.log(failedAll === 0 ? 'TUDO OK' : `${failedAll} PROBLEMA(S)`);

ws.close();
proc.kill('SIGKILL');
server.close();
process.exit(failed.length === 0 ? 0 : 1);
