# Vermes Arena / Snake Game (v1.0.2)

Jogo `.io` de vermes 100% client-side, reconstruido a partir do APK Android
`base.apk` (`com.vermesarena.app`, versionName 1.0.2) enviado pelo usuario.

## Origem dos arquivos

O APK e um app Capacitor cujo bundle web fica em `assets/public/`. Esse bundle
foi extraido byte a byte para a pasta `site/` deste projeto:

| Arquivo em `site/`        | Origem no APK                        | Tamanho |
|---------------------------|--------------------------------------|---------|
| `index.html`              | `assets/public/index.html`           | 20734 B |
| `assets/index-DFtk13Mf.js`| `assets/public/assets/index-...js`   | 96754 B |
| `assets/index-BCN4gPoU.css`| `assets/public/assets/index-...css` | 31691 B |
| `manifest.webmanifest`    | `assets/public/manifest.webmanifest` |   598 B |
| `badge-verified.png`      | `assets/public/badge-verified.png`   | 20898 B |
| `icons/icon-192.png`      | `assets/public/icons/icon-192.png`   |  9869 B |
| `icons/icon-512.png`      | `assets/public/icons/icon-512.png`   | 28461 B |
| `vermes-arena.apk`        | APK reassinado com a correcao (link "APK") | 3753777 B |

Integridade confirmada por SHA-256: os 7 arquivos do bundle web em `site/` sao
identicos aos do APK.

Arquivos acrescentados por fora do APK (nao existem no pacote original):

| Arquivo em `site/`                | Funcao                                          |
|-----------------------------------|-------------------------------------------------|
| `assets/mobile-scroll-fix.css`    | rolagem vertical/horizontal + adaptacao mobile  |
| `assets/mobile-compact.css`       | paineis compactos (tiles/fontes/padding menores) |
| `assets/scroll-drag.js`           | arrastar para rolar com mouse (desktop)         |
| `assets/mobile-landscape.css`     | celular deitado: tudo menor + todo menu centralizado |
| `assets/online-config.js`         | URL + chave publica do Supabase (modo ONLINE)   |
| `assets/online-client.js`         | cliente Realtime (auth anonima, sala, presence) |
| `assets/online-net.js`            | liga o cliente ao botao ONLINE existente        |
| `assets/online-ui.css`            | ajustes do painel ONLINE                        |

`site/index.html` e o unico arquivo do bundle que recebeu edicao (links do
TikTok, `<link>`/`<script>` novos e `interactive-widget=resizes-content` no
viewport).

## Alteracoes sobre o bundle original

O CSS minificado (`assets/index-BCN4gPoU.css`) continua byte a byte igual ao do
APK. O JS (`assets/index-DFtk13Mf.js`) recebeu **duas linhas adicionadas no fim
do modulo**, nada mais: uma comentario e a linha que expoe a ponte do modo
ONLINE. Removendo esse trecho, o arquivo volta ao SHA-256 exato do APK
(`dddac1f10ecf...`) - e isso que o `npm run check` verifica agora, em vez de
comparar o arquivo inteiro:

```js
globalThis.VERMES_BRIDGE={online:J,ui:ie,arena:function(){return y},screen:function(){return $},profile:function(){return M}};
```

Motivo: `J` (gerenciador do ONLINE), `y` (arena), `ie` (UI/sheet), `$` (tela
atual) e `M` (perfil) sao variaveis locais do modulo minificado. Sem expor
essas referencias, nenhum script externo conseguiria trocar o transporte do
modo ONLINE - que era o objetivo autorizado pelo usuario nesta etapa. O
backup do bundle original esta em `.backup/v1.0.2-bundle/`.

As demais mudancas sao somente em `site/index.html`:

- Botao/chip **TikTok** no rodape do lobby (`#tiktok-link`), no card de login
  (`#tiktok-link-login`) e na tela de fim de jogo (`#tiktok-link-gameover`).
  Todos apontam para `https://www.tiktok.com/@bloxburg.brasil` com
  `target="_blank"` e `rel="noopener noreferrer nofollow"` (sem `opener`,
  sem vazamento de `Referer`, sem endosso de SEO).
- Bloco `<style>` inline com as classes `.fun-chip--tiktok` e `.tiktok-inline`
  (nao havia regra pronta na folha de estilo original).

O bundle nao intercepta cliques em `<a>` (nenhum listener global com
`preventDefault` sobre links), entao os links abrem normalmente. No APK
Capacitor, `allowNavigation` nao inclui `tiktok.com`, portanto o link sai do
WebView e abre no navegador/app externo. Observacao: o TikTok envia
`X-Frame-Options` / `CSP frame-ancestors`, ou seja, nao e possivel embutir o
perfil em `<iframe>` dentro do jogo.

## Correcao geral de rolagem e adaptacao para celulares Android

### Causa raiz encontrada

1. O CSS original define `html,body{touch-action:none}`. Isso bloqueia o
   arrasto por toque (pan) em **todas** as telas, nao so na arena: nenhum menu
   rolava com o dedo.
2. `#login` e `#home` usavam `overflow:hidden` com os blocos filhos em
   `position:absolute`. Em tela pequena os blocos se sobrepunham e o restante do
   conteudo ficava cortado, sem qualquer forma de alcancar as opcoes.
3. `.login-apk` era `position:absolute`, ou seja, cobria parte do card de login
   em telas baixas.
4. No HUD, `#leaderboard` (canto superior esquerdo, `min-width:190px`) e `#quest`
   (centralizado) se sobrepunham abaixo de ~740px de largura.
5. Altura em `100vh` sem `interactive-widget`, entao com a barra de endereco do
   Android ou o teclado aberto as telas ultrapassavam o viewport.
6. **Causa raiz mais grave (encontrada com teste em navegador real)**: `.sheet`,
   `.overlay` e `.adm` usam `display:grid; place-items:center`, e o card usa
   `max-height:88%` / `92%`. Como a linha do grid tem altura indefinida (`auto`),
   o navegador ignora a porcentagem de altura. Resultado: o card cresce alem do
   viewport e o fim do painel fica fora da tela (medido em 393x851:
   `sheet:online` ia de y=56 a y=880 num viewport de 851; em paisagem 851x393
   ia ate y=880 num viewport de 393). O corpo podia ate rolar, mas o card
   inteiro estava cortado - o botao do fim do painel nunca aparecia.
7. Containers em grid com coluna implicita dimensionada por `max-content`
   (`.login-card`, `.sheet-body`, `.adm-body`): em tela de 320px o card media
   296px com filhos de 318px, ou seja, estouro horizontal de 42px.
8. `textarea` sem estilo (o campo "codigo da sala" do painel Online): usa o
   tamanho padrao do navegador e permite redimensionar na horizontal, gerando
   overflow horizontal de 3px em tela pequena.

### O que foi feito

`site/assets/mobile-scroll-fix.css` (carregado depois do CSS do bundle, para
sobrescrever apenas layout e rolagem):

- `html,body` passam a `touch-action:auto`, liberando o pan com o dedo.
- `#game`, `#hud` e `#hud *` continuam com `touch-action:none`: durante a
  partida joystick, turbo e habilidades seguem identicos ao original.
- `.sheet`, `.sheet-body`, `.overlay`, `.card`, `.adm`, `.adm-gate`,
  `.adm-panel`, `#login` e `#home` recebem `overflow-x:auto; overflow-y:auto` e
  `touch-action:pan-x pan-y`, ou seja: rolagem vertical e horizontal, com toque
  e com roda do mouse.
- `overscroll-behavior:contain` em todos eles para nao "vazar" rolagem entre
  camadas; `-webkit-overflow-scrolling:touch` para inercia no iOS.
- `#login` e `#home` viram colunas rolaveis (blocos entram no fluxo, deixam de
  ser `position:absolute`), garantindo que nenhuma opcao fique inalcancavel.
- Camadas decorativas (`.bg-hex`, `.bg-glow`, `.bg-dots`, `.deco`) passam a
  `position:fixed` / `display:none`, para nao criarem area de rolagem fantasma.
- `#app` passa a `height:100dvh` (altura real do aparelho) e o viewport ganha
  `interactive-widget=resizes-content`, para o teclado nao empurrar a tela para
  fora dos limites.
- HUD reorganizada em grid abaixo de 740px: placar e missao empilham na coluna
  da esquerda e moedas, minimapa e botao ADM ficam livres a direita.
- Containers em grid passam a ter coluna definida (`grid-template-columns:
  minmax(0, 1fr)`) e `min-width:0`, para nenhum filho estourar a largura.
- `textarea` so redimensiona na vertical (`resize: vertical`) e campos recebem
  `max-width:100%` + `box-sizing:border-box`.
- Regras extras para telas deitadas (`max-height:470px`) e barras de rolagem
  visiveis/arrastaveis (`scrollbar-width`, `::-webkit-scrollbar`).

`site/assets/scroll-drag.js`:

- Arrastar para rolar com o mouse (desktop/tablet). So atua quando
  `pointerType === 'mouse'`; no toque quem trabalha e a rolagem nativa.
- Ignora `.adm-chip`, `.adm-head`, `.adm-close`, inputs, textarea, select e
  `[role="slider"]`, para nao disputar o gesto com as alcas de arrasto do painel
  ADM nem com campos de formulario.
- So cancela o clique depois de um arrasto real (>= 6px), entao botoes
  continuam clicaveis.
- Nao usa `innerHTML`, `eval`, `document.write` nem qualquer sink de DOM.

Nao foi removido nenhum botao, funcao, animacao, id ou recurso do jogo; a
correcao e aditiva.

### Verificacao

```bash
npm run check     # 28 verificacoes estaticas (rolagem, cascade, bundle intacto)
npm run audit     # auditor de rolagem por TOQUE em Chromium real (CDP)
npm run build     # valida e gera dist/
```

`npm run check` (`scripts/check-layout.mjs`) confirma que o CSS de correcao entra
depois do CSS do bundle, que as regras essenciais existem, que as chaves do CSS
estao balanceadas, que o JS novo tem sintaxe valida e sem sinks perigosos, e que
os dois arquivos do bundle original continuam com os SHA-256 do APK.

`npm run audit` (`scripts/scroll-audit.mjs`) sobe o Chromium headless, emula
toque por CDP e **arrasta o dedo de verdade** em cada tela, medindo se
`scrollTop`/`scrollLeft` mudam:

```bash
node scripts/scroll-audit.mjs site 393 851   # celular em pe
node scripts/scroll-audit.mjs site 851 393   # celular deitado
node scripts/scroll-audit.mjs site 320 480   # tela minima
```

Cobertura: login, lobby, 7 paineis (loja, ranking, configuracoes, recompensas,
diario, skins, efeitos, rostos, online), pausa, fim de jogo, ADM (gate e painel)
e o HUD. Ele tambem mede se algum card fica maior que o viewport e aponta qual
filho esta estourando a largura. Resultado atual: 15/15 alvos rolam e 13/13
layouts sem corte em 320x480, 360x800, 393x851 e 851x393.

O corpo do painel ADM e montado por JS so depois do login; por isso o auditor
injeta linhas sinteticas (mesmas classes do bundle) antes de medir, senao o
teste mediria um painel vazio.

## Paineis compactos (`assets/mobile-compact.css`)

Pedido do usuario: "deixa esse menu todos pequenos, menos os botoes da tela
inicial". A folha nova entra depois de `mobile-scroll-fix.css` e so muda
dimensoes e tipografia dos paineis; nenhum botao, id ou animacao e removido.

Escopo: `@media (max-width:1100px), (max-height:700px)`, ou seja celular e
tablet (em pe ou deitado). Em desktop grande a aparencia original continua.

O que encolhe:

- moldura do painel (`.sheet-card` 540 -> 520px), cabecalho, botao fechar;
- `.skin-grid` (minmax 118 -> 88px) e `.effect-grid` (132 -> 98px): mais
  colunas por linha e tiles menores;
- `skincard`/`effectcard` (padding 10/8 -> 6/5, raio 14 -> 11), nomes 12 ->
  10.5px, precos 11 -> 9.5px, dicas de efeito 10 -> 8.5px;
- loja (`.shop-row`), ranking (`.rank-list`), recompensas/diario
  (`.reward-box`/`.daily-box`), estatisticas (`.sheet-stats`);
- Online: `.online-code` 62 -> 46px de altura minima, status e titulo menores;
- interruptor (`.switch` 56x30 -> 44x24), pausa/fim de jogo (`.card`) e o
  painel ADM inteiro (gate, cabecalho, linhas, botoes, sliders).

O que NAO encolhe (exigencia explicita): os botoes da tela inicial -
`.home-side`, `.home-center`, `.home-top`, `.home-foot`, `.btn-play`,
`.side-btn`, `.mid-btn`, `.profile-card`, `.coins-pill`. O `npm run check`
tem uma verificacao que falha se algum desses seletores aparecer no CSS
compacto.

### Medicao antes/depois (Chromium real, toque emulado)

Paisagem de celular, viewport 904x406 (a mesma proporcao do print do usuario):

| Painel       | Card antes | Card depois | Colunas | Tile antes | Tile depois | Itens na tela |
|--------------|-----------|-------------|---------|------------|-------------|---------------|
| Skins        | 540x550   | 520x394     | 4 -> 5  | 119x108    | 93x81       | 12 -> 15 de 16 |
| Efeitos      | 540x659   | 520x394     | 3 -> 4  | 161x143    | 118x116     | 9 -> 8 (todos os 12 cabem em 3 linhas) |
| Rostos       | 540x412   | 520x359     | 3 -> 4  | 161x163    | 118x130     | 3 -> 6 de 6   |
| Online       | 540x824   | 520x394     | -       | -          | -           | code 62 -> 46 |
| Loja         | 540x319   | 520x269     | -       | -          | -           | - |
| Ranking      | 540x187   | 520x142     | -       | -          | -           | - |
| Recompensas  | 540x246   | 520x194     | -       | -          | -           | - |
| Diario       | 540x230   | 520x178     | -       | -          | -           | - |

Em pe (393x851): Skins 362x1069 -> 373x698 (2 -> 3 colunas, 16/16 itens
visiveis), Efeitos 362x945 -> 373x563 (12/12), Rostos 362x650 -> 373x350,
Online 362x824 -> 373x786.

Botoes do lobby, medidos no mesmo teste: `.btn-play` 271x52 antes e depois,
`.mid-btn` 112x40 antes e depois, `.coins-pill` 181x44 antes e depois -
inalterados.

## Modo ONLINE (`Supabase Realtime`) — fases 0 a 3

Substitui o transporte do painel ONLINE que ja existia (WebRTC P2P, so na mesma
rede Wi-Fi, com copiar/colar de codigos gigantes e um unico adversario fixo no
id `"peer"`) por Supabase Auth anonimo + Realtime Broadcast + Presence.
Nenhum botao novo foi criado: o `[data-sheet="online"]` que ja existe e
interceptado em fase de captura.

### Fase 0 — banco (`supabase/migrations/`)

- `0001_online_rooms.sql`: tabelas `online_rooms` (codigo de 6 chars `A-Z0-9`
  como PK, `host_id`, `status`, `max_players`, `expires_at`) e `online_players`
  (`id = auth.uid()`, nome, skin, efeito, rosto, score, `last_seen`), funcoes
  `online_is_member()` e `online_room_has_space()` (`SECURITY DEFINER`, para
  evitar recursao de RLS), RLS habilitada e 8 policies.
- `0002_realtime_private_channels.sql`: policies em `realtime.messages` para o
  canal ser **privado** - so entra quem tem linha em `online_players` daquela
  sala. O topico e `realtime:room:<CODIGO>` e a policy compara
  `realtime.topic() = 'room:' || room_code`.
- `FORCE ROW LEVEL SECURITY` foi deliberadamente **removido**: aplicado as
  tabelas, ele tambem valeria para o dono (`postgres`), que e quem executa as
  funcoes `SECURITY DEFINER`; o resultado seria default-deny e todo INSERT
  falharia.

### Fases 1 a 3 — cliente, presenca e transporte

| Arquivo em `site/assets/` | Papel |
|---------------------------|-------|
| `online-config.js`        | `url` do projeto + chave publica (`sb_publishable_...`) |
| `online-client.js`        | auth anonima, sala, canal Realtime, presence, broadcast |
| `online-net.js`           | liga o cliente ao botao ONLINE existente e a arena |
| `online-ui.css`           | ajustes do painel (campo de codigo, lista de conectados) |

- **Auth**: `POST /auth/v1/signup` sem e-mail gera um `auth.uid()` anonimo
  (precisa de "Allow anonymous sign-ins" ligado). A sessao fica em
  `localStorage` (`vermes.online.session.v1`) e e renovada por
  `grant_type=refresh_token`.
- **Chave publishable nao e JWT**: `KEY_IS_JWT` decide se o header
  `Authorization` recebe a chave; a `sb_publishable_...` vai somente em
  `apikey`.
- **Protocolo**: Phoenix Channels v1 (`{topic, event, payload, ref}`), envio de
  `phx_join` com `private: true`, `heartbeat` a cada 25 s.
- **Transporte**: `J.connected` passa a ser um getter de `client.joined`,
  `J.sendState` delega ao Broadcast e `J.onPeer` e anulado (desliga o caminho
  WebRTC antigo). O loop do jogo nao mudou: continua perguntando
  `J.connected` e chamando `J.sendState`.
- **Arena**: cada remoto e identificado pelo `auth.uid()` (antes era a constante
  `"peer"`), entao da para ver mais de um adversario. Presenca (`presence_state`
  / `presence_diff`) alimenta a lista "Conectados agora" e remove o verme de
  quem saiu.
- **Sanitizacao**: nome cortado em 14 chars sem caracteres de controle, skin
  limitada a 63, listas brancas de efeito (`fogo, gelo, agua, luz, ouro, plasma,
  arcoiris, colorido, sombra, trovao, veneno`) e rosto (`classico, feliz,
  bravo, fofo, sono, estrela`) iguais as do bundle, posicao/score com clamp,
  `boosting` so aceita `true` booleano. Nada de outro jogador entra como HTML.
- **Taxa**: envio no maximo 10 msg/s (`STATE_MS = 100`) e entrada limitada a
  90 msg/s.
- **Reconexao**: queda do WebSocket agenda reconexao com backoff exponencial
  (1 s, 2 s, 4 s... ate 15 s), renovando a sessao antes.

### Testes

```bash
npm run test:online      # protocolo contra servidor Phoenix falso: 12/12
npm run test:online-ui   # Chromium real (CDP), clique no botao: 16/16
```

`scripts/online-mock-test.mjs` sobe um servidor Realtime falso (HTTP + WS) e
roda dois clientes em contextos isolados: cria sala, entra, valida presence com
2 jogadores, injeta payload hostil (nome com `<h1>` e caractere de controle,
`skin: 1e9`, `score: 1e15`, `boosting: "sim"`), confere rate limit, queda,
reconexao automatica e saida limpa.

`scripts/online-ui-test.mjs` garante em navegador real que: existe exatamente
**um** botao ONLINE, o clique nele abre o painel novo (titulo "Online", "Criar
sala", campo de codigo) e **nao** o painel antigo de Wi-Fi, o campo normaliza o
codigo para 6 chars maiusculos, e `J.connected`/`J.sendState`/`J.onPeer` foram
realmente substituidos.

### Limitacao importante do ambiente

O sandbox **nao tem saida HTTPS** (DNS resolve, conexao e bloqueada). Portanto
o cliente **nao foi testado contra o Supabase real** - a partida com dois
aparelhos precisa ser testada por voce. Para funcionar, no painel do Supabase:

1. rodar as duas migrations no SQL Editor;
2. ligar **Authentication > Sign In / Providers > Allow anonymous sign-ins**.

Sem o passo 2 nao existe `auth.uid()`, as policies negam por padrao e o painel
mostra "Sala inexistente, cheia ou expirada.".

### Ainda nao implementado (combinado para as proximas fases)

- **Arena compartilhada de verdade** (mesma comida, colisao entre jogadores,
  arbitragem de quem comeu primeiro pelo host): hoje cada aparelho ainda gera a
  propria comida e o remoto e espelhado. O host-autoritativo exige mudar o
  motor (`spawnFood`, `rebuildFoodGrid`, `consume`), o que e a fase seguinte.
- **Ligar o resultado ao ranking/pontuacao global** e limpeza automatica de
  salas expiradas.

## Build / execucao

```bash
npm run build     # copia site/ -> dist/ (assets de producao, sem bundler)
npm run preview   # servidor estatico local em [REDACTED_PRIVATE_IP]:5173
npm run check     # guarda de regressao do ajuste de rolagem/mobile
```

Nao ha dependencias npm e nao ha `npm install` necessario: `site/` ja e o bundle
de producao minificado gerado pelo Vite original. O `build` apenas valida e
replica para `dist/`, que e a pasta publicada pelo hosting da Cloud.

## Celular deitado e menus centralizados (`assets/mobile-landscape.css`)

Pedido do usuario: "deixa bem pequeno tudo tela deitado e deixa os menu no meio
da tela todos eles". Terceira camada, carregada depois de `mobile-compact.css`.

1. Centralizacao: `.sheet`, `.overlay` e `.adm` passam a `align-items:center` e
   o card recebe `margin:auto`. Com o `place-items:center` do bundle o card
   maior que a tela era cortado nas DUAS pontas (topo inalcancavel e fim do
   painel fora da area visivel).
2. Paisagem: `@media (orientation: landscape) and (max-height: 640px)` reduz
   moldura, cabecalho, grades, cards, loja, ranking, online, ADM, pausa e fim
   de jogo. Grades em paisagem: skins `minmax(58px)`, efeitos `minmax(64px)`.
3. Os botoes do lobby (`#home`) continuam com o tamanho original - garantido
   por teste em `npm run check`.

Medido em Chromium real (toque emulado), viewport 904x406:

| Painel  | Card        | Tile        | Colunas |
|---------|-------------|-------------|---------|
| Skins   | 560x194     | 64x54       | 8       |
| Efeitos | 560x229     | 64x80       | 8       |
| Rostos  | 560x152     | 64x88       | 8       |
| Loja    | 560x186     | 540x38      | -       |
| Ranking | 560x98      | 177x30      | -       |

Botoes do lobby no mesmo teste: `.btn-play` 271x52 e `.mid-btn` 112x40
(inalterados). Em pe (393x851) nada mudou: Skins seguem com 3 colunas e card
373x698.

## APK instalado (`com.vermesarena.app`) — REASSINADO, veja abaixo

O APK do app instalado continua com o bundle original. A correcao vive em
`site/` / `dist/` (o site publicado). Explicacao: o APK e um pacote Capacitor
fechado, com o bundle web embutido em `assets/public/`; para o app instalado
receber a correcao e preciso recompilar e **reassinar** o pacote.

### O que foi feito agora

Nao existe JDK (`java`, `keytool`), `apksigner`, `zipalign`, `gradle`,
`aapt`/`aapt2`, `zip`/`unzip`, nem rede (npm/curl/pip) neste sandbox — apenas
Python e `openssl`. Mesmo assim o APK foi reconstruido:

`scripts/apk-v2.py` reescreve o ZIP preservando as 437 entradas originais
(byte a byte, incluindo `resources.arsc` STORED e alinhado em 4 bytes),
substitui `assets/public/` pelo `dist/` atual e assina no esquema
**APK Signature Scheme v2** (bloco `0x7109871a`), tudo em Python com
`openssl dgst`.

O entendimento do formato nao foi chutado: `scripts/apk-v2.py verify`
recalcula o digest e valida a assinatura do **APK original**, que passa
(`digest` identico e `Verified OK` via `openssl`). O mesmo codigo gera e valida
o APK novo:

```
python3 scripts/apk-v2.py verify .secvibe/chat-inbox/att_..._base.apk
python3 scripts/apk-v2.py sign   <base.apk> dist <key.pem> <cert.pem> out.apk
python3 scripts/apk-v2.py verify out.apk
```

Detalhe que o teste contra o APK real revelou: no v2 o digest e calculado por
secao (entradas, diretorio central, EOCD) com o chunking de 1 MiB reiniciando
em cada uma, e a assinatura cobre o `signed data` sem o length-prefix externo.

### IMPORTANTE, leia antes de instalar

- O APK novo e assinado com uma chave **nova** (o keystore original nao existe
  aqui). Isso significa que voce precisa **desinstalar o app antigo** antes de
  instalar o novo; o Android recusa atualizacao com assinatura diferente.
- Certificado sha256: `8F:07:D5:25:A0:69:66:E8:13:01:E5:4A:F0:E4:11:11:62:27:9F:F9:70:88:87:F4:97:B8:0B:9E:2E:BB:C6:A9`
  (CN=Vermes Arena Snake Game, O=bloxburg.brasil, BR).
- A chave privada foi gerada em `/tmp/apk-key/key.pem`, fora do repositorio, e
  e descartavel. Guarde-a se quiser publicar atualizacoes futuras sem novo
  desinstalar; se perde-la, cada build novo exige desinstalar/reinstalar.
- O pacote tem 442 entradas (437 preservadas + 5 arquivos web novos), 3753777
  bytes, e `zipfile.testzip()` retorna `None`.

### Alternativa sem instalar nada

- **Usar no navegador / PWA**: o site corrigido abre no Chrome Android com
  rolagem por toque funcionando. O `manifest.webmanifest` tem
  `display:fullscreen` e `start_url:./`, entao "Adicionar a tela inicial" cria
  um icone que abre em tela cheia, sem barra do navegador.
- **Regerar do zero** em maquina com Android Studio/JDK:
  `npx cap sync android && ./gradlew assembleDebug`, depois assinar e instalar.

## Estrutura do jogo

- Motor: `<canvas id="game">` com loop de render, arena, minimapa e HUD em DOM.
- Modos: telas de login/home, HUD de partida, pausa, fim de jogo e paineis
  (`sheet`) de Skins, Efeitos, Rostos, Online e Loja.
- Persistencia: `localStorage` (recorde, moedas, skins, configuracoes).
- Sem rede: o bundle nao usa `fetch`, XHR, WebSocket ou qualquer backend
  (a unica ocorrencia de `fetch` e o polyfill de `modulepreload` do Vite).
  Os "outros jogadores" sao bots locais.
- Caminhos relativos (`./assets/...`), portanto funciona em qualquer subpath.

## Notas de seguranca (nao alteradas de proposito)

A reconstrucao preserva o comportamento original. Dois pontos merecem atencao
caso o jogo evolua:

1. Painel ADM com verificacao client-side: o bundle inclui uma implementacao de
   SHA-256 usada para conferir a senha do painel no proprio navegador
   (CWE-602 / CWE-656 - reliance on client-side enforcement). Qualquer pessoa
   pode ler o hash e habilitar o painel pelo console. Se o painel der poderes
   reais (moedas, skins), mova a verificacao para um servidor.
2. Link `./vermes-arena.apk`: a pagina oferece download do APK. Em producao
   web, publique o APK apenas se for essa a intencao (ele expoe o pacote
   Android completo, incluindo o proprio bundle).

## Chat global (2026-12-30)

Botao `#chat-global-btn` no lobby abre um painel dentro do mesmo `<div id="sheet">`
(herda o X e o Esc). Independe do modo ONLINE: nao entra em sala nem usa o canal
da sala.

Arquivos:
- `supabase/migrations/0005_global_chat.sql` - tabelas `chat_messages` e
  `chat_reports`, triggers de identidade/rate limit/duplicidade, RLS e grants.
- `site/assets/global-chat.js` - painel, envio, denuncias e o canal de avisos.
- `site/assets/global-chat.css` - visual e o modo `chat-mode` do sheet-body.
- `scripts/chat-ui-test.mjs` - dois Chromium isolados contra um Supabase falso.

Transporte: a verdade fica na tabela; o Realtime Broadcast so serve de aviso
(`chat`) e o cliente busca o que faltou por REST (`id=gt.<ultimo>`). Broadcast
forjado nao injeta mensagem falsa. Alem do aviso, ha uma varredura a cada 12 s
enquanto o painel esta aberto.

Regras no banco: uid sempre `auth.uid()`, sem UPDATE/DELETE, 1 msg/1,5 s,
10 msgs/30 s, texto repetido bloqueado por 60 s, 200 caracteres, e 3 denuncias
de uids diferentes escondem a mensagem.

O bundle ganhou uma segunda linha aditiva (`globalThis.VERMES_SKINS=I;`) para o
avatar do chat usar a cor real da skin; a guarda de hash do `check` foi ajustada
para aceitar exatamente essas duas linhas.
