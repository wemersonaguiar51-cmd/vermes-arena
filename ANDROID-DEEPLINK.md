# Deep link do login Google no app Android

Retorno OAuth do navegador para o APK:

```
com.vermesarena.app://auth/callback?code=<authorization_code>
```

O esquema **não é inventado**: `com.vermesarena.app` é o `appId` do pacote,
conferido em `assets/capacitor.config.json` (dentro do APK) e nas strings do
`AndroidManifest.xml` (`com.vermesarena.app`, `com.vermesarena.app.MainActivity`).

---

## 1. O que já está no JavaScript (feito, nada a fazer)

`site/assets/admin-auth.js`:

| Peça | Função |
|---|---|
| `deepLinkUrl()` | devolve `com.vermesarena.app://auth/callback` |
| `codeFromDeepLink(url)` | valida esquema/host/caminho e extrai o `code` (query ou fragmento) |
| `bindDeepLink()` | registra `appUrlOpen` no plugin `App` do Capacitor e chama `getLaunchUrl()` no boot |
| `finishBrowserLogin(code)` | troca o `code` + `code_verifier` (PKCE) por sessão em `/auth/v1/token?grant_type=pkce` |

O listener checa capacidade (`Capacitor.Plugins.App`). Sem o plugin instalado
ele fica **inerte** — é o caso do APK atual, cujo `capacitor.plugins.json` é
`[]`. Não há erro: simplesmente não dispara.

Diagnóstico no console do WebView:

```js
VERMES_ADMIN.deepLink()        // "com.vermesarena.app://auth/callback"
VERMES_ADMIN.deepLinkReady()   // false = plugin ausente; true = listener ativo
VERMES_ADMIN.deepLinkCode('com.vermesarena.app://auth/callback?code=ABC123')
```

---

## 2. O que falta no projeto nativo

O APK publicado tem hoje:

- `AndroidManifest.xml`: um único intent-filter (`MAIN` + `LAUNCHER`), **nenhum
  `<data>`**;
- `assets/capacitor.plugins.json`: `[]` — nenhum plugin nativo;
- `MainActivity` com `launchMode=singleTask` (bom: a intent nova chega por
  `onNewIntent` sem recriar a WebView).

Sem o plugin, o Android entrega a intent à activity e a URL se perde — nada
chega ao JavaScript. Por isso o retorno automático exige **recompilar**.

### 2.1 `android/app/src/main/AndroidManifest.xml`

Dentro do `<activity android:name=".MainActivity">`, ao lado do intent-filter
existente (não substitua o outro):

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data
        android:scheme="com.vermesarena.app"
        android:host="auth"
        android:path="/callback" />
</intent-filter>
```

### 2.2 Plugin `@capacitor/app`

No projeto Android (onde está o `package.json` do Capacitor):

```bash
npm install @capacitor/app
npx cap sync android
```

Depois do sync, `capacitor.plugins.json` passa a listar `App`, e o
`bindDeepLink()` do jogo começa a funcionar sozinho — **sem nova alteração de
JavaScript**.

### 2.3 Recompilar e assinar

```bash
# a partir da pasta do projeto Capacitor
npm run build                 # gera dist/ (ou copie site/ -> dist/)
npx cap copy android
cd android
./gradlew assembleRelease     # ou assembleDebug para teste
```

APK de saída: `android/app/build/outputs/apk/release/app-release.apk`.

Assinatura (se ainda não estiver configurada no `build.gradle`):

```bash
apksigner sign --ks sua-chave.jks --out vermes-arena.apk app-release.apk
apksigner verify --print-certs vermes-arena.apk
```

Atenção: se você assinar com uma chave **diferente** da que gerou o APK
instalado, o Android recusa a instalação por cima. Nesse caso desinstale antes
(isso apaga moedas, skins e recorde do `localStorage`).

### 2.4 Supabase

- **Authentication > URL Configuration > Redirect URLs**: inclua
  `com.vermesarena.app://auth/callback` (além de
  `https://skzixekfwj.secvibecloud.com/**`).
- **Authentication > Sign In / Providers > Google**: o provedor precisa estar
  ligado (Client ID/Secret do Google Cloud; Redirect URI do Google continua
  sendo `https://mvrrvergtlimgzderkdo.supabase.co/auth/v1/callback` — o Google
  **não** vê o esquema do app).

---

## 3. Fluxo completo depois de recompilado

```
1. App: toca em "Entrar com Google (abre o navegador)"
2. app -> /auth/v1/authorize?provider=google&code_challenge=...  (navegador externo)
3. Google autentica -> Supabase -> https://skzixekfwj.secvibecloud.com/?code=...
4. Site guarda o code (handoff) e/ou redireciona para com.vermesarena.app://auth/callback?code=...
5. Android entrega a intent -> plugin App -> appUrlOpen -> finishBrowserLogin(code)
6. App troca code + code_verifier (PKCE) por sessão -> guarda em vermes.auth.session.v1
7. owner_claim + my_powers + profile_sync (moedas, skins, recordes)
```

O `code_verifier` nunca sai do aparelho e o `code` é de uso único — mesmo que
alguém veja a URL de retorno, não consegue trocá-la por sessão.

---

## 4. Enquanto não recompilar

O login continua funcionando por dois caminhos, sem tocar no APK:

1. **Ponte pelo banco** (`0008_oauth_handoff.sql`): o site deposita o `code` no
   Supabase e o app retira sozinho a cada 2,5 s (e ao voltar para o primeiro
   plano).
2. **Manual**: o site mostra o código e a URL completa com botões de copiar; no
   app, cole no campo e toque em "Conectar com o codigo".

---

## 5. Alternativa: App Link (https) em vez de esquema customizado

Dispensa esquema próprio, mas exige verificação de domínio:

```xml
<intent-filter android:autoVerify="true">
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="https" android:host="skzixekfwj.secvibecloud.com" android:pathPrefix="/auth" />
</intent-filter>
```

E `https://skzixekfwj.secvibecloud.com/.well-known/assetlinks.json` com o
SHA-256 do certificado que assina o APK. Fingerprint do certificado usado nas
builds atuais:

```
C0:72:C0:34:60:49:BC:CA:05:EA:1F:1D:A5:91:04:66:A2:15:EE:C1:E1:1F:4C:61:1D:87:67:F5:D6:E2:7F:E8
```

Se a chave de assinatura mudar, o fingerprint muda e o App Link para de
funcionar. O esquema customizado não tem esse acoplamento — por isso ele é o
caminho recomendado aqui.
