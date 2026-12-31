# Versao hibrida (lobby antigo + partida V2)

O APK `hybrid-hud-test.apk` (e os APKs hibridos anteriores) carrega o modo
hibrido. **O site publicado NAO** — o `site/index.html` fica sem estas quatro
linhas de proposito, para o jogo no ar continuar o antigo. Para ligar o
hibrido na web, acrescente antes de `</head>`:

```html
<!-- VERSAO HIBRIDA: lobby antigo fora da partida + motor/render V2 na partida -->
<link rel="stylesheet" href="./assets/hybrid.css" />
<link rel="stylesheet" href="./assets/hybrid-hud.css" />
<script type="module" src="./assets/hybrid.js"></script>
<script defer src="./assets/hybrid-hud.js"></script>
```

Depois: `npm run build` e publicar.

## Arquivos

| Arquivo | Papel |
|---|---|
| `site/assets/hybrid.js` | intercepta o botao Jogar e inicia o motor V2 (a arena antiga nunca e criada) |
| `site/assets/hybrid.css` | CSS da V2 sem os resets que quebrariam o lobby antigo + overlay `#hy-v2` |
| `site/assets/hybrid-hud.js` | botao SPEED (turbo), botao ADM na partida, radar, e a ligacao das opcoes do ADM ao motor V2 |
| `site/assets/hybrid-hud.css` | estilo dos controles flutuantes e do ADM flutuante |
| `site/v2engine/*` | motor + renderizador da V2 (core/renderer intocados) |

## Controles da partida

- **SPEED** (canto inferior direito): turbo da V2 (`player.boosting`), no toque e
  no mouse. Arrastavel; a posicao fica em `va.hud.pos`.
- **ADM** (canto superior direito): abre o painel ADM antigo, que continua
  atras da senha. Durante a partida o painel nao e mais modal: fica flutuante,
  arrastavel pelo cabecalho e preso aos limites da tela.
- **Radar** (cheat do ADM): painel com nome, distancia e seta de cada verme.

## Opcoes do ADM ligadas no motor V2

Velocidade, Grossura, Vida infinita, Radar, Esconder efeitos, Cobra invisivel,
Agilidades infinitas, Dinheiro infinito, Teleporte (centro / perto do lider),
Pontos (+1.000 / +10.000 / +100.000) e Encher moedas.

## Teste

```
npm run test:hybrid:hud
```

O teste injeta as quatro tags em `site/index.html` (que fica sem elas), entao
roda mesmo com o site publicado no modo antigo.
