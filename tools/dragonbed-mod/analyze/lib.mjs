// 記録（rec-*.jsonl.gz）の読み込みと統計の小道具。
import fs from 'node:fs';
import zlib from 'node:zlib';

export function readRec(file) {
  let buf = fs.readFileSync(file);
  let text;
  try { text = zlib.gunzipSync(buf).toString('utf8'); }
  catch (e) {
    // flush されていない末尾で切れていても、読めた所までは使う
    text = zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8');
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* 末尾の欠け */ }
  }
  return out;
}

export function stats(a) {
  const v = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!v.length) return { n: 0 };
  const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))];
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  return { n: v.length, mean: +mean.toFixed(4), median: +q(0.5).toFixed(4), p95: +q(0.95).toFixed(4), max: +v[v.length - 1].toFixed(4), min: +v[0].toFixed(4) };
}

export const centre = b => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
export const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const distH = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
export const wrapDeg = d => ((d + 540) % 360) - 180;
export const PHASE = ['holding', 'strafe', 'landing_approach', 'landing', 'takeoff', 'sit_flaming', 'sit_scanning', 'sit_attacking', 'charging', 'dying', 'hover'];
