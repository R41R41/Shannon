/**
 * mod-voice, a room while her body is in the game: the conversation moves to the mod. People at the mod who are also in the Discord call
 * hear her through the mod (not in the call); people who are in the call only still hear her there; the room's own rules are as before while
 * she is out of the game, and a room nobody at the mod holds with the voice on is not touched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from '../helpers/dcVoiceFakes.js';
import { finished, makeModFixture, respond, say, type ModFixture, type ModFixtureOptions } from '../helpers/modVoiceFixture.js';
import { voicePcm, type ModLinkSim } from '../helpers/modVoiceLinkSim.js';

const RAI = '11111111-1111-4111-8111-111111111111';
const YUMMY = '22222222-2222-4222-8222-222222222222';

const fixtures: ModFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });

async function start(options: ModFixtureOptions): Promise<{ t: ModFixture; sim: ModLinkSim }> {
  const t = await makeModFixture(options);
  fixtures.push(t);
  return { t, sim: await t.connect() };
}

async function join(t: ModFixture, sim: ModLinkSim, uuid: string, name: string, mode: 0 | 1 | 2 = 1): Promise<void> {
  sim.hello(uuid, name, mode, true);
  await waitFor(() => t.room.owns(uuid), 1_000, `${name} to be admitted`);
}

const scenarios = { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) };

describe('ModVoiceRoom while her body is in the game', () => {
  it('suppresses the call\'s open microphones only with her in the game and somebody at the mod with the voice on', async () => {
    const { t, sim } = await start({ discord: { humans: ['d-rai'] }, discordIds: { Rai1241: 'd-rai' } });
    expect(t.room.shannonSuppressesOpenMic()).toBe(false);
    t.room.setShannonInGame(true);
    expect(t.room.shannonSuppressesOpenMic()).toBe(false); // nobody at the mod
    await join(t, sim, RAI, 'Rai1241', 0);
    expect(t.room.shannonSuppressesOpenMic()).toBe(false); // there, but the voice is off
    sim.setMode(RAI, 1, true);
    await waitFor(() => t.room.shannonSuppressesOpenMic(), 1_000, 'the mode to take');
    t.room.setShannonInGame(false);
    expect(t.room.shannonSuppressesOpenMic()).toBe(false);
  });

  it('plays to the person who is at the mod through the mod only, even when they are in the call with their ears on', async () => {
    const { t, sim } = await start({ discord: { humans: ['d-rai'] }, discordIds: { Rai1241: 'd-rai' }, scenarios });
    await join(t, sim, RAI, 'Rai1241');
    t.room.setShannonInGame(true);
    expect(t.room.hearingIds()).toEqual(['d-rai']);
    expect(t.room.discordOnlyHumans()).toBe(0);
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice');
    expect(sim.playbacks()[0]!.listeners).toEqual([RAI]);
    expect(t.discordAudio.plays).toBe(0); // nobody is left in the call to hear it there
  });

  it('plays to the call too when somebody there has no mod voice', async () => {
    const { t, sim } = await start({ discord: { humans: ['d-rai', 'd-glico'] }, discordIds: { Rai1241: 'd-rai' }, scenarios });
    await join(t, sim, RAI, 'Rai1241');
    t.room.setShannonInGame(true);
    expect(t.room.discordOnlyHumans()).toBe(1);
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice');
    expect(sim.playbacks()[0]!.listeners).toEqual([RAI]);
    expect(t.discordAudio.plays).toBe(1);
  });

  it('is as before while she is out of the game (a person in the call with their ears on hears it there)', async () => {
    const { t, sim } = await start({ discord: { humans: ['d-rai'] }, discordIds: { Rai1241: 'd-rai' }, scenarios });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    const yummy = `mc:${YUMMY}`;
    expect(t.room.hearingIds()).toEqual([yummy]);
    t.room.setShannonInGame(true);
    expect(t.room.hearingIds().sort()).toEqual(['d-rai', yummy].sort());
    t.room.setShannonInGame(false);
    expect(t.room.hearingIds()).toEqual([yummy]);
  });

  it('counts the call\'s people who are not heard through the mod, and the call\'s people', async () => {
    const { t, sim } = await start({ discord: { humans: ['d-rai', 'd-glico', 'd-x'] }, discordIds: { Rai1241: 'd-rai' } });
    expect(t.room.discordHumanCount()).toBe(3);
    expect(t.room.discordOnlyHumans()).toBe(3);
    await join(t, sim, RAI, 'Rai1241');
    expect(t.room.discordOnlyHumans()).toBe(2);
    sim.setMode(RAI, 0, true);
    await waitFor(() => t.room.discordOnlyHumans() === 3, 1_000, 'the mode to take');
  });
});
