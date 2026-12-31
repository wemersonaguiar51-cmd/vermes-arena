/*
 * scripts/collision-stress.mjs
 *
 * Estresse da colisao (node, motor puro). Muitas situacoes variadas, com um
 * ORACULO GEOMETRICO independente: a expectativa e calculada a partir da
 * mesma formula de meia-largura do corpo, sem chamar o codigo de colisao.
 *
 * Grupos:
 *   1. grade 3 comprimentos x 8 direcoes x 5 distancias (120 situacoes)
 *   2. 120 situacoes aleatorias (comprimento, ponto do corpo, direcao, folga)
 *   3. encosta leve / encosta de verdade em 14 pontos ao longo do corpo
 *   4. cabeca do outro (8 direcoes)
 *   5. independencia da ordem dos vermes no array (20 pares)
 *   6. frente a frente: os dois morrem (6 geometrias)
 *   7. turbo: passada rapida nao atravessa (40 situacoes)
 *   8. salto grande (varredura) com from manual
 *   9. morte contada uma vez + modo Deus
 *  10. remoto: corpo do remoto colide, remoto nao morre pela colisao local
 *  11. findSpawn nunca em cima de corpo (200 sorteios)
 *
 * Casos ambiguos (a margem em relacao ao limite e menor que 1.5 px) sao
 * descartados, para nao transformar ruido de ponto flutuante em FAIL.
 */
import { Arena, CFG, clamp } from '../src/engine/core.js';

let pass = 0;
let fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log('PASS  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
  else { fail++; console.log('FAIL  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
}
function group(name, ok, total, detail) {
  check(name + ' (' + total + ' casos)', ok === total, detail || ok + '/' + total);
}

/* ------------------------------ oraculo ---------------------------------- */

const headOf = (r) => r * 0.82;
function hwAt(r, t) { return r * (1 - 0.66 * clamp(t || 0, 0, 1)); }

/** pontos de corpo do verme (sem a cabeca), com t normalizado */
function bodyPts(bot) {
  return bot.buildBody(CFG.pathSpacing).slice(1);
}

/** menor distancia entre (px,py) e qualquer limite de ponto do corpo */
function marginOf(pts, bot, px, py, headR) {
  let m = Infinity;
  for (const p of pts) {
    const lim = headR + hwAt(bot.radius, p.t);
    m = Math.min(m, Math.abs(Math.hypot(px - p.x, py - p.y) - lim));
  }
  return m;
}

/** o oraculo diz se a cabeca em (px,py) encosta em algum ponto do corpo */
function oracleDead(pts, bot, px, py, headR) {
  for (const p of pts) {
    const lim = headR + hwAt(bot.radius, p.t);
    const dx = px - p.x;
    const dy = py - p.y;
    if (dx * dx + dy * dy <= lim * lim) return true;
  }
  return false;
}

/* ------------------------------ cenario ---------------------------------- */

function freshArena() { return new Arena({ halfW: 1000, halfH: 700 }); }

/** verme alongado no eixo -x, com pontos de corpo a cada 18 px */
function makeLine(arena, len, opts) {
  const s = arena.addSnake(Object.assign({ name: 'Muro', skin: 1, x: 0, y: 0, angle: 0, lengthPx: len }, opts || {}));
  s.path = [];
  for (let d = 0; d <= len; d += 18) s.path.push({ x: -d, y: 0 });
  s.lengthPx = len;
  return s;
}

/** coloca um jogador a distancia d do ponto (p.x,p.y) na direcao ang */
function place(arena, p, ang, d) {
  const px = p.x + Math.cos(ang) * d;
  const py = p.y + Math.sin(ang) * d;
  const pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: px, y: py, angle: ang });
  return pl;
}

const DIRS = [];
for (let k = 0; k < 8; k++) DIRS.push((k * Math.PI) / 4);

/* ========================================================================== */
/* 1. grade: 3 comprimentos x 8 direcoes x 5 distancias                        */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (const len of [150, 400, 800]) {
    for (const ang of DIRS) {
      for (const delta of [-6, -3, +3, +9, +24]) {
        const arena = freshArena();
        const bot = makeLine(arena, len);
        const pts = bodyPts(bot);
        const mid = pts[Math.floor(pts.length * 0.5)];
        const lim = headOf(CFG.snake.startRadius) + hwAt(bot.radius, mid.t);
        const d = lim + delta;
        const pl = place(arena, mid, ang, d);

        if (marginOf(pts, bot, pl.x, pl.y, headOf(pl.radius)) < 1.5) continue; // ambiguo
        const expectDead = oracleDead(pts, bot, pl.x, pl.y, headOf(pl.radius));
        arena.update(0.0005);
        total++;
        const got = pl.alive === false;
        if (got === expectDead) ok++;
        else console.log('   caso len=' + len + ' ang=' + (ang * 180 / Math.PI).toFixed(0) + ' delta=' + delta + ' esperado=' + expectDead + ' obtido=' + got);
      }
    }
  }
  group('grade comprimento x direcao x distancia', ok, total);
}

/* ========================================================================== */
/* 2. 120 situacoes aleatorias                                                */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  for (let n = 0; n < 120; n++) {
    const len = 150 + Math.floor(rnd() * 750);
    const arena = freshArena();
    const bot = makeLine(arena, len);
    const pts = bodyPts(bot);
    const p = pts[Math.floor(rnd() * pts.length)];
    const ang = rnd() * Math.PI * 2;
    const lim = headOf(CFG.snake.startRadius) + hwAt(bot.radius, p.t);
    const d = Math.max(1, lim + (rnd() * 60 - 30));
    const pl = place(arena, p, ang, d);

    if (marginOf(pts, bot, pl.x, pl.y, headOf(pl.radius)) < 1.5) continue;
    const expectDead = oracleDead(pts, bot, pl.x, pl.y, headOf(pl.radius));
    arena.update(0.0005);
    total++;
    const got = pl.alive === false;
    if (got === expectDead) ok++;
    else console.log('   aleatorio len=' + len + ' t=' + p.t.toFixed(2) + ' d=' + d.toFixed(1) + ' esperado=' + expectDead + ' obtido=' + got);
  }
  group('situacoes aleatorias', ok, total);
}

/* ========================================================================== */
/* 3. encosta leve / encosta de verdade, ao longo de todo o corpo             */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (let k = 0; k < 14; k++) {
    const frac = k / 13; // 0 = cabeca, 1 = cauda
    const len = 500;
    const arena = freshArena();
    const bot = makeLine(arena, len);
    const pts = bodyPts(bot);
    const p = pts[Math.min(pts.length - 1, Math.max(0, Math.round(frac * (pts.length - 1))))];
    const lim = headOf(CFG.snake.startRadius) + hwAt(bot.radius, p.t);

    // (a) 3 px DE FORA do limite: nao pode morrer
    const a1 = freshArena();
    const b1 = makeLine(a1, len);
    const p1 = bodyPts(b1)[pts.indexOf(p)];
    const pl1 = place(a1, p1, Math.PI / 2, lim + 3);
    a1.update(0.0002);
    total++;
    if (pl1.alive === true) ok++;
    else console.log('   leve matou em t=' + p.t.toFixed(2));

    // (b) 3 px DENTRO do limite: tem de morrer
    const a2 = freshArena();
    const b2 = makeLine(a2, len);
    const p2 = bodyPts(b2)[pts.indexOf(p)];
    const pl2 = place(a2, p2, Math.PI / 2, lim - 3);
    a2.update(0.0002);
    total++;
    if (pl2.alive === false) ok++;
    else console.log('   de verdade nao matou em t=' + p.t.toFixed(2));
  }
  group('encosta leve (nao morre) x encosta de verdade (morre) ao longo do corpo', ok, total);
}

/* ========================================================================== */
/* 4. cabeca do outro (8 direcoes)                                            */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (const ang of DIRS) {
    const arena = freshArena();
    const bot = makeLine(arena, 400);
    // ponto i=0 (cabeca) existe na grade com hw = raio cheio
    const lim = headOf(CFG.snake.startRadius) + bot.radius;
    const px = Math.cos(ang) * (lim - 2);
    const py = Math.sin(ang) * (lim - 2);
    const pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: px, y: py, angle: ang });
    arena.update(0.0002);
    total++;
    if (pl.alive === false) ok++;
    else console.log('   cabeca do outro nao matou em ang=' + (ang * 180 / Math.PI).toFixed(0));
  }
  group('cabeca do outro colide (antes era invisivel na grade)', ok, total);
}

/* ========================================================================== */
/* 5. independencia da ordem dos vermes no array (20 pares)                    */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (let k = 0; k < 20; k++) {
    const ang = (k * Math.PI * 2) / 20;
    const build = (playerFirst) => {
      const arena = freshArena();
      const d = headOf(CFG.snake.startRadius) * 2 + 4;
      const mkBot = () => {
        const b = arena.addSnake({ name: 'Outro', skin: 2, x: 0, y: 0, angle: 0, lengthPx: 300 });
        b.path = [{ x: 0, y: 0 }, { x: -60, y: 0 }, { x: -120, y: 0 }];
        return b;
      };
      let bot, pl;
      if (playerFirst) {
        pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: Math.cos(ang) * d, y: Math.sin(ang) * d, angle: ang + Math.PI });
        bot = mkBot();
      } else {
        bot = mkBot();
        pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: Math.cos(ang) * d, y: Math.sin(ang) * d, angle: ang + Math.PI });
      }
      arena.update(0.0001);
      return { bot: bot.alive, pl: pl.alive };
    };
    const a = build(true);
    const b = build(false);
    total++;
    if (a.pl === b.pl && a.bot === b.bot) ok++;
    else console.log('   ordem mudou o resultado ang=' + (ang * 180 / Math.PI).toFixed(0) + ' A=' + JSON.stringify(a) + ' B=' + JSON.stringify(b));
  }
  group('resultado nao depende da ordem no array', ok, total);
}

/* ========================================================================== */
/* 6. frente a frente: os DOIS morrem                                          */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (let k = 0; k < 6; k++) {
    const ang = k * 1.05;
    const arena = freshArena();
    const bot = arena.addSnake({ name: 'Outro', skin: 2, x: 0, y: 0, angle: 0, lengthPx: 300 });
    bot.path = [{ x: 0, y: 0 }, { x: -60, y: 0 }, { x: -120, y: 0 }];
    const d = headOf(CFG.snake.startRadius) * 2 + 2;
    const pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: Math.cos(ang) * d, y: Math.sin(ang) * d, angle: ang + Math.PI });
    arena.update(0.0001);
    total++;
    if (pl.alive === false && bot.alive === false) ok++;
    else console.log('   frente a frente ang=' + ang.toFixed(1) + ' jogador=' + pl.alive + ' bot=' + bot.alive);
  }
  group('frente a frente mata os dois (duas fases)', ok, total);
}

/* ========================================================================== */
/* 7. turbo: passada rapida nao atravessa (40 situacoes)                       */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (let k = 0; k < 40; k++) {
    const frac = 0.05 + (k % 20) * 0.045; // posicao ao longo do corpo
    const off = 34 + (k % 5) * 6;         // distancia perpendicular inicial
    const arena = freshArena();
    const bot = makeLine(arena, 600);
    const pts = bodyPts(bot);
    const p = pts[Math.min(pts.length - 1, Math.floor(frac * (pts.length - 1)))];
    const pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: p.x, y: off, angle: -Math.PI / 2 });
    pl.boosting = true;

    let died = false;
    for (let f = 0; f < 8 && !died; f++) {
      arena.update(0.05);
      if (!pl.alive) died = true;
    }
    total++;
    if (died) ok++;
    else console.log('   turbo atravessou em frac=' + frac.toFixed(2) + ' off=' + off);
  }
  group('turbo: passada rapida nao atravessa o corpo', ok, total);
}

/* ========================================================================== */
/* 8. salto grande (varredura) com posicao anterior manual                    */
/* ========================================================================== */
{
  const arena = freshArena();
  const bot = makeLine(arena, 400);
  arena.buildGrids();
  const pl = arena.addSnake({ isPlayer: true, name: 'Eu', x: -120, y: 200, angle: -Math.PI / 2 });
  const from = { x: -120, y: 200 };
  // salto de 400 px cruzando o corpo em y=0
  pl.x = -120;
  pl.y = -200;
  const hit = arena.collideInfo(pl, from);
  check('salto grande (varredura) detecta o corpo mesmo longe do destino', Boolean(hit), String(hit));

  const arena2 = freshArena();
  makeLine(arena2, 400);
  arena2.buildGrids();
  const pl2 = arena2.addSnake({ isPlayer: true, name: 'Eu', x: 300, y: 300, angle: 0 });
  const hit2 = arena2.collideInfo(pl2, { x: 300, y: 300 });
  check('salto que passa longe nao detecta', !hit2, String(hit2));
}

/* ========================================================================== */
/* 9. morte contada uma vez + modo Deus                                       */
/* ========================================================================== */
{
  const arena = freshArena();
  let calls = 0;
  arena.onDeath = () => { calls++; };
  const bot = makeLine(arena, 400);
  const pts = bodyPts(bot);
  const mid = pts[5];
  const lim = headOf(CFG.snake.startRadius) + hwAt(bot.radius, mid.t);
  const pl = place(arena, mid, Math.PI / 2, lim - 4);
  for (let i = 0; i < 12; i++) arena.update(0.016);
  check('onDeath chamado UMA vez', calls === 1, 'calls=' + calls);
  check('deathCount = 1', arena.deathCount === 1, 'n=' + arena.deathCount);
  check('arena parou depois da morte', arena.running === false, 'running=' + arena.running);

  const a2 = freshArena();
  const b2 = makeLine(a2, 400);
  const p2 = bodyPts(b2)[5];
  const lim2 = headOf(CFG.snake.startRadius) + hwAt(b2.radius, p2.t);
  const pl2 = place(a2, p2, Math.PI / 2, lim2 - 4);
  pl2.godMode = true;
  for (let i = 0; i < 6; i++) a2.update(0.016);
  check('modo Deus impede a morte por colisao', pl2.alive === true, 'alive=' + pl2.alive);
}

/* ========================================================================== */
/* 10. remoto                                                                 */
/* ========================================================================== */
{
  let ok = 0, total = 0;
  for (let k = 0; k < 20; k++) {
    const ang = (k * Math.PI * 2) / 20;
    const arena = freshArena();
    const rem = makeLine(arena, 400, { remote: true, name: 'Amigo' });
    const all = rem.buildBody(CFG.pathSpacing); // inclui a cabeca (i = 0)
    const p = all[3 + (k % 6)];
    const lim = headOf(CFG.snake.startRadius) + hwAt(rem.radius, p.t);
    const headR = headOf(CFG.snake.startRadius);

    // A colisao olha TODOS os pontos: procura uma folga com margem clara em
    // relacao a qualquer um deles (senao a "folga" escolhida encosta no vizo).
    let pl = null, expect = false, d = 0;
    for (const delta of [-5, +7, -9, +11, -13, +15, -17, +19, -21, +23]) {
      const cand = lim + delta;
      if (cand <= 1) continue;
      const px = p.x + Math.cos(ang) * cand;
      const py = p.y + Math.sin(ang) * cand;
      if (marginOf(all, rem, px, py, headR) < 1.5) continue;
      expect = oracleDead(all, rem, px, py, headR);
      d = cand;
      pl = place(arena, p, ang, cand);
      break;
    }
    if (!pl) continue;
    arena.update(0.0003);
    total++;
    if ((pl.alive === false) === expect && rem.alive === true) ok++;
    else console.log('   remoto k=' + k + ' d=' + d.toFixed(1) + ' esperado=' + expect + ' jogador=' + pl.alive + ' remoto=' + rem.alive);
  }
  group('corpo do remoto colide com a posicao que esta na tela (e o remoto nao morre local)', ok, total);
}

/* ========================================================================== */
/* 11. findSpawn nunca em cima de corpo (200 sorteios)                        */
/* ========================================================================== */
{
  const arena = freshArena();
  const bot = makeLine(arena, 900);
  arena.buildGrids();
  let minDist = Infinity;
  let bad = 0;
  for (let i = 0; i < 200; i++) {
    const sp = arena.findSpawn(0, 0);
    const hits = [];
    arena.bodyGrid.collect(sp.x, sp.y, 60, hits);
    let dmin = Infinity;
    for (const h of hits) {
      dmin = Math.min(dmin, Math.hypot(sp.x - h.x, sp.y - h.y));
    }
    minDist = Math.min(minDist, dmin);
    if (dmin < bot.radius + CFG.snake.startRadius) bad++;
  }
  check('findSpawn nunca cai em cima de corpo', bad === 0, 'casos=' + bad + ' min_dist=' + (minDist === Infinity ? 'inf' : minDist.toFixed(0)));
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail === 0 ? 0 : 1);
