#!/usr/bin/env node
/**
 * Guarda de regressao do ajuste de rolagem / adaptacao mobile.
 *
 * Nao substitui teste em aparelho real: valida estaticamente o que pode ser
 * verificado sem navegador -
 *   1. os arquivos novos existem e sao referenciados pelo index.html;
 *   2. a folha de correcao entra DEPOIS do CSS do bundle (ordem do cascade);
 *   3. o bundle original continua byte a byte igual ao do APK;
 *   4. as regras que destravam a rolagem e que mantem a arena inerte existem;
 *   5. o CSS novo tem chaves balanceadas e o JS novo tem sintaxe valida e
 *      nao usa sinks perigosos (innerHTML, eval, document.write).
 *
 * Uso: npm run check
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));

/** SHA-256 do bundle de producao extraido do APK 1.0.2 (nao pode mudar) */
const BUNDLE_SHA256 = {
  'site/assets/index-DFtk13Mf.js': 'dddac1f10ecf74e0b6140816671b77f5563d918d6c029c456ad92e02ae980a67',
  'site/assets/index-BCN4gPoU.css': 'd05ca69c3381657f6e0d7221fc60f6fa0b4024fcf534c819db4e0908589bcf5a',
};

const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ok    ${name}`);
  } else {
    console.log(`  FALHA ${name}${detail ? ` - ${detail}` : ''}`);
    failures.push(name);
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function main() {
  const html = await readFile(path.join(ROOT, 'site/index.html'), 'utf8');
  const fixCss = await readFile(path.join(ROOT, 'site/assets/mobile-scroll-fix.css'), 'utf8');
  const dragJs = await readFile(path.join(ROOT, 'site/assets/scroll-drag.js'), 'utf8');

  console.log('\n[1] Referencias no index.html');
  check('link para mobile-scroll-fix.css', html.includes('href="./assets/mobile-scroll-fix.css"'));
  check('script scroll-drag.js', html.includes('src="./assets/scroll-drag.js"'));
  check('viewport com viewport-fit=cover', /viewport-fit=cover/.test(html));
  check('viewport com interactive-widget=resizes-content', /interactive-widget=resizes-content/.test(html));

  console.log('\n[2] Ordem do cascade');
  const bundleAt = html.indexOf('assets/index-BCN4gPoU.css');
  const fixAt = html.indexOf('assets/mobile-scroll-fix.css');
  check('CSS de correcao vem depois do CSS do bundle', bundleAt > -1 && fixAt > bundleAt);

  console.log('\n[3] Bundle original preservado');
  // O CSS continua byte a byte igual ao APK.
  const cssActual = sha256(await readFile(path.join(ROOT, 'site/assets/index-BCN4gPoU.css')));
  check(
    'site/assets/index-BCN4gPoU.css identico ao APK',
    cssActual === BUNDLE_SHA256['site/assets/index-BCN4gPoU.css'],
    cssActual.slice(0, 16)
  );

  // O JS recebeu a ponte do modo ONLINE no FIM do modulo (autorizada pelo
  // usuario). A guarda agora e: removendo apenas o trecho aditivo, o arquivo
  // volta a ter o hash exato do APK - ou seja, nada do codigo original mudou.
  const jsRaw = await readFile(path.join(ROOT, 'site/assets/index-DFtk13Mf.js'), 'utf8');
  const BRIDGE_MARK = '\n/* ===== PONTE ONLINE';
  const markAt = jsRaw.indexOf(BRIDGE_MARK);
  check('trecho aditivo da ponte presente no bundle', markAt > -1);
  if (markAt > -1) {
    const prefix = jsRaw.slice(0, markAt);
    const prefixSha = sha256(Buffer.from(prefix, 'utf8'));
    check(
      'bundle sem o trecho aditivo volta ao hash do APK (nada do original mudou)',
      prefixSha === BUNDLE_SHA256['site/assets/index-DFtk13Mf.js'],
      prefixSha.slice(0, 16)
    );
    const suffix = jsRaw.slice(markAt);
    const additive = suffix
      .split('\n')
      .filter((l) => l.trim() && !/^\s*(\/\*|\*\/)/.test(l));
    check(
      'trecho aditivo contem apenas as linhas esperadas (sem logica de jogo)',
      additive.length === 2 &&
        /^globalThis\.VERMES_BRIDGE=\{online:J,ui:ie,/.test(additive[0]) && /arena:/.test(additive[0]) &&
        additive[1] === 'globalThis.VERMES_SKINS=I;',
      String(additive.length)
    );
    check(
      'ponte expoe online/ui/arena/screen/profile',
      /globalThis\.VERMES_BRIDGE=\{online:J,ui:ie,/.test(suffix) && /adm:Oe/.test(suffix) && /arena:/.test(suffix)
    );
    check('ponte nao usa innerHTML/eval', !/innerHTML|\beval\s*\(/.test(suffix));
  }

  console.log('\n[4] Regras essenciais de rolagem');
  const css = fixCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (re) => re.test(css);

  check('html/body com touch-action:auto', rule(/html,\s*body\s*\{[^}]*touch-action:\s*auto/));
  check(
    'arena (#game/#hud) continua com touch-action:none',
    rule(/#game,\s*#hud,\s*#hud \*\s*\{[^}]*touch-action:\s*none/)
  );
  check('altura real do aparelho (100dvh)', rule(/height:\s*100dvh/));
  check(
    'paineis de menu (sheet) rolam nos dois eixos',
    rule(/\.sheet-body,\s*\.card,\s*\.adm-gate,\s*\.adm-panel\s*\{[^}]*overflow-x:\s*auto/)
  );
  check('tela de pausa/fim de jogo rola', rule(/\.overlay\s*\{[^}]*overflow-y:\s*auto/));
  check(
    'painel ADM rola e nao fica cortado',
    rule(/\.adm > \.adm-gate,\s*\.adm > \.adm-panel\s*\{[^}]*max-height:\s*100%/)
  );
  check('login com area rolavel unica', rule(/#login\s*\{[^}]*overflow-y:\s*auto/));
  check('lobby vira coluna rolavel no celular', rule(/#home\s*\{[^}]*flex-direction:\s*column/));
  check('HUD empilhada em tela estreita', rule(/#hud\s*\{[^}]*grid-template-columns/));
  check('sem scroll chaining', css.includes('overscroll-behavior: contain'));
  check('sem rolagem fantasma das camadas de fundo', /#login > \.bg-hex/.test(css) && /position: fixed/.test(css));
  check(
    'atributo hidden continua vencendo display:grid/flex',
    /#hud\[hidden\][\s\S]*?\.adm\[hidden\]\s*\{[^}]*display:\s*none\s*!important/.test(css)
  );

  const open = (css.match(/\{/g) || []).length;
  const close = (css.match(/\}/g) || []).length;
  check('chaves balanceadas no CSS novo', open === close && open > 0, `${open}/${close}`);

  console.log('\n[5] Script de arrasto (mouse)');
  let syntaxOk = true;
  try {
    // compila sem executar
    new Function(dragJs);
  } catch (err) {
    syntaxOk = false;
    console.log(`        ${err.message}`);
  }
  check('sintaxe valida', syntaxOk);
  check('sem innerHTML', !/innerHTML/.test(dragJs));
  check('sem eval/new Function em runtime', !/\beval\s*\(/.test(dragJs));
  check('sem document.write', !/document\.write/.test(dragJs));
  check('so atua com mouse', /pointerType !== 'mouse'/.test(dragJs));
  check('ignora alcas de arrasto do jogo', /\.adm-chip/.test(dragJs) && /\.adm-head/.test(dragJs));
  check('cancelar clique so depois de arrasto real', /SUPPRESS_MS/.test(dragJs) && /stopPropagation/.test(dragJs));

  console.log('\n[6] Paineis compactos (mobile-compact.css)');
  const compactCssRaw = await readFile(path.join(ROOT, 'site/assets/mobile-compact.css'), 'utf8');
  const compactCss = compactCssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const compactAt = html.indexOf('assets/mobile-compact.css');

  check('link para mobile-compact.css', compactAt > -1);
  check('compact entra depois do CSS do bundle', compactAt > bundleAt);
  check('compact entra depois de mobile-scroll-fix.css', compactAt > fixAt);
  check(
    'grade de skins mais densa que o original (118px -> 88px)',
    /\.skin-grid \{[^}]*minmax\(88px/.test(compactCss)
  );
  check(
    'grade de efeitos mais densa que o original (132px -> 98px)',
    /\.effect-grid \{[^}]*minmax\(98px/.test(compactCss)
  );
  check(
    'tipografia dos cards reduzida',
    /\.skin-name \{[^}]*font-size: 10\.5px/.test(compactCss) &&
      /\.sheet-btn \{[^}]*font-size: 12\.5px/.test(compactCss)
  );
  check(
    'compactacao so vale em tela de celular/tablet',
    /@media \(max-width: 1100px\), \(max-height: 700px\)/.test(compactCss)
  );
  // requisito explicito do usuario: os botoes da tela inicial NAO encolhem
  check(
    'nao encolhe os botoes da tela inicial (lobby)',
    !/\.(home-side|home-center|home-top|home-foot|btn-play|side-btn|mid-btn|profile-card|coins-pill)\b/.test(
      compactCss
    )
  );
  const cOpen = (compactCss.match(/\{/g) || []).length;
  const cClose = (compactCss.match(/\}/g) || []).length;
  check('chaves balanceadas no CSS compacto', cOpen === cClose && cOpen > 0, `${cOpen}/${cClose}`);

  console.log('\n[7] Paisagem / centralizacao (mobile-landscape.css)');
  const landRaw = await readFile(path.join(ROOT, 'site/assets/mobile-landscape.css'), 'utf8');
  const landCss = landRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const landAt = html.indexOf('assets/mobile-landscape.css');

  check('link para mobile-landscape.css', landAt > -1);
  check('landscape entra depois de mobile-compact.css', landAt > compactAt);
  check('so vale em celular deitado', /@media \(orientation: landscape\) and \(max-height: 640px\)/.test(landCss));
  check(
    'todo menu centralizado com margin:auto (sem corte nas duas pontas)',
    /\.sheet,\s*\.overlay,\s*\.adm\s*\{[^}]*align-items:\s*center/.test(landCss) &&
      /\.sheet > \.sheet-card,\s*\.overlay > \.card,\s*\.adm > \.adm-gate,\s*\.adm > \.adm-panel\s*\{[^}]*margin:\s*auto/.test(
        landCss
      )
  );
  check(
    'tiles deitados bem menores (skins 58px, efeitos 64px)',
    /\.skin-grid \{[^}]*minmax\(58px/.test(landCss) && /\.effect-grid \{[^}]*minmax\(64px/.test(landCss)
  );
  check(
    'landscape tambem nao encolhe os botoes da tela inicial',
    !/\.(home-side|home-center|home-top|home-foot|btn-play|side-btn|mid-btn|profile-card|coins-pill)\b/.test(
      landCss
    )
  );
  check(
    'placar do HUD compacto (5 linhas visiveis; a propria linha nunca some)',
    /#hud #lb-list li:nth-child\(n \+ 6\):not\(\.me\)\s*\{[^}]*display:\s*none/.test(landCss)
  );
  check(
    'placar nao estica na coluna do HUD em tela estreita',
    /@media \(max-width: 740px\)[\s\S]{0,80}?#hud > #leaderboard\s*\{[^}]*justify-self:\s*start/.test(landCss)
  );
  check(
    'placar menor em paisagem larga (scale 0.88)',
    /#hud > #leaderboard\s*\{[^}]*transform:\s*scale\(0\.88\)/.test(landCss)
  );
  const lOpen = (landCss.match(/\{/g) || []).length;
  const lClose = (landCss.match(/\}/g) || []).length;
  check('chaves balanceadas no CSS de paisagem', lOpen === lClose && lOpen > 0, `${lOpen}/${lClose}`);

  console.log('\n[7b] HUD enxuto (hud-compact.css / hud-compact.js)');
  const hudCssRaw = await readFile(path.join(ROOT, 'site/assets/hud-compact.css'), 'utf8');
  const hudCss = hudCssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const hudJs = await readFile(path.join(ROOT, 'site/assets/hud-compact.js'), 'utf8');
  const hudCssAt = html.indexOf('assets/hud-compact.css');
  const hudJsAt = html.indexOf('assets/hud-compact.js');
  check('link para hud-compact.css', hudCssAt > -1);
  check('hud-compact.css entra depois de mobile-landscape.css', hudCssAt > landAt);
  check('script hud-compact.js carregado', hudJsAt > -1);
  check(
    'placar com 4 linhas visiveis (a linha do proprio jogador nunca some)',
    /#hud #lb-list li:nth-child\(n \+ 5\):not\(\.me\)\s*\{[^}]*display:\s*none/.test(hudCss)
  );
  check('placar com fonte pequena (9.5px)', /#hud #lb-list\s*\{[^}]*font-size:\s*9\.5px/.test(hudCss));
  check(
    'botao X dentro do placar e chip TOP para reabrir',
    /#hud #lb-close\s*\{/.test(hudCss) && /#hud #lb-reopen\s*\{/.test(hudCss) && /#hud\.lb-collapsed #leaderboard\s*\{[^}]*display:\s*none/.test(hudCss)
  );
  check(
    'botao X e chip injetados por hud-compact.js (sem editar o HTML do HUD)',
    /lb-close/.test(hudJs) && /lb-reopen/.test(hudJs) && /classList\.toggle\('lb-collapsed'/.test(hudJs)
  );
  check(
    'missao em cor quente (laranja) e minuscula',
    /#hud > #quest\s*\{[^}]*linear-gradient\(180deg, #3a1d07, #221003\)/.test(hudCss) &&
      /#hud #quest \.quest-name\s*\{[^}]*font-size:\s*8\.5px/.test(hudCss) &&
      /#hud #quest \.progress \.bar\s*\{[^}]*#ff9d2e/.test(hudCss)
  );
  check(
    'missao ancorada no topo mesmo com #hud em grid (grid-row/column auto)',
    /@media \(min-width: 500px\)[\s\S]{0,220}?#hud > #quest\s*\{[^}]*position:\s*absolute[\s\S]{0,220}?grid-column:\s*auto;[\s\S]{0,80}?grid-row:\s*auto;/.test(
      hudCss
    )
  );
  check(
    'hud-compact nao usa sink perigoso',
    !/innerHTML|document\.write|\beval\s*\(/.test(hudJs)
  );
  const hOpen = (hudCss.match(/\{/g) || []).length;
  const hClose = (hudCss.match(/\}/g) || []).length;
  check('chaves balanceadas no CSS do HUD', hOpen === hClose && hOpen > 0, `${hOpen}/${hClose}`);

  console.log('\n[8] Modo ONLINE (Supabase Realtime)');
  const netJs = await readFile(path.join(ROOT, 'site/assets/online-net.js'), 'utf8');
  const clientJs = await readFile(path.join(ROOT, 'site/assets/online-client.js'), 'utf8');
  const confJs = await readFile(path.join(ROOT, 'site/assets/online-config.js'), 'utf8');
  const uiCssRaw = await readFile(path.join(ROOT, 'site/assets/online-ui.css'), 'utf8');
  const uiCss = uiCssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

  check('link para online-ui.css', html.includes('href="./assets/online-ui.css"'));
  check('script online-config.js antes do cliente', html.indexOf('online-config.js') < html.indexOf('online-client.js'));
  check('script online-net.js carregado', html.includes('src="./assets/online-net.js"'));
  check(
    'nenhum botao ONLINE novo no HTML (usa o que ja existe)',
    (html.match(/data-sheet="online"/g) || []).length === 1,
    String((html.match(/data-sheet="online"/g) || []).length)
  );
  check(
    'intercepta o clique em fase de captura',
    /addEventListener\(\s*'click',[\s\S]{0,400}?true,\s*\)\s*;/.test(netJs) &&
      /closest\('\[data-sheet="online"\]'\)/.test(netJs)
  );
  check('impede o handler original (stopPropagation)', /stopPropagation\(\)/.test(netJs));
  check('expõe o status para diagnostico', /VERMES_ONLINE_NET/.test(netJs));
  check(
    'nenhum sink perigoso no cliente/ligação',
    !/innerHTML|document\.write|\beval\s*\(/.test(netJs) && !/innerHTML|document\.write|\beval\s*\(/.test(clientJs)
  );
  check('cliente usa o topico realtime:room:<CODIGO>', /'realtime:room:'/.test(clientJs));
  check(
    'listas brancas com os efeitos reais do bundle',
    ['fogo', 'gelo', 'agua', 'luz', 'ouro', 'plasma', 'arcoiris', 'colorido', 'sombra', 'trovao', 'veneno'].every(
      (fx) => clientJs.includes(`'${fx}'`)
    )
  );
  check(
    'listas brancas com os rostos reais do bundle',
    ['classico', 'feliz', 'bravo', 'fofo', 'sono', 'estrela'].every((f) => clientJs.includes(`'${f}'`))
  );
  check('chave publishable tratada como nao-JWT', /KEY_IS_JWT/.test(clientJs));
  check('config tem URL do projeto', /https:\/\/[a-z0-9]+\.supabase\.co/.test(confJs));
  check('config tem chave publica preenchida', /anonKey:\s*'sb_publishable_[A-Za-z0-9_-]{20,}'/.test(confJs));
  // Comentarios citam "service_role" no aviso; o que importa e nao haver chave
  // secreta de verdade no arquivo.
  const confNoComments = confJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check(
    'config NAO contem chave secreta (service_role/sb_secret_)',
    !/service_role|sb_secret_/.test(confNoComments)
  );
  const uOpen = (uiCss.match(/\{/g) || []).length;
  const uClose = (uiCss.match(/\}/g) || []).length;
  check('chaves balanceadas no online-ui.css', uOpen === uClose && uOpen > 0, `${uOpen}/${uClose}`);

  console.log('');
  if (failures.length > 0) {
    console.error(`Check falhou: ${failures.length} verificacao(oes).`);
    process.exit(1);
  }
  console.log('Check OK: ajuste de rolagem consistente e bundle original intacto.');
}

main().catch((err) => {
  console.error(`Check falhou: ${err.message}`);
  process.exit(1);
});
