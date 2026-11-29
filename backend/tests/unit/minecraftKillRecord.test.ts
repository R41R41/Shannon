import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { KillRecord, OWN_KILL_KEEP_MS, OWN_KILL_WINDOW_MS } from '../../src/services/minebot/utils/killRecord.js';

const ME = 7;
function world() {
  let clock = 1_000_000;
  const client = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), { entity: { id: ME }, _client: client });
  const record = new KillRecord(bot as never, () => clock);
  return {
    record, bot,
    advance(ms: number) { clock += ms; },
    /** The server's damage_event: `by` is an entity id (sourceCauseId is the id plus one), null for no causer. */
    hurt(victim: number, by: number | null) { client.emit('damage_event', { entityId: victim, sourceCauseId: by === null ? 0 : by + 1, sourceDirectId: by === null ? 0 : by + 1 }); },
    die(id: number, name = 'zombie') { bot.emit('entityDead', { id, name }); },
    now: () => clock,
  };
}

describe('KillRecord: only a death the body caused and the server showed', () => {
  it('lists a creature the body struck that then died, with its name and the time', () => {
    const w = world();
    w.hurt(11, ME); w.advance(400); w.hurt(11, ME); w.advance(300); w.die(11, 'piglin');
    expect(w.record.recent()).toEqual([{ id: 11, name: 'piglin', at: w.now() }]);
  });

  it('lists nothing for a creature that left without dying (an enderman that teleported, a blaze out of sight)', () => {
    const w = world();
    w.hurt(21, ME); w.advance(1000);
    // no entityDead: the entity just goes from the list
    expect(w.record.recent()).toEqual([]);
  });

  it('lists nothing for a creeper that blew up after a blow (it is removed, no death animation)', () => {
    const w = world();
    w.hurt(31, ME); w.advance(1500);
    expect(w.record.recent()).toEqual([]);
  });

  it('lists nothing for a creature somebody else finished (a player, a mob), even after the body hit it', () => {
    const w = world();
    w.hurt(41, ME); w.advance(500); w.hurt(41, 99); w.advance(100); w.die(41, 'piglin');
    expect(w.record.recent()).toEqual([]);
  });

  it('lists nothing for a creature the body never struck, and none for the body\'s own death or hurt', () => {
    const w = world();
    w.hurt(51, 99); w.die(51);
    w.die(52);
    w.hurt(ME, 99); w.die(ME, 'player');
    expect(w.record.recent()).toEqual([]);
  });

  it('counts a death by fire or a fall (no causer) when the body\'s last blow was within the window, not after it', () => {
    const w = world();
    w.hurt(61, ME); w.advance(1000); w.hurt(61, null); w.advance(1500); w.die(61, 'blaze');
    expect(w.record.recent().map(kill => kill.id)).toEqual([61]);
    w.hurt(62, ME); w.advance(200); w.hurt(62, null); w.advance(OWN_KILL_WINDOW_MS + 500); w.hurt(62, null); w.die(62, 'zombie');
    expect(w.record.recent().map(kill => kill.id)).toEqual([61]);
  });

  it('counts a death by the body\'s arrow (the causer is the shooter, the direct source the arrow)', () => {
    const w = world();
    (w.bot._client as EventEmitter).emit('damage_event', { entityId: 71, sourceCauseId: ME + 1, sourceDirectId: 500 });
    w.advance(200); w.die(71, 'skeleton');
    expect(w.record.recent().map(kill => kill.name)).toEqual(['skeleton']);
  });

  it('keeps a kill for 30 seconds and then lets it go', () => {
    const w = world();
    w.hurt(81, ME); w.die(81);
    w.advance(OWN_KILL_KEEP_MS - 1);
    expect(w.record.recent()).toHaveLength(1);
    w.advance(2);
    expect(w.record.recent()).toEqual([]);
  });

  it('forgets the blows at a new dimension (ids are given again there) and so lists no kill for a reused id', () => {
    const w = world();
    w.hurt(91, ME);
    w.bot.emit('respawn');
    w.die(91, 'enderman');
    expect(w.record.recent()).toEqual([]);
  });

  it('counts a kill once: the same death twice is not two kills', () => {
    const w = world();
    w.hurt(101, ME); w.die(101); w.die(101);
    expect(w.record.recent()).toHaveLength(1);
  });
});
