/*
 * scripts/engine-test.mjs
 *
 * Testes do motor NOVO (src/engine/core.js). Roda em node, sem navegador:
 * a simulacao e pura, entao da para provar colisao, morte, comida e respawn
 * com numeros, e nao "no olho".
 *
 * Uso:  node scripts/engine-test.mjs
 */
import { CFG, Snake, Arena, clamp, shortAngle, distPointSeg2 } from '../src/engine/core.js';

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log('PASS  ' + name + (extra ? '  [' + extra + ']' : ''));
  } else {
    fail++;
    console.log('FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}

/** corpo reto vertical em x, de y0 a y1 (para provocar colisao) */
function wall(id, name, x, y0, y1) {
  const s = new Snake({ id, name, x, y: y0, angle: Math.PI / 2 });
  s.lengthPx = y1 - y0;
  s.path = [];
  for (let d = 0; d <= s.lengthPx; d += CFG.pathSpacing) s.path.push({ x, y: y0 + d });
  return s;
}

/* ------------------------------------------------------------------ */
/* 0. utilitarios                                                      */
/* ------------------------------------------------------------------ */

check('shortAngle pelo caminho curto', Math.abs(shortAngle(0.1, -0.1) - -0.2) < 1e-9);
check('clamp', clamp(5, 0, 3) === 3 && clamp(-1, 0, 3) === 0);
check('distPointSeg2 no meio do segmento', distPointSeg2(5, 1, 0, 0, 10, 0) === 1);

/* ------------------------------------------------------------------ */
/* 1. movimento                                                        */
/* ------------------------------------------------------------------ */

{
  CFG.food.target = 0;
  const a = new Arena();
  const s = a.addSnake({ name: 'A', x: 0, y: 0, angle: 0 });
  for (let i = 0; i < 20; i++) a.update(0.05); // 1 s
  check('anda reto na baseSpeed', Math.abs(s.x - 152) < 2, 'x=' + s.x.toFixed(1));
}

{
  const s = new Snake({ id: 99, x: 0, y: 0, angle: 0 });
  s.wantAngle = Math.PI / 2;
  for (let i = 0; i < 10; i++) s.update(0.02); // 0,2 s
  check('curva limitada pelo turnRate', Math.abs(s.angle - 0.78) < 0.02, 'angle=' + s.angle.toFixed(3));
}

{
  const s = new Snake({ id: 100, x: 0, y: 0, angle: 0 });
  s.lengthPx = 400;
  s.path = [];
  for (let d = 0; d <= 400; d += 18) s.path.push({ x: -d, y: 0 });
  const pts = s.buildBody(18);
  let maxErr = 0;
  for (let i = 1; i < pts.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) - 18));
  }
  check('corpo reamostrado a cada 18 px', maxErr < 0.6 && pts.length >= 20, 'pontos=' + pts.length);
}

{
  const a = new Arena();
  const z = a.addSnake({ name: 'Z', x: 0, y: 0, angle: 0 });
  a.update(10); // dt absurdo (aba voltando do segundo plano)
  check('dt gigante e saneado', Math.abs(z.x) <= 152 * 0.05 + 1, 'x=' + z.x.toFixed(1));
}

/* ------------------------------------------------------------------ */
/* 2. colisao e morte                                                  */
/* ------------------------------------------------------------------ */

{
  CFG.food.target = 0;
  const a = new Arena();
  a.addSnake(wall(2, 'Vermelhinho', 200, -200, 200));
  const p = a.addSnake({ name: 'A', x: 150, y: 0, angle: 0, isPlayer: true });

  let died = false;
  for (let i = 0; i < 40 && !died; i++) {
    a.update(0.05);
    died = !p.alive;
  }
  check('cabeca no corpo de outro mata', died && /Vermelhinho/.test(p.deathCause), p.deathCause);
  check('arena parou apos a morte do jogador', a.running === false);
  check('morte registra a causa', p.deathCause.length > 0);
}

{
  // o bug relatado: atravessar o corpo num quadro lento.
  // A cabeca salta de x=80 para x=300 e o corpo esta em x=200.
  const a = new Arena();
  a.addSnake(wall(3, 'Muro', 200, -200, 200));
  const p = a.addSnake({ name: 'A', x: 300, y: 0, angle: 0 });

  a.buildGrids();
  const swept = a.collide(p, { x: 80, y: 0 });

  check('varredura pega tunelamento', swept === true, p.deathCause);
}

{
  // controle: o mesmo salto SEM cruzar o corpo nao pode matar
  const a = new Arena();
  a.addSnake(wall(4, 'Muro', 200, -200, 200));
  const p = a.addSnake({ name: 'A', x: 300, y: 500, angle: 0 });

  a.buildGrids();
  const swept = a.collide(p, { x: 80, y: 500 });

  check('varredura nao mata quem passou longe', swept === false);
}

{
  // sem autocolisao (regra do jogo original)
  const a = new Arena();
  const c = new Snake({ id: 5, name: 'C', x: 0, y: 0, angle: 0 });
  c.lengthPx = 600;
  c.path = [];
  for (let i = 0; i < 34; i++) c.path.push({ x: -i * 18, y: 0 });
  a.snakes.push(c);
  a.buildGrids();

  const hitSelf = a.collide(c, { x: -20, y: 0 });
  check('nao colide consigo mesmo', hitSelf === false);
}

{
  CFG.food.target = 0;
  const a = new Arena();
  const d = a.addSnake({ name: 'D', x: 0, y: 0, angle: 0, isPlayer: true });
  d.lengthPx = 300;
  d.score = 200;
  d.path = [];
  for (let k = 0; k <= 300; k += 18) d.path.push({ x: -k, y: 0 });
  d.kill('teste');

  const before = a.food.length;
  a.handleDeaths(0.05);
  check('morte espalha comida', a.food.length > before, a.food.length - before + ' comidas');
}

{
  CFG.food.target = 0;
  const a = new Arena();
  const bot = a.addSnake({ name: 'Bot', x: 0, y: 0, angle: 0 });
  bot.kill('teste');
  a.handleDeaths(0.05);
  const timerSet = bot.respawnTimer > 0;

  for (let i = 0; i < 100; i++) a.handleDeaths(0.05); // 5 s
  check('bot volta depois do timer', timerSet && bot.alive, 'vivo=' + bot.alive);
}

/* ------------------------------------------------------------------ */
/* 3. comida                                                           */
/* ------------------------------------------------------------------ */

{
  CFG.food.target = 0;
  const a = new Arena();
  const e = a.addSnake({ name: 'E', x: 0, y: 0, angle: 0 });
  e.lengthPx = 200;
  const f = a.spawnFood(30, 0, 5, 13);

  a.update(0.05);
  a.update(0.05);

  check('come a comida e ganha pontos', e.score >= 5 && f.alive === false, 'score=' + e.score);
  check('cresce ao comer', e.lengthPx > 200, 'len=' + e.lengthPx.toFixed(0));
}

{
  CFG.food.target = 0;
  const a = new Arena();
  const e = a.addSnake({ name: 'E', x: 0, y: 0, angle: 0 });
  const far = a.spawnFood(900, 900, 5, 13);
  a.update(0.05);
  check('comida longe nao e comida', far.alive === true && e.score === 0);
}

/* ------------------------------------------------------------------ */
/* 4. rede (espelho do remoto)                                         */
/* ------------------------------------------------------------------ */

{
  const a = new Arena();
  const r = a.addSnake({ name: 'R', x: 0, y: 0, angle: 0, remote: true });
  a.applyRemote(r, { x: 100, y: 50, angle: 1, lengthPx: 400, score: 900 });

  check(
    'applyRemote posiciona o verme do amigo',
    r.x === 100 && r.y === 50 && Math.abs(r.angle - 1) < 1e-9 && r.lengthPx === 400,
    'pos=' + r.x + ',' + r.y,
  );

  const pts = r.buildBody(CFG.pathSpacing);
  check('caminho do remoto fica coerente', pts.length >= 1 && pts[0].x === 100);
}

/* ------------------------------------------------------------------ */
/* 5. carga: 14 vermes + 700 comidas, 600 quadros                      */
/* ------------------------------------------------------------------ */

{
  CFG.food.target = 700;
  const a = new Arena();
  a.addSnake({ name: 'Voce', x: 0, y: 0, angle: 0, isPlayer: true });
  for (let i = 0; i < 14; i++) {
    const sp = a.findSpawn();
    a.addSnake({ name: 'Bot' + i, x: sp.x, y: sp.y, angle: sp.angle });
  }

  const t0 = Date.now();
  for (let i = 0; i < 600; i++) a.update(1 / 60);
  const ms = Date.now() - t0;

  check('600 quadros com 15 vermes e 700 comidas', ms < 4000, ms + ' ms (' + (ms / 600).toFixed(3) + ' ms/quadro)');
  check('nada de NaN na simulacao', Number.isFinite(a.snakes[0].x) && Number.isFinite(a.snakes[0].y));
  check('comida nao vaza', a.food.length <= 800, 'comidas=' + a.food.length);
}

/* ------------------------------------------------------------------ */

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
