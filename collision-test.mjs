/*
 * scripts/collision-test.mjs
 *
 * Testes da colisao (node, motor puro).
 *
 * Cobre os casos que o jogador relatou como intermitentes:
 *   1. encostar de leve na CAUDA fina nao pode matar;
 *   2. encostar de lado no CORPO grosso mata;
 *   3. bater de FRENTE na cabeca do outro mata (antes atravessava);
 *   4. passada rapida (turbo) nao atravessa o corpo;
 *   5. remoto: a colisao usa a posicao interpolada (a mesma desenhada);
 *   6. morte processada UMA vez (onDeath 1x, deathCount 1);
 *   7. nascimento/renascimento nunca em cima de um corpo;
 *   8. depois da morte a arena para.
 */
import { Arena, CFG, clamp } from '../src/engine/core.js';

let pass = 0;
let fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log('PASS  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
  else { fail++; console.log('FAIL  ' + name + (info !== undefined ? '  [' + info + ']' : '')); }
}

const R = CFG.snake.startRadius; // 13
const headOf = (r) => r * 0.82;

/** meia-largura que o motor usa para o ponto de indice i do corpo */
function hwAt(t) { return R * (1 - 0.66 * clamp(t, 0, 1)); }

function makeBotLine(arena, len) {
  const bot = arena.addSnake({ name: 'Muro', skin: 1, x: 0, y: 0, angle: 0, lengthPx: len });
  bot.path = [];
  for (let d = 0; d <= len; d += 18) bot.path.push({ x: -d, y: 0 });
  bot.lengthPx = len;
  return bot;
}

function freshArena() {
  return new Arena({ halfW: 1000, halfH: 700 });
}

/* 1. encostar de leve na cauda fina nao mata -------------------------------- */
{
  const arena = freshArena();
  const bot = makeBotLine(arena, 300);
  const pts = bot.buildBody(CFG.pathSpacing);
  const tail = pts[pts.length - 1];
  const t = clamp(tail.t || 0, 0, 1);
  const sumNovo = headOf(R) + hwAt(t);          // o que o motor usa agora
  const sumAntigo = headOf(R) + R * 0.85;        // o constante de antes

  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: tail.x, y: tail.y + sumNovo + 3, angle: -Math.PI / 2 });
  arena.update(0.001);
  check('encostar de leve na cauda fina NAO mata', player.alive === true, 'dist=' + (sumNovo + 3).toFixed(1) + ' limite=' + sumNovo.toFixed(1));
  check('  (o valor antigo 0.85*r mataria nessa distancia)', sumAntigo > sumNovo + 3, 'antigo=' + sumAntigo.toFixed(1) + ' novo=' + sumNovo.toFixed(1));
}

/* 1b. bem em cima da cauda mata ------------------------------------------- */
{
  const arena = freshArena();
  const bot = makeBotLine(arena, 300);
  const pts = bot.buildBody(CFG.pathSpacing);
  const tail = pts[pts.length - 1];
  const t = clamp(tail.t || 0, 0, 1);
  const sum = headOf(R) + hwAt(t);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: tail.x, y: tail.y + sum - 3, angle: -Math.PI / 2 });
  arena.update(0.001);
  check('encostando de verdade na cauda morre', player.alive === false, 'dist=' + (sum - 3).toFixed(1) + ' limite=' + sum.toFixed(1));
}

/* 2. contato lateral no corpo grosso mata --------------------------------- */
{
  const arena = freshArena();
  const bot = makeBotLine(arena, 400);
  const pts = bot.buildBody(CFG.pathSpacing);
  const mid = pts[5];
  const t = clamp(mid.t || 0, 0, 1);
  const sum = headOf(R) + hwAt(t);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: mid.x, y: mid.y + sum - 4, angle: Math.PI });
  arena.update(0.001);
  check('encostar de lado no corpo mata', player.alive === false, 't=' + t.toFixed(2) + ' limite=' + sum.toFixed(1));
}

/* 2b. lateral longe nao mata ---------------------------------------------- */
{
  const arena = freshArena();
  const bot = makeBotLine(arena, 400);
  const pts = bot.buildBody(CFG.pathSpacing);
  const mid = pts[5];
  const t = clamp(mid.t || 0, 0, 1);
  const sum = headOf(R) + hwAt(t);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: mid.x, y: mid.y + sum + 8, angle: Math.PI });
  arena.update(0.001);
  check('lateral com folga de 8 px nao morre', player.alive === true, 'folga=8');
}

/* 3. cabeca contra cabeca mata (antes atravessava) ------------------------ */
{
  const arena = freshArena();
  const bot = arena.addSnake({ name: 'Outro', skin: 2, x: 0, y: 0, angle: 0, lengthPx: 200 });
  bot.path = [{ x: 0, y: 0 }, { x: -30, y: 0 }, { x: -60, y: 0 }, { x: -90, y: 0 }];
  const dist = headOf(R) + R - 3; // dentro do raio da cabeca do outro
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: dist, y: 0, angle: Math.PI });
  arena.update(0.001);
  check('bater de frente na cabeca do outro morre', player.alive === false, 'dist=' + dist.toFixed(1));

  const arena2 = freshArena();
  const bot2 = arena2.addSnake({ name: 'Outro', skin: 2, x: 0, y: 0, angle: 0, lengthPx: 200 });
  bot2.path = [{ x: 0, y: 0 }, { x: -30, y: 0 }, { x: -60, y: 0 }, { x: -90, y: 0 }];
  const player2 = arena2.addSnake({ isPlayer: true, name: 'Eu', x: 60, y: 0, angle: Math.PI });
  arena2.update(0.001);
  check('de frente com folga nao morre', player2.alive === true, 'dist=60');
}

/* 4. passada rapida (turbo) nao atravessa --------------------------------- */
{
  const arena = freshArena();
  makeBotLine(arena, 400);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 40, y: 1, angle: Math.PI, lengthPx: 600 });
  player.boosting = true;
  let died = false;
  for (let i = 0; i < 12 && !died; i++) {
    arena.update(0.05); // pior caso do clamp: 268 px/s * 0.05 = 13.4 px por quadro
    if (!player.alive) died = true;
  }
  check('passada rapida com turbo atravessa? nao: morre', died === true, 'died=' + died);
}

/* 5. remoto: colisao usa a posicao (interpolada) do motor ----------------- */
{
  const arena = freshArena();
  const rem = arena.addSnake({ name: 'Amigo', skin: 3, remote: true, x: 500, y: 500, angle: 0, lengthPx: 300 });
  rem.path = [{ x: 500, y: 500 }, { x: 380, y: 500 }];
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 500, y: 560, angle: -Math.PI / 2 });
  arena.update(0.001);
  check('remoto longe nao mata', player.alive === true, 'dist=60');

  // o mesmo remoto, agora encostado
  rem.path = [];
  for (let d = 0; d <= 320; d += 18) rem.path.push({ x: 500 - d, y: 500 });
  const pts = rem.buildBody(CFG.pathSpacing);
  const p0 = pts[0];
  player.x = p0.x;
  player.y = p0.y + headOf(R) + R - 2;
  arena.update(0.001);
  check('remoto encostado mata (mesma posicao do desenho)', player.alive === false, 'dist=' + (headOf(R) + R - 2).toFixed(1));

  // remoto NUNCA morre por colisao local (e espelho da rede)
  check('remoto nao e morto pela colisao local', rem.alive === true);
}

/* 6. morte processada UMA vez --------------------------------------------- */
{
  const arena = freshArena();
  let calls = 0;
  arena.onDeath = () => { calls++; };
  makeBotLine(arena, 400);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 0, y: 2, angle: Math.PI });
  for (let i = 0; i < 20; i++) arena.update(0.016);
  check('onDeath chamado 1 vez', calls === 1, 'calls=' + calls);
  check('deathCount conta 1', (arena.deathCount || 0) >= 1, 'count=' + arena.deathCount);
  check('arena parou depois da morte', arena.running === false);
  check('jogador morto', player.alive === false, player.deathCause);
}

/* 6b. colisoes repetidas no mesmo quadro nao duplicam a morte ------------- */
{
  const arena = freshArena();
  let calls = 0;
  arena.onDeath = () => { calls++; };
  makeBotLine(arena, 400);
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 0, y: 0, angle: Math.PI });
  for (let i = 0; i < 5; i++) player.kill('teste');
  arena.update(0.016);
  arena.update(0.016);
  check('kill() repetido + update nao duplica onDeath', calls === 1, 'calls=' + calls);
}

/* 7. nascimento nunca em cima de um corpo -------------------------------- */
{
  const arena = freshArena();
  const bot = makeBotLine(arena, 900);
  bot.path = [];
  for (let x = -900; x <= 900; x += 40) bot.path.push({ x, y: 0 });
  for (let x = -900; x <= 900; x += 40) bot.path.push({ x: 900, y: x / 4 });
  bot.lengthPx = 3000;

  let worst = Infinity;
  for (let i = 0; i < 120; i++) {
    const sp = arena.findSpawn(0, 0);
    const pts = bot.buildBody(36);
    for (const p of pts) {
      const d = Math.hypot(p.x - sp.x, p.y - sp.y);
      if (d < worst) worst = d;
    }
  }
  check('findSpawn nunca cai em cima de corpo', worst > R + 60, 'min_dist=' + worst.toFixed(0));

  const sp2 = arena.findSpawn(0, 0);
  check('findSpawn devolve ponto valido', Number.isFinite(sp2.x) && Number.isFinite(sp2.y) && Number.isFinite(sp2.angle));
}

/* 7b. bot que renasce nao aparece dentro do jogador ---------------------- */
{
  const arena = freshArena();
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 0, y: 0, angle: 0, lengthPx: 1200 });
  player.path = [];
  for (let d = 0; d <= 1200; d += 30) player.path.push({ x: d, y: 0 });

  let bad = 0;
  for (let i = 0; i < 60; i++) {
    const bot = arena.addSnake({ name: 'Bot' + i, x: 0, y: 0, angle: 0 });
    bot.respawnTimer = 0.0001;
    bot.alive = false;
    bot.corpseDone = true; // ja passou pela morte, so o timer age
    arena.update(0.2);
    arena.update(0.2);
    const pts = player.buildBody(36);
    for (const p of pts) {
      if (Math.hypot(p.x - bot.x, p.y - bot.y) < R + 40) { bad++; break; }
    }
    arena.removeSnake(bot);
  }
  check('bot nao renasce dentro do jogador', bad === 0, 'casos=' + bad);
}

/* 8. o corpo do jogador continua matando quem bate nele ------------------ */
{
  const arena = freshArena();
  const player = arena.addSnake({ isPlayer: true, name: 'Eu', x: 0, y: 0, angle: 0, lengthPx: 600 });
  player.path = [];
  for (let d = 0; d <= 620; d += 20) player.path.push({ x: d, y: 0 });
  const bot = arena.addSnake({ name: 'Bot', x: 300, y: headOf(R) + hwAt(0.5) - 3, angle: -Math.PI / 2 });
  arena.update(0.001);
  check('bot que bate no corpo do jogador morre (e o jogador nao)', bot.alive === false && player.alive === true);
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
