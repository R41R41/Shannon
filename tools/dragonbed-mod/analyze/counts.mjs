// 記録の中の着地・座りの回数と、竜の phase ごとの tick 数。使い方: node counts.mjs <フォルダ>
import fs from 'node:fs'; import path from 'node:path';
import { readRec, PHASE } from './lib.mjs';
const dir = process.argv[2];
let land = 0, sit = 0, files = 0; const ticks = {};
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.gz'))) {
  files++;
  let prev = -1;
  for (const x of readRec(path.join(dir, f)).filter(x => x.k === 't')) {
    const p = x.d.phase; ticks[PHASE[p]] = (ticks[PHASE[p]] || 0) + 1;
    if (p === 3 && prev !== 3) land++;
    if (p >= 5 && p <= 7 && !(prev >= 5 && prev <= 7)) sit++;
    prev = p;
  }
}
console.log(JSON.stringify({ files, landings: land, sittings: sit, ticks }));
