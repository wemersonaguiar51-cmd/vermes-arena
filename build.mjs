#!/usr/bin/env node
/**
 * Build estatico do Vermes Arena.
 *
 * Copia os assets web embutidos no APK (pasta `site/`) para `dist/`, que e a
 * pasta publicada pelo hosting da Cloud. Nao ha bundler: o conteudo de `site/`
 * ja e o bundle de producao original (Vite, minificado), preservado byte a byte.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const SRC = path.join(ROOT, 'site');
const OUT = path.join(ROOT, 'dist');

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

async function main() {
  const srcStat = await stat(SRC).catch(() => null);
  if (!srcStat?.isDirectory()) {
    throw new Error('Pasta "site/" nao encontrada. Nada para publicar.');
  }

  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await cp(SRC, OUT, { recursive: true });

  const files = (await listFiles(OUT)).sort();
  let total = 0;
  for (const rel of files) {
    const buf = await readFile(path.join(OUT, rel));
    total += buf.length;
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12);
    console.log(`${String(buf.length).padStart(8)}  ${hash}  ${rel}`);
  }
  console.log(`\nBuild OK: ${files.length} arquivos, ${(total / 1024).toFixed(1)} KiB em dist/`);
}

main().catch((err) => {
  console.error(`Build falhou: ${err.message}`);
  process.exit(1);
});
