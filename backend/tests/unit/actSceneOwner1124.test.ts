import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { Incidents } from '../../src/services/minebot/utils/incidents.js';
import { othersInTabList, type SceneSaver } from '../../src/services/minebot/utils/sceneSave.js';
import type { ActReport } from '../../src/services/minebot/utils/actReport.js';

// 11/24 (trial): 34 act scenes in 35 minutes, each a `save-all flush` that stopped the server for about a second. With the owner on the server an act's failure
// writes its box only; a death and a fall of health still save the scene.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const failed = { ok: false, done: 0, of: 1, lines: [{ i: 1, do: 'place', status: 'stopped', line: '支えになる面が無い' }] } as ActReport;
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
function fixture(players: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'act-scene-')); dirs.push(root);
  const saved: string[] = [];
  const bot = Object.assign(new EventEmitter(), { health: 20, food: 20, username: 'Shannon', players,
    entity: { position: new Vec3(10, 64, 10) }, game: { dimension: 'overworld' } });
  const scene = { async freeze() { return { frozen: true, why: 'frozen' }; }, async unfreeze() { return 'running'; },
    async save(id: string) { saved.push(id); return { ok: true, id, dir: path.join(root, id) }; } } as unknown as SceneSaver;
  const incidents = new Incidents(bot, { holdFile: path.join(root, 'hold.json'), scene });
  return { bot, saved, incidents };
}

describe('an act\'s scene while the owner is on the server', () => {
  it('lists the other names in the tab list, not the body\'s own', () => {
    expect(othersInTabList({ username: 'Shannon', players: { shannon: {}, Rai: {} } })).toEqual(['Rai']);
    expect(othersInTabList({ username: 'Shannon' })).toEqual([]);
  });
  it('saves it when the body is alone (as before)', async () => {
    const f = fixture({ Shannon: {} });
    await f.incidents.beforeAct({ taskId: 't1' });
    const incident = await f.incidents.afterAct({ id: 'a1', context: { taskId: 't1' } }, failed, 100);
    await settle();
    expect(incident?.heavy).toBe(true);
    expect(f.saved).toHaveLength(1);
  });
  it('writes the box but not the scene when the owner is there', async () => {
    const f = fixture({ Shannon: {}, Rai: {} });
    await f.incidents.beforeAct({ taskId: 't1' });
    const incident = await f.incidents.afterAct({ id: 'a1', context: { taskId: 't1' } }, failed, 100);
    await settle();
    expect(incident?.heavy).toBe(true);
    expect(incident?.scenePending).toBeUndefined();
    expect(f.saved).toHaveLength(0);
  });
});
