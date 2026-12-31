/*
 * scripts/v2-node-test.mjs
 *
 * Testes em node (sem navegador) do loop de passo fixo e da interpolacao dos
 * jogadores remotos, mais as paletas do renderizador.
 */

import { createLoop, RemoteView } from '../src/engine/loop.js';
import { SKINS, skinOf, EFFECTS } from '../src/engine/renderer.js';

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + name + (extra ? '  [' + extra + ']' : ''));
  } else {
    fail += 1;
    console.log('FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}

/* ------------------------- loop de passo fixo ------------------------- */

let pending = null;
globalThis.requestAnimationFrame = (fn) => {
  pending = fn;
  return 1;
};
globalThis.cancelAnimationFrame = () => {
  pending = null;
};

let updates = 0;
let renders = 0;
let simTime = 0;

const loop = createLoop({
  step: 1 / 60,
  maxSteps: 5,
  update: (dt) => {
    updates += 1;
    simTime += dt;
  },
  render: () => {
    renders += 1;
  },
});

loop.start();

// 60 quadros de 16,666 ms -> deve dar ~60 passos de 1/60
let ts = 0;
for (let i = 0; i < 60; i++) {
  ts += 16.6667;
  const fn = pending;
  pending = null;
  fn(ts);
}

check('loop de passo fixo: 60 quadros = ~60 passos', updates >= 59 && updates <= 61, 'updates=' + updates);
check('loop chama render em todo quadro', renders === 60, 'renders=' + renders);
check('tempo simulado acompanha o relogio', Math.abs(simTime - 1) < 0.05, 'sim=' + simTime.toFixed(3));

// congelamento de 1 segundo: dt e limitado e o numero de passos tem teto
updates = 0;
ts += 1000;
let fn = pending;
pending = null;
fn(ts);

check('quadro de 1 s nao gera rajada de passos', updates <= 5, 'updates=' + updates);
check('quadro de 1 s ainda simula algo', updates >= 3, 'updates=' + updates);

// depois do congelamento, o loop volta ao ritmo normal (sem divida)
updates = 0;
for (let i = 0; i < 30; i++) {
  ts += 16.6667;
  fn = pending;
  pending = null;
  fn(ts);
}
check('depois do congelamento volta ao ritmo', updates >= 29 && updates <= 31, 'updates=' + updates);

loop.stop();
check('stop desliga o loop', loop.running === false);

/* --------------------------- RemoteView ------------------------------ */

const mk = (x = 0, y = 0, angle = 0) => ({ x, y, angle, wantAngle: angle, alive: true, path: [], bodyPoints: [] });

const rv = new RemoteView();
const snake = mk(0, 0, 0);
rv.add('amigo', snake);

// alvo a 100 px: deve aproximar sem pular
const ok1 = rv.setTarget('amigo', { x: 100, y: 50, angle: 1, t: 1000 });
rv.update(1 / 60);
check('setTarget aceita pacote novo', ok1 === true);
check(
  'interpolou (nao teleportou)',
  snake.x > 0 && snake.x < 100 && snake.y > 0 && snake.y < 50,
  'x=' + snake.x.toFixed(1) + ' y=' + snake.y.toFixed(1),
);

// converge em ~1 s
for (let i = 0; i < 90; i++) rv.update(1 / 60);
check(
  'converge para o alvo',
  Math.hypot(100 - snake.x, 50 - snake.y) < 2,
  'erro=' + Math.hypot(100 - snake.x, 50 - snake.y).toFixed(2),
);

// pacote ATRASADO (carimbo menor) e descartado
const okOld = rv.setTarget('amigo', { x: 900, y: 900, angle: 0, t: 900 });
check('pacote fora de ordem e descartado', okOld === false);
rv.update(1 / 60);
check('e o alvo nao mudou', Math.hypot(snake.x - 100, snake.y - 50) < 12, 'x=' + snake.x.toFixed(1));

// carimbo mais novo e aceito
const okNew = rv.setTarget('amigo', { x: 200, y: 50, angle: 1, t: 1200 });
check('carimbo mais novo e aceito', okNew === true);

// teleporte legitimo (muito longe) cola direto
rv.setTarget('amigo', { x: 5000, y: 50, angle: 1, t: 1300 });
check('teleporte grande cola no alvo', snake.x === 5000, 'x=' + snake.x);

// erro maximo cai com o tempo
const e1 = rv.maxErr();
for (let i = 0; i < 5; i++) rv.update(1 / 60);
const e2 = rv.maxErr();
check('erro maximo diminui a cada quadro', e2 < e1 || e1 === 0, e1.toFixed(2) + ' -> ' + e2.toFixed(2));

// remover
rv.remove('amigo');
check('remove tira o remoto', rv.size === 0);

// id desconhecido nao explode
check('id desconhecido e ignorado', rv.setTarget('ninguem', { x: 1, y: 1, t: 1 }) === false);

/* ------------------------------ paletas ------------------------------- */

check('16 skins no renderizador', SKINS.length === 16, 'n=' + SKINS.length);
check('skinOf embrulha indice alto', skinOf(16) === SKINS[0] && skinOf(17) === SKINS[1]);
check('skinOf aceita indice negativo', skinOf(-1) === SKINS[15]);
check('toda skin tem body/dark/pattern', SKINS.every((s) => s.body && s.dark && s.pattern));
check('efeitos conhecidos tem core e glow', EFFECTS.fogo.core && EFFECTS.fogo.glow && EFFECTS.gelo.glow);
check('efeito vazio e null', EFFECTS[''] === null);

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
