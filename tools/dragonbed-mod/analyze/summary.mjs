// 起爆の集計（events.jsonl と記録の phase の流れ）。使い方: node summary.mjs <ラベル>=<フォルダ> ...
import fs from 'node:fs';
import path from 'node:path';
import { readRec, stats, PHASE } from './lib.mjs';

const out = {};
for (const arg of process.argv.slice(2)) {
  const [label, dir] = arg.split('=');
  const ev = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.gz')).sort();
  // 試行ごとの phase の流れ（連続した phase の区間）
  const trials = [];
  for (const f of files) {
    const recs = readRec(path.join(dir, f)).filter(r => r.k === 't');
    const segs = [];
    for (const r of recs) {
      const ph = r.d.phase;
      const last = segs[segs.length - 1];
      if (last && last.ph === ph) last.end = r.tick; else segs.push({ ph, start: r.tick, end: r.tick });
    }
    trials.push({ f, segs, t0: recs[0]?.tick, t1: recs[recs.length - 1]?.tick, hp: recs.map(r => r.d.hp) });
  }
  const fired = ev.filter(e => e.ev === 'bed_fired').map(e => e.d);
  const ends = ev.filter(e => e.ev === 'burst_end').map(e => e.d);
  const trialEnds = ev.filter(e => e.ev === 'trial_end').map(e => e.d);
  const rows = fired.map(r => {
    const head = (r.dragonHits || []).find(h => h.part === 'head' || h.n === 'head');
    return r;
  });
  const hitsHead = fired.map(r => {
    const s = JSON.stringify(r.dragonHits || []);
    return /head/.test(s);
  });
  // 座った区間（phase 5-7 の連続）ごとの撃った数と持続
  const sitWin = [];
  for (const t of trials) {
    let cur = null;
    for (const s of t.segs) {
      const sit = s.ph >= 5 && s.ph <= 7;
      if (sit) { if (!cur) cur = { f: t.f, start: s.start, end: s.end }; else cur.end = s.end; }
      else if (cur) { cur.next = s.ph; sitWin.push(cur); cur = null; }
    }
    if (cur) sitWin.push(cur);
  }
  for (const w of sitWin) w.shots = fired.filter(r => r.tick >= w.start && r.tick <= w.end + 1);
  const landWin = [];
  for (const t of trials) for (const s of t.segs) if (s.ph === 3) landWin.push({ f: t.f, start: s.start, end: s.end, shots: fired.filter(r => r.tick >= s.start && r.tick <= s.end + 1) });
  const byPhase = {};
  for (const r of fired) (byPhase[r.phase] ||= []).push(r);
  const sum = {
    shots: fired.length,
    trials: trialEnds.length,
    endReasons: ends.reduce((m, e) => (m[e.reason] = (m[e.reason] || 0) + 1, m), {}),
    firedPerBurst: stats(ends.map(e => e.fired)),
    byPhase: Object.fromEntries(Object.entries(byPhase).map(([p, a]) => [PHASE[p] + `(${p})`, a.length])),
    headDist: stats(fired.map(r => r.headDist)),
    eyeToCentre: stats(fired.map(r => r.eyeToCentre)),
    headHitRate: hitsHead.filter(Boolean).length / (fired.length || 1),
    expectedHead: stats(fired.map(r => r.expected?.head)),
    dragonDamage: stats(fired.map(r => r.dragonDamage)),
    selfExpectedRaw: stats(fired.map(r => r.expected?.self)),
    playerDamage: stats(fired.map(r => r.playerDamage)),
    playerWouldDie: fired.filter(r => r.playerDamage >= (r.playerHpBefore ?? 20)).length,
    placeFailed: ev.filter(e => e.ev === 'bed_place_failed').length,
    phaseAfter: fired.reduce((m, r) => { const k = PHASE[r.phase] + '->' + PHASE[r.phaseAfter]; m[k] = (m[k] || 0) + 1; return m; }, {}),
    explodeMs: stats(fired.map(r => r.explodeNs / 1e6)),
    standMoves: stats(ends.map(e => e.standMoves)),
    dragonDmgPerBurst: stats(ends.map(e => (e.results || []).filter(r => r.dragonDamage != null).reduce((s, r) => s + r.dragonDamage, 0))),
    sitWindows: sitWin.length,
    sitWindowTicks: stats(sitWin.map(w => w.end - w.start + 1)),
    sitWindowShots: stats(sitWin.map(w => w.shots.length)),
    sitWindowShotsHist: sitWin.reduce((m, w) => (m[w.shots.length] = (m[w.shots.length] || 0) + 1, m), {}),
    sitWindowDmgWhenShot: stats(sitWin.filter(w => w.shots.length).map(w => w.shots.reduce((s, r) => s + r.dragonDamage, 0))),
    sitWindowEndedBy: sitWin.reduce((m, w) => (m[PHASE[w.next] ?? 'end'] = (m[PHASE[w.next] ?? 'end'] || 0) + 1, m), {}),
    landWindows: landWin.length,
    landWindowTicks: stats(landWin.map(w => w.end - w.start + 1)),
    landWindowShots: stats(landWin.map(w => w.shots.length)),
    firstShotAfterSitStart: stats(sitWin.filter(w => w.shots.length).map(w => w.shots[0].tick - w.start)),
    shotGapTicks: stats(sitWin.flatMap(w => w.shots.slice(1).map((r, i) => r.tick - w.shots[i].tick))),
  };
  out[label] = sum;
  out[label + '_rows'] = fired.map(r => ({ tick: r.tick, ph: r.phase, hd: r.headDist, hbd: r.headBoxDist ?? null, eh: r.expected?.head, dd: r.dragonDamage, pd: r.playerDamage, dead: r.playerDead, after: r.phaseAfter }));
}
console.log(JSON.stringify(out, null, 1));
