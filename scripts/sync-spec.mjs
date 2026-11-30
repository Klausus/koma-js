// Copia los datos normativos de la especificación (submódulo vendor/koma) a src/data/.
// Así el paquete publicado los lleva dentro, y la versión de la especificación queda fijada
// por el commit del submódulo. src/data/ no se versiona.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const SPEC = new URL('../vendor/koma/', import.meta.url);
const OUT = new URL('../src/data/', import.meta.url);
if (!existsSync(new URL('spec/data/', SPEC))) {
  console.error('Falta el submódulo vendor/koma. Ejecuta: git submodule update --init');
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
for (const f of ['lang-aliases-0.1.json', 'lang-fallback-0.1.json', 'vocabulary-0.1.json']) copyFileSync(new URL(`spec/data/${f}`, SPEC), new URL(f, OUT));
const commit = execFileSync('git', ['-C', new URL('.', SPEC).pathname, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(new URL('spec-version.json', OUT), JSON.stringify({ spec: '0.1', commit }, null, 2) + '\n');
