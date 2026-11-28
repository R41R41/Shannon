// 体（d9e5cab1）の頭の計算の本物のコードを、git から取り出して .ts のまま読める形（import の .js → .ts）で _body/ に置く。
// 使い方: node prepare-body.mjs [worktree=C:/Shannon/wt/dragon-probe-1128] [rev=d9e5cab1]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const wt = process.argv[2] ?? 'C:/Shannon/wt/dragon-probe-1128';
const rev = process.argv[3] ?? 'd9e5cab1';
const base = 'backend/src/services/minebot/utils/';
const files = ['dragonParts', 'dragonHeadVanilla', 'dragonHeadModel', 'dragonLandingPath', 'bedBurst'];
const out = path.join(here, '_body');
fs.mkdirSync(out, { recursive: true });
for (const f of files) {
  const src = execFileSync('git', ['-C', wt, 'show', `${rev}:${base}${f}.ts`], { encoding: 'utf8', maxBuffer: 1 << 26 });
  fs.writeFileSync(path.join(out, f + '.ts'), src.replace(/from '(\.\/[A-Za-z0-9_]+)\.js'/g, "from '$1.ts'"));
}
fs.writeFileSync(path.join(out, 'REV'), rev + '\n');
console.log('body files from', rev, '->', out);
