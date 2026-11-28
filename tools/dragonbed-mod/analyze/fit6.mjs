import fs from 'node:fs'; import path from 'node:path';
import { readRec, stats, wrapDeg } from './lib.mjs';
const dir = process.argv[2];
const res = { A: [], B: [], C: [] }; let n = 0;
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.gz'))) {
  const r = readRec(path.join(dir, f)).filter(x => x.k === 't');
  for (let i = 0; i + 1 < r.length; i++) {
    const a = r[i], b = r[i + 1];
    if (a.d.phase !== 6 || b.d.phase !== 6 || b.tick !== a.tick + 1 || !a.pl) continue;
    const head = a.parts[0].p, pl = a.pl.pos;
    const dx = pl[0] - head[0], dz = pl[2] - head[2];
    const yaw = a.d.yaw, ya = a.d.yRotA;
    const h = Math.max(-100, Math.min(100, wrapDeg(180 - Math.atan2(dx, dz) * 180 / Math.PI - yaw)));
    const iDist = Math.sqrt(dx * dx + dz * dz) + 1;
    const obsAcc = b.d.yRotA, obsDyaw = wrapDeg(b.d.yaw - a.d.yaw);
    // vec 判定
    const v1 = [pl[0] - a.d.pos[0], pl[2] - a.d.pos[2]]; const l1 = Math.hypot(...v1); v1[0] /= l1; v1[1] /= l1;
    const v2 = [Math.sin(yaw * Math.PI / 180), -Math.cos(yaw * Math.PI / 180)];
    const g = Math.acos(Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1]))) * 180 / Math.PI + 0.5;
    n++;
    const predA = ya * 0.8 + h * (0.7 / iDist / Math.min(iDist, 40));
    const predB = ya * 0.8 + h * (0.7 / iDist / iDist);
    res.A.push(Math.abs(predA - obsAcc)); res.B.push(Math.abs(predB - obsAcc)); res.C.push(Math.abs(obsDyaw - obsAcc));
    if (n < 6) console.log({ g: +g.toFixed(1), yaw: +yaw.toFixed(2), ya: +ya.toFixed(3), obsAcc: +obsAcc.toFixed(3), predA: +predA.toFixed(3), obsDyaw: +obsDyaw.toFixed(3), h: +h.toFixed(1), iDist: +iDist.toFixed(1) });
  }
}
console.log(n, 'A', stats(res.A), 'B', stats(res.B), 'dyaw-vs-acc', stats(res.C));
