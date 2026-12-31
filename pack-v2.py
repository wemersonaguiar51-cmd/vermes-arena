#!/usr/bin/env python3
"""
scripts/pack-v2.py

Empacota a v2 (jogo reconstruido) num APK de teste, SEM tocar no site/ atual.

O que faz
  1. monta um diretorio de staging com o layout que vai dentro de
     `assets/public/`:
        index.html          -> a pagina da v2 com os caminhos da raiz
        v2/...              -> pagina, css, parity (bridge/economy/adm/items)
        src/engine/...      -> motor novo (core, loop, renderer, input, ui, net, app, faces)
        site/assets/...     -> os modulos REAIS reaproveitados (chat, admin, selo, perfil)
        assets/...          -> ESPELHO de site/assets
                               (global-chat.js, owner-badge.js, profile-extra.js e
                               seal-menu.js pedem './assets/badge-check.png' e
                               './assets/stickers/*' relativo a RAIZ; sem o espelho
                               isso da 404 no pacote)
  2. assina com scripts/apk-v2.py usando o APK base (as partes nativas ficam).

Uso:
  python3 scripts/pack-v2.py <base.apk> <out.apk> <key.pem> <cert.pem>
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def rewrite_root_index(v2_html: str) -> str:
    """Reescreve os caminhos da v2/index.html para o layout da raiz do pacote."""
    out = v2_html
    # os modulos reais ficam em site/assets/ na raiz do pacote
    out = out.replace('"../site/assets/', '"./site/assets/')
    # a pagina da v2 mora em v2/
    for name in ('v2.css', 'parity.css', 'main.js'):
        out = out.replace('"./' + name + '"', '"./v2/' + name + '"')
    out = out.replace('"./parity/', '"./v2/parity/')
    return out


def main():
    if len(sys.argv) != 5:
        print(__doc__)
        return 2
    base_apk, out_apk, key, cert = sys.argv[1:5]

    for p in (base_apk, key, cert):
        if not os.path.exists(p):
            raise SystemExit('nao encontrei ' + p)

    stage = tempfile.mkdtemp(prefix='v2-pack-')
    try:
        # 1. pagina da v2
        src_v2 = os.path.join(ROOT, 'v2')
        shutil.copytree(src_v2, os.path.join(stage, 'v2'))

        v2_html = open(os.path.join(src_v2, 'index.html'), encoding='utf-8').read()
        open(os.path.join(stage, 'index.html'), 'w', encoding='utf-8').write(
            rewrite_root_index(v2_html)
        )

        # 2. motor novo
        shutil.copytree(os.path.join(ROOT, 'src', 'engine'),
                        os.path.join(stage, 'src', 'engine'))

        # 3. modulos reais (site/assets) - copia sem o bundle antigo nao e
        #    necessario: o bundle nao e referenciado pela v2, mas copiamos
        #    site/assets inteiro para manter os modulos que usam caminhos
        #    relativos entre si.
        shutil.copytree(os.path.join(ROOT, 'site', 'assets'),
                        os.path.join(stage, 'site', 'assets'))

        # 4. espelho na raiz: resolve './assets/...' pedido pelos modulos
        shutil.copytree(os.path.join(ROOT, 'site', 'assets'),
                        os.path.join(stage, 'assets'))

        # 5. assina (o APK base fornece as partes nativas)
        cmd = [sys.executable, os.path.join(ROOT, 'scripts', 'apk-v2.py'),
               'sign', base_apk, stage, key, cert, out_apk]
        subprocess.run(cmd, check=True)

        # 6. confere
        z = zipfile.ZipFile(out_apk)
        pub = [n for n in z.namelist() if n.startswith('assets/public/')]
        print('arquivos em assets/public:', len(pub))
        print('tem assets/badge-check.png na raiz do pacote:',
              'assets/public/assets/badge-check.png' in z.namelist())
        print('tem assets/stickers/gojo.webp na raiz do pacote:',
              'assets/public/assets/stickers/gojo.webp' in z.namelist())
        return 0
    finally:
        shutil.rmtree(stage, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
