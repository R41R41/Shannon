// 照合の台本。LLM は使わない。
//  (i)  体（d9e5cab1）の頭の計算 と 本物（MOD の部品の箱）のずれ（phase ごと：平均・中央・95%・最大、x/y/z・水平・向き）
//  (ii) MOD の予測（k tick 先）・体の予測（predictLandingPath）と 本物のずれ（何 tick 先で何 m）
//  (iii) 起爆の各回：爆発位置から本物の頭の箱までの距離・見込みと実際のダメージ・竜の体力の減り・シャノンの減り
// 使い方: node compare.mjs <rec.jsonl.gz|ディレクトリ> ... [--json out.json]
// 事前に: node prepare-body.mjs（体のコードを _body/ に取り出す。Node 22.18 以上で .ts をそのまま読む）
import fs from 'node:fs';
import path from 'node:path';
import { readRec, stats, centre, dist3, distH, wrapDeg, PHASE } from './lib.mjs';

const args = process.argv.slice(2);
let jsonOut = null;
const inputs = [];
for (let i = 0; i < args.length; i++) { if (args[i] === '--json') jsonOut = args[++i]; else inputs.push(args[i]); }
const files = [];
for (const p of inputs) {
  if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p).sort()) { if (f.endsWith('.jsonl.gz')) files.push(path.join(p, f)); }
  else files.push(p);
}
if (!files.length) { console.error('使い方: node compare.mjs <rec.jsonl.gz|dir> [--json out.json]'); process.exit(1); }

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const parts = await import(new URL('./_body/dragonParts.ts', import.meta.url));
const vanilla = await import(new URL('./_body/dragonHeadVanilla.ts', import.meta.url));
const seated = await import(new URL('./_body/dragonHeadModel.ts', import.meta.url));
const lp = await import(new URL('./_body/dragonLandingPath.ts', import.meta.url));

const mfYaw = deg => Math.PI - deg * Math.PI / 180;           // mineflayer の yaw（ラジアン）
const headDirDeg = (body, head) => Math.atan2(head[0] - body[0], -(head[2] - body[2])) * 180 / Math.PI; // 頭が伸びる向き（MC の yaw 度）

const R = { files: files.length, bodyView: {}, bodyHead: {}, modPred: {}, bodyForecast: {}, beds: {}, trials: [] };
const bucket = (obj, key) => (obj[key] ??= {});
const push = (obj, key, v) => { (obj[key] ??= []).push(v); };

const HZ = [1, 2, 3, 5, 10, 20];
const E = { view: {}, headA: {}, headB: {}, headC: {}, headD: {}, mod: {}, bodyF: {}, modApprox: {} };

for (const file of files) {
  const recs = readRec(file);
  const real = new Map();                // tick -> t 記録
  for (const r of recs) if (r.k === 't') real.set(r.tick, r);
  // 体の目：packet から mineflayer が持つ状態を作る
  let view = null, seeded = false, hist = [], perch = null, ideal = null, idealHist = [], idealObs = -1;
  const hasPkt = recs.some(r => r.k === 'pkt');
  const applyPkt = (r, t0) => {
    if (!view) { if (!t0) return; view = { pos: [...t0.d.pos], yaw: t0.d.yaw, phase: t0.d.phase }; seeded = true; }
    switch (r.t) {
      case 'teleport': case 'sync': view.pos = [...r.pos]; view.yaw = r.yaw; return 'pos';
      case 'rel': if (r.posChanged) { view.pos = [view.pos[0] + r.dx / 4096, view.pos[1] + r.dy / 4096, view.pos[2] + r.dz / 4096]; } if (r.hasRot) view.yaw = r.yaw; return r.posChanged || r.hasRot ? 'pos' : null;
      case 'meta': for (const v of r.vals) if (v.i === 16) view.phase = parseInt(v.v, 10); return null;
      default: return null;
    }
  };
  let firstT = recs.find(r => r.k === 't');
  let lastObsTick = -1;
  for (const r of recs) {
    if (r.k === 'pkt') {
      const kind = applyPkt(r, firstT);
      if (kind === 'pos' && view) {
        if ([2, 3].includes(view.phase)) {
          const next = lp.appendLandingObservation(hist, { tick: r.tick, position: { x: view.pos[0], y: view.pos[1], z: view.pos[2] }, yaw: mfYaw(view.yaw), phase: view.phase });
          hist = next; lastObsTick = r.tick;
        } else hist = [];
      }
      continue;
    }
    if (r.k !== 't') continue;
    if (r.d.phase === 3 && r.d.tgt) perch = { x: r.d.tgt[0], y: r.d.tgt[1], z: r.d.tgt[2] };
    const rc = centre(r.parts[0].b);                    // 本物の頭の箱の中心
    const rbody = r.d.pos;
    // 「理想の目」：本物の胴の位置・向き・phase を 3 tick ごとに受け取る体（packet の量子化・遅れなし。式だけのずれを測る）
    if (r.tick % 3 === 0) {
      ideal = { pos: [...r.d.pos], yaw: r.d.yaw, phase: r.d.phase };
      if ([2, 3].includes(ideal.phase)) { idealHist = lp.appendLandingObservation(idealHist, { tick: r.tick, position: { x: ideal.pos[0], y: ideal.pos[1], z: ideal.pos[2] }, yaw: mfYaw(ideal.yaw), phase: ideal.phase }); idealObs = r.tick; }
      else idealHist = [];
    }
    if (ideal) evalView('ideal', ideal, idealHist, idealObs);
    if (view && hasPkt) evalView('pkt', view, hist, lastObsTick);
    // MOD の予測
    for (const k of HZ) {
      const pk = r.pred?.[String(k)]; const rr = real.get(r.tick + k);
      if (!pk || !rr) continue;
      const ph0 = PHASE[r.d.phase] ?? String(r.d.phase);
      const e = dist3(centre(pk.h), centre(rr.parts[0].b));
      push(E.mod, `${ph0}:k${k}`, e);
      push(E.modApprox, `${ph0}:k${k}:approx=${pk.ap}`, e);
      push(E.mod, `${ph0}:k${k}:H`, distH(centre(pk.h), centre(rr.parts[0].b)));
      push(E.mod, `${ph0}:k${k}:phaseChanged`, pk.ph === rr.d.phase ? 0 : 1);
    }
    function evalView(label, v, h, obsTick) {
      const ph = (PHASE[r.d.phase] ?? String(r.d.phase)) + '[' + label + ']';
      push(E.view, ph + ':pos3', dist3(v.pos, rbody));
      push(E.view, ph + ':posH', distH(v.pos, rbody));
      push(E.view, ph + ':posY', Math.abs(v.pos[1] - rbody[1]));
      push(E.view, ph + ':yawDeg', Math.abs(wrapDeg(v.yaw - r.d.yaw)));
      push(E.view, ph + ':phaseWrong', v.phase === r.d.phase ? 0 : 1);
      const vp = { x: v.pos[0], y: v.pos[1], z: v.pos[2] };
      const y = mfYaw(v.yaw);
      const rec = (store, box) => {
        if (!box) return;
        const c = [(box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2];
        push(store, ph + ':3d', dist3(c, rc)); push(store, ph + ':H', distH(c, rc));
        push(store, ph + ':dx', c[0] - rc[0]); push(store, ph + ':dy', c[1] - rc[1]); push(store, ph + ':dz', c[2] - rc[2]);
        push(store, ph + ':dirDeg', Math.abs(wrapDeg(headDirDeg(v.pos, c) - headDirDeg(rbody, rc))));
      };
      rec(E.headA, parts.partBox({ position: vp, yaw: y }, 'head'));
      const sb = seated.seatedDragonHead({ position: vp, yaw: y, phase: v.phase }); if (sb) rec(E.headB, sb.box);
      const vb = vanilla.dragonHeadVanilla({ position: vp, yaw: y, p: 0, hy: -1 }); if (vb) rec(E.headC, vb.box);
      if ([2, 3].includes(v.phase) && perch && h.length >= 2 && r.tick - obsTick <= 3) {
        const pr = lp.predictLandingPath(h, perch, r.tick, 0)[0];
        if (pr) rec(E.headD, pr.headBox);
        for (const k of HZ) {
          const fut = lp.predictLandingPath(h, perch, r.tick, k).find(p => p.tick === r.tick + k);
          const rr = real.get(r.tick + k);
          if (fut && rr) {
            const c = [(fut.headBox.minX + fut.headBox.maxX) / 2, (fut.headBox.minY + fut.headBox.maxY) / 2, (fut.headBox.minZ + fut.headBox.maxZ) / 2];
            push(E.bodyF, `${ph}:k${k}`, dist3(c, centre(rr.parts[0].b)));
          }
        }
      }
    }
  }
  // 起爆の各回
  for (const r of recs) {
    if (r.k !== 'ev') continue;
    if (r.ev === 'bed_fired') {
      const b = r.d;
      const boxes = b.partBoxes;
      const c = b.centre;
      const headBox = boxes[0];
      const nearest = (box) => Math.hypot(Math.max(box[0] - c[0], 0, c[0] - box[3]), Math.max(box[1] - c[1], 0, c[1] - box[4]), Math.max(box[2] - c[2], 0, c[2] - box[5]));
      const headFeet = [(headBox[0] + headBox[3]) / 2, headBox[1], (headBox[2] + headBox[5]) / 2];
      const headHit = (b.dragonHits ?? []).filter(h => h.part === 'head').reduce((s, h) => s + h.amount, 0);
      R.trials.push({ file: path.basename(file), tick: b.tick, phase: b.phase,
        headFeetDist: +dist3(headFeet, c).toFixed(3), headBoxDist: +nearest(headBox).toFixed(3),
        expectedHead: b.expected.head, actualHeadRaw: +headHit.toFixed(3),
        expectedDragon: b.expected.dragon, dragonHpDrop: b.dragonDamage,
        expectedSelf: b.expected.self, playerDamage: b.playerDamage, playerDead: b.playerDead,
        hits: (b.dragonHits ?? []).map(h => `${h.part}:${h.amount}`).join(' '), placed: b.placed, exploded: b.exploded });
    }
    if (r.ev === 'trial_end' || r.ev === 'burst_end') R.beds[r.ev] = (R.beds[r.ev] ?? 0) + 1;
  }
}

const sum = (store) => Object.fromEntries(Object.entries(store).sort().map(([k, v]) => [k, stats(v)]));
R.bodyView = sum(E.view);
R.bodyHead = { A_partBox_minus1: sum(E.headA), B_seatedDragonHead: sum(E.headB), C_vanilla_p0_hy_minus1: sum(E.headC), D_landingPath_now: sum(E.headD) };
R.modPred = sum(E.mod);
R.modPredByApprox = sum(E.modApprox);
R.bodyForecast = sum(E.bodyF);
const tr = R.trials;
R.bedSummary = {
  n: tr.length,
  headFeetDist: stats(tr.map(t => t.headFeetDist)), headBoxDist: stats(tr.map(t => t.headBoxDist)),
  headExpectedMinusActual: stats(tr.map(t => t.expectedHead - t.actualHeadRaw)),
  dragonHpDrop: stats(tr.map(t => t.dragonHpDrop)), playerDamage: stats(tr.map(t => t.playerDamage)),
  playerDeaths: tr.filter(t => t.playerDead).length,
};

const out = JSON.stringify(R, null, 1);
if (jsonOut) fs.writeFileSync(jsonOut, out);

// 読みやすい表
const line = (name, s) => `${name.padEnd(44)} n=${String(s.n ?? 0).padStart(5)} mean=${s.mean ?? '-'} med=${s.median ?? '-'} p95=${s.p95 ?? '-'} max=${s.max ?? '-'}`;
console.log(`# ファイル ${files.length} 本`);
console.log('## (i-a) 体が見ている胴（packet から作った位置・向き）と本物のずれ');
for (const [k, v] of Object.entries(R.bodyView)) if (/pos3|yawDeg|phaseWrong/.test(k)) console.log(line(k, v));
console.log('## (i-b) 体の頭の式と本物の頭の中心のずれ（m）。3d / 水平(H) / 向き(dirDeg)');
for (const [name, store] of Object.entries(R.bodyHead)) for (const [k, v] of Object.entries(store)) if (/:(3d|H|dirDeg|dy)$/.test(k)) console.log(line(name.split('_')[0] + ' ' + k, v));
console.log('## (ii-a) MOD の予測のずれ（k tick 先、m）');
for (const [k, v] of Object.entries(R.modPred)) if (/:k\d+$/.test(k)) console.log(line(k, v));
console.log('## (ii-b) 体の着地予測（predictLandingPath）のずれ（k tick 先、m）');
for (const [k, v] of Object.entries(R.bodyForecast)) console.log(line(k, v));
console.log('## (iii) 起爆');
for (const t of tr) console.log(JSON.stringify(t));
console.log(JSON.stringify(R.bedSummary));
