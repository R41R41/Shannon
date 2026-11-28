// 竜を倒すまでの発数・着地の回数、シャノンが回復なしで何発耐えるか。使い方: node kills.mjs <フォルダ> ...
import fs from 'node:fs';
import path from 'node:path';
import { readRec } from './lib.mjs';

const rows = [];
for (const dir of process.argv.slice(2)) {
  const ev = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.gz')).sort();
  const begins = ev.filter(e => e.ev === 'trial_begin');
  const ends = ev.filter(e => e.ev === 'trial_end');
  begins.forEach((b, i) => {
    const t0 = b.tick, t1 = ends[i]?.tick ?? Infinity;
    const shots = ev.filter(e => e.ev === 'bed_fired' && e.tick >= t0 && e.tick <= t1).map(e => e.d);
    const death = ev.find(e => e.ev === 'dragon_death' && e.tick >= t0 && e.tick <= t1);
    const recs = files[i] ? readRec(path.join(dir, files[i])).filter(r => r.k === 't') : [];
    // 着地（phase 3）の区間の始まり
    const lands = []; let prev = -1;
    for (const r of recs) { if (r.d.phase === 3 && prev !== 3) lands.push(r.tick); prev = r.d.phase; }
    const shotsToDeath = death ? shots.filter(s => s.tick <= death.tick).length : null;
    const landsToDeath = death ? lands.filter(t => t <= death.tick).length : lands.length;
    // 回復なしで何発耐えるか（体力 20、自然回復は無視）
    let acc = 0, survive = 0;
    for (const s of shots) { acc += s.playerDamage; if (acc >= 20) break; survive++; }
    rows.push({ dir: path.basename(dir), trial: b.d.trial, shots: shots.length, killed: !!death, shotsToDeath, landsToDeath,
      deathTickAfterStart: death ? death.tick - t0 : null, survivableShotsNoHeal: survive, firstDeadShot: acc >= 20 ? survive + 1 : null,
      dmg: shots.map(s => +s.dragonDamage.toFixed(1)), ph: shots.map(s => s.phase) });
  });
}
console.log(JSON.stringify(rows));
