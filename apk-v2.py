#!/usr/bin/env python3
"""
apk-v2.py - verificador e assinador APK Signature Scheme v2 (ZIP + v2 block).

Sem JDK, sem apksigner, sem zip no sandbox: aqui o bloco v2 e escrito a mao.

Ordem de confianca:
  1. `verify <apk>` valida a assinatura v2 de um APK *real* (inclusive o
     original). Se isso passa, o formato entendido aqui (layout do bloco,
     quais bytes entram no digest, quais bytes sao assinados) esta correto.
  2. `sign` usa exatamente o mesmo codigo de formato para produzir o APK novo.

Uso:
  python3 scripts/apk-v2.py verify base.apk
  python3 scripts/apk-v2.py sign <in.apk> <site/> <key.pem> <cert.pem> <out.apk>
"""
import hashlib
import os
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib

MAGIC = b'APK Sig Block 42'
V2_ID = 0x7109871A
CHUNK = 1024 * 1024
ALG_RSA_PKCS1_SHA256 = 0x0103


# ---------------------------------------------------------------- utilidades
def lp(data: bytes) -> bytes:
    return struct.pack('<I', len(data)) + data


def read_lp(buf: bytes, off: int):
    (n,) = struct.unpack_from('<I', buf, off)
    return buf[off + 4: off + 4 + n], off + 4 + n


def find_eocd(data: bytes) -> int:
    i = data.rfind(b'PK\x05\x06')
    if i < 0:
        raise ValueError('EOCD nao encontrado')
    return i


def locate_signing_block(data: bytes):
    """Retorna (block_start, block_end, pairs) do APK Signing Block."""
    eocd = find_eocd(data)
    (cd_size, cd_off) = struct.unpack_from('<II', data, eocd + 12)
    if cd_off + cd_size != eocd:
        raise ValueError('central directory nao termina no EOCD')
    if data[cd_off - 16: cd_off] != MAGIC:
        return None
    (size,) = struct.unpack_from('<Q', data, cd_off - 24)
    start = cd_off - size - 8
    (head_size,) = struct.unpack_from('<Q', data, start)
    if head_size != size:
        raise ValueError('tamanhos do bloco divergentes')
    pairs = {}
    p = start + 8
    end = cd_off - 24
    while p < end:
        (ln,) = struct.unpack_from('<Q', data, p)
        (pid,) = struct.unpack_from('<I', data, p + 8)
        pairs[pid] = data[p + 12: p + 8 + ln]
        p += 8 + ln
    return start, cd_off, pairs


def chunked_digest(sections) -> bytes:
    """Digest no esquema v2: chunks de 1 MiB sobre a concatenacao das secoes."""
    digests = []
    for sec in sections:
        for i in range(0, len(sec), CHUNK):
            part = sec[i: i + CHUNK]
            h = hashlib.sha256()
            h.update(b'\xa5')
            h.update(struct.pack('<I', len(part)))
            h.update(part)
            digests.append(h.digest())
    h = hashlib.sha256()
    h.update(b'\x5a')
    h.update(struct.pack('<I', len(digests)))
    for d in digests:
        h.update(d)
    return h.digest()


def apk_section_list(data: bytes, block_start: int):
    eocd = find_eocd(data)
    (cd_size, _) = struct.unpack_from('<II', data, eocd + 12)
    s1 = data[:block_start]
    s2 = data[eocd - cd_size: eocd]
    s3 = bytearray(data[eocd: eocd + 22])
    struct.pack_into('<I', s3, 16, block_start)
    return [s1, s2, bytes(s3)]


def apk_sections(data: bytes, block_start: int) -> bytes:
    """Secao 1 + 2 + 3 (EOCD com o offset do CD trocado pelo do bloco)."""
    eocd = find_eocd(data)
    (cd_size, _) = struct.unpack_from('<II', data, eocd + 12)
    s1 = data[:block_start]
    s2 = data[eocd - cd_size: eocd]
    s3 = bytearray(data[eocd: eocd + 22])
    struct.pack_into('<I', s3, 16, block_start)
    return s1 + s2 + bytes(s3)


def parse_v2(value: bytes):
    signers_blob, _ = read_lp(value, 0)
    signers = []
    p = 0
    while p < len(signers_blob):
        signer, p = read_lp(signers_blob, p)
        signed_data, q = read_lp(signer, 0)          # bytes assinados
        sigs_blob, q = read_lp(signer, q)
        pubkey, q = read_lp(signer, q)
        sigs = []
        r = 0
        while r < len(sigs_blob):
            rec, r = read_lp(sigs_blob, r)
            (alg,) = struct.unpack_from('<I', rec, 0)
            sig, _ = read_lp(rec, 4)
            sigs.append((alg, sig))
        # digests/certs/attrs ficam dentro do signed_data
        digests_blob, sd_p = read_lp(signed_data, 0)
        certs_blob, sd_p = read_lp(signed_data, sd_p)
        digests = {}
        r = 0
        while r < len(digests_blob):
            rec, r = read_lp(digests_blob, r)
            (alg,) = struct.unpack_from('<I', rec, 0)
            dg, _ = read_lp(rec, 4)
            digests[alg] = dg
        certs = []
        r = 0
        while r < len(certs_blob):
            c, r = read_lp(certs_blob, r)
            certs.append(c)
        signers.append(dict(signed_data=signed_data, sigs=sigs, pubkey=pubkey,
                            digests=digests, certs=certs))
    return signers


# ------------------------------------------------------------------- verify
def cmd_verify(path):
    data = open(path, 'rb').read()
    loc = locate_signing_block(data)
    if not loc:
        print('sem APK Signing Block')
        return 1
    start, end, pairs = loc
    print(f'bloco de assinatura: {start}..{end} ({end - start} B), ids={[hex(k) for k in pairs]}')
    value = pairs.get(V2_ID)
    if value is None:
        print('sem bloco v2')
        return 1
    signers = parse_v2(value)
    print(f'signers: {len(signers)}')
    ok = True
    for i, s in enumerate(signers):
        print(f'-- signer {i}: {len(s["certs"])} cert(s), alg={[hex(a) for a, _ in s["sigs"]]}')
        dig = section_digest(apk_section_list(data, start))
        declared = s['digests'].get(ALG_RSA_PKCS1_SHA256)
        print('   digest declarado:', declared.hex() if declared else None)
        print('   digest calculado:', dig.hex())
        if declared != dig:
            print('   DIGEST DIVERGENTE')
            ok = False
        with tempfile.TemporaryDirectory() as td:
            sp = os.path.join(td, 'signed.bin')
            sigp = os.path.join(td, 'sig.bin')
            pubb = os.path.join(td, 'pub.der')
            open(sp, 'wb').write(s['signed_data'])
            if not s['pubkey']:
                print('   sem chave publica')
                ok = False
                continue
            open(sigp, 'wb').write(s['sigs'][0][1])
            open(pubb, 'wb').write(s['pubkey'])
            r = subprocess.run(['openssl', 'dgst', '-sha256', '-verify', pubb, '-keyform', 'DER',
                                '-signature', sigp, sp], capture_output=True, text=True)
            print('   openssl:', r.stdout.strip() or r.stderr.strip())
            if 'Verified OK' not in r.stdout:
                ok = False
    print('RESULTADO:', 'OK' if ok else 'FALHOU')
    return 0 if ok else 1


def strip_comment(b: bytes) -> bytes:
    return b


# --------------------------------------------------------------------- sign
def _lp_pack(b: bytes) -> bytes:
    return struct.pack('<I', len(b)) + b


def build_entries_bytes(entries):
    """Escreve as entradas do ZIP. Retorna (bytes, central_records)."""
    buf = bytearray()
    central = []
    for e in entries:
        name = e['name'].encode('utf-8')
        flags = 0x800 if any(c > 127 for c in name) else 0
        crc = zlib.crc32(e['data']) & 0xFFFFFFFF
        if e['method'] == 8:
            co = zlib.compressobj(9, zlib.DEFLATED, -15)
            comp = co.compress(e['data']) + co.flush()
        else:
            comp = e['data']
        off = len(buf)
        base = off + 30 + len(name)
        extra = b''
        if e['method'] == 0:
            pad = (-base) % 4
            if pad and pad < 4:
                pad += 4
            if pad:
                extra = struct.pack('<HH', 0xD935, pad - 4) + b'\x00' * (pad - 4)
        buf += struct.pack('<IHHHHHIIIHH', 0x04034B50, 20, flags, e['method'], e['time'],
                           e['date'], crc, len(comp), len(e['data']), len(name), len(extra))
        buf += name + extra + comp
        central.append(dict(name=name, flags=flags, method=e['method'], time=e['time'],
                            date=e['date'], crc=crc, csize=len(comp), usize=len(e['data']),
                            off=off))
    return bytes(buf), central


def build_central(cd_start, central) -> bytes:
    out = bytearray()
    for c in central:
        out += struct.pack('<IHHHHHHIIIHHHHHII', 0x02014B50, 788, 20, c['flags'], c['method'],
                           c['time'], c['date'], c['crc'], c['csize'], c['usize'],
                           len(c['name']), 0, 0, 0, 0, 0, c['off'])
        out += c['name']
    return bytes(out)


def build_eocd(count, cd_size, cd_off) -> bytes:
    return struct.pack('<IHHHHIIH', 0x06054B50, 0, 0, count, count, cd_size, cd_off, 0)


def build_v2_block(digest, cert_der, pubkey_der, sign_fn) -> bytes:
    # cada registro e um campo length-prefixed; a sequencia e a concatenacao
    # desses registros, e o campo externo e length-prefixed de novo.
    digests_field = _lp_pack(_lp_pack(struct.pack('<I', ALG_RSA_PKCS1_SHA256) + _lp_pack(digest)))
    certs_field = _lp_pack(_lp_pack(cert_der))
    attrs_field = _lp_pack(b'')
    signed_data = digests_field + certs_field + attrs_field
    sig = sign_fn(signed_data)
    sigs_field = _lp_pack(_lp_pack(struct.pack('<I', ALG_RSA_PKCS1_SHA256) + _lp_pack(sig)))
    signer = _lp_pack(signed_data) + sigs_field + _lp_pack(pubkey_der)
    value = _lp_pack(_lp_pack(signer))
    pair = struct.pack('<QI', 4 + len(value), V2_ID) + value
    size = len(pair) + 8 + 16
    return struct.pack('<Q', size) + pair + struct.pack('<Q', size) + MAGIC


def section_digest(sections) -> bytes:
    """Digest v2: chunks de 1 MiB reiniciando em CADA secao (validado contra
    a assinatura do APK original)."""
    per_section = []
    for sec in sections:
        parts = []
        for i in range(0, len(sec), CHUNK):
            part = sec[i: i + CHUNK]
            h = hashlib.sha256()
            h.update(b'\xa5')
            h.update(struct.pack('<I', len(part)))
            h.update(part)
            parts.append(h.digest())
        per_section.append(parts)
    all_digests = [d for parts in per_section for d in parts]
    h = hashlib.sha256()
    h.update(b'\x5a')
    h.update(struct.pack('<I', len(all_digests)))
    for d in all_digests:
        h.update(d)
    return h.digest()


def cmd_sign(apk_in, site_dir, key_pem, cert_pem, apk_out):
    zin = zipfile.ZipFile(apk_in)
    entries = []
    for info in zin.infolist():
        entries.append(dict(name=info.filename, data=zin.read(info.filename),
                            method=info.compress_type,
                            time=int(info.date_time[3]) << 11 | int(info.date_time[4]) << 5 | (int(info.date_time[5]) // 2),
                            date=(int(info.date_time[0]) - 1980) << 9 | int(info.date_time[1]) << 5 | int(info.date_time[2])))

    # remove as web assets antigas e reescreve com o site atual
    entries = [e for e in entries if not e['name'].startswith('assets/public/')]
    web = []
    for root, _dirs, files in os.walk(site_dir):
        for f in sorted(files):
            full = os.path.join(root, f)
            rel = os.path.relpath(full, site_dir).replace(os.sep, '/')
            if rel.endswith('.apk'):
                continue  # nao colocar o proprio apk dentro do apk
            web.append(dict(name='assets/public/' + rel, data=open(full, 'rb').read(),
                            method=8, time=0, date=(2025 - 1980) << 9 | 12 << 5 | 29))
    web.sort(key=lambda e: e['name'])
    # index.html primeiro, como no APK original
    web.sort(key=lambda e: (e['name'] != 'assets/public/index.html', e['name']))
    entries.extend(web)

    cert_der = subprocess.run(['openssl', 'x509', '-in', cert_pem, '-outform', 'DER'],
                              capture_output=True, check=True).stdout
    pubkey_der = subprocess.run(['openssl', 'pkey', '-in', key_pem, '-pubout', '-outform', 'DER'],
                                capture_output=True, check=True).stdout

    entries_bytes, central = build_entries_bytes(entries)
    block_start = len(entries_bytes)
    placeholder = build_v2_block(b'\x00' * 32, cert_der, pubkey_der, lambda _s: b'\x00' * 256)
    cd = build_central(block_start, central)
    eocd = build_eocd(len(central), len(cd), block_start + len(placeholder))

    # secao 3 do digest: EOCD com o offset do CD trocado pelo offset do bloco
    digest = section_digest([entries_bytes, cd, build_eocd(len(central), len(cd), block_start)])

    def sign_fn(data):
        p = subprocess.run(['openssl', 'dgst', '-sha256', '-sign', key_pem],
                           input=data, capture_output=True, check=True)
        return p.stdout

    block = build_v2_block(digest, cert_der, pubkey_der, sign_fn)
    if len(block) != len(placeholder):
        raise ValueError(f'tamanho do bloco mudou: {len(placeholder)} -> {len(block)}')

    signed = entries_bytes + block + cd + eocd
    open(apk_out, 'wb').write(signed)
    print(f'entries: {len(central)}  block: {block_start}..{block_start + len(block)}  '
          f'tamanho final: {len(signed)}')
    return 0


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == 'verify':
        sys.exit(cmd_verify(sys.argv[2]))
    if len(sys.argv) >= 0 and sys.argv[1:2] == ['sign']:
        if len(sys.argv) != 7:
            print('uso: apk-v2.py sign <in.apk> <site/> <key.pem> <cert.pem> <out.apk>')
            sys.exit(2)
        sys.exit(cmd_sign(*sys.argv[2:7]))
    print(__doc__)
    sys.exit(2)
