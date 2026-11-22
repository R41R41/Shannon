/**
 * Talking over her reply through the mod: the same behaviour as in a Discord call. A voice over her reply makes what is sent down the link
 * quieter (the fan-out player scales the audio it sends), the transcript of the words goes to the head, and only the head's decision to
 * answer stops her (the link is told to flush what the client has buffered). A short "wait" is not thrown away, the talk key makes her quieter
 * from the first moment (and still does not stop her by itself), and a head that cannot be reached leaves her loud again.
 * The head and the speech-to-text are fakes; the link to the mod is a real TCP connection.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { sleep, waitFor } from '../helpers/dcVoiceFakes.js';
import { finished, makeModFixture, respond, say, stayQuiet, type ModFixture, type ModFixtureOptions } from '../helpers/modVoiceFixture.js';
import { rmsOf, voicePcm, type ModLinkSim } from '../helpers/modVoiceLinkSim.js';

const RAI = '11111111-1111-4111-8111-111111111111';
const YUMMY = '22222222-2222-4222-8222-222222222222';

const fixtures: ModFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });

/** She answers 'こんにちは' with one long loud sentence (5 s of audio), and the texts the people over her say are these. */
async function replyUnderWay(extra: Partial<ModFixtureOptions> = {}): Promise<{ t: ModFixture; sim: ModLinkSim }> {
  const t = await makeModFixture({
    speech: { ms: () => 5_000, value: () => 12_000 },
    texts: { 1: 'こんにちは', 4: 'さっきの話だけど', 6: '待って', 7: 'そっちの鉄は足りてる？', 8: 'もしもし' },
    scenarios: {
      こんにちは: respond([say(0, 'ながい文。'), finished('ながい文。')]),
      さっきの話だけど: respond([say(0, 'うん、聞くよ。'), finished('うん、聞くよ。')]),
      待って: respond([say(0, 'うん？'), finished('うん？')]),
      'そっちの鉄は足りてる？': stayQuiet(),
    },
    ...extra,
  });
  fixtures.push(t);
  const sim = await t.connect();
  for (const [uuid, name] of [[RAI, 'Rai1241'], [YUMMY, 'yummy34']] as const) {
    sim.hello(uuid, name, 1, true);
    await waitFor(() => t.room.owns(uuid), 1_000, `${name} to be admitted`);
  }
  await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
  await waitFor(() => (sim.playbacks()[0]?.audio.length ?? 0) > 2, 4_000, 'her voice to be on its way');
  await sleep(700); // past the first half second of her speech, which does not count
  return { t, sim };
}

/** How loud (rms) each audio chunk of the playback was, in the order sent. */
const levels = (sim: ModLinkSim, at = 0): number[] => (sim.playbacks()[at]?.audio ?? []).map(chunk => rmsOf(chunk));

describe('mod voice: talking over her reply', () => {
  it('a voice over her reply makes what is sent quieter; the words go to the head and the head\'s answer stops her (the link is told to flush); the new reply plays', async () => {
    const { t, sim } = await replyUnderWay();
    const loud = levels(sim)[0]!;
    expect(loud).toBeGreaterThan(5_000);
    const speaking = sim.speak(YUMMY, voicePcm(1_400, 4), { speed: 1 });
    await waitFor(() => levels(sim).some(level => level < loud * 0.5), 3_000, 'her voice to get quieter');
    await speaking;
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked about the words');
    expect(t.requests[1]).toMatchObject({ sourceUserId: `mc:${YUMMY}`, userMessage: 'さっきの話だけど', speakingNow: true });
    await waitFor(() => sim.playbacks()[0]!.flushedAt !== null, 3_000, 'her reply to be cut');
    expect(sim.playbacks()[0]!.endedAt === null || sim.playbacks()[0]!.flushedAt !== null).toBe(true);
    await waitFor(() => sim.playbacks().length === 2, 4_000, 'the new reply');
    expect(sim.playbacks()[1]!.listeners.sort()).toEqual([RAI, YUMMY].sort());
    const fresh = levels(sim, 1)[0] ?? 0;
    await waitFor(() => levels(sim, 1).length > 0, 2_000, 'the new reply\'s first audio');
    expect(levels(sim, 1)[0]!).toBeGreaterThan(5_000); // a new reply starts at normal loudness
    expect(fresh).toBeGreaterThanOrEqual(0);
    expect(t.logs.some(line => line.includes('barge-in stop user=mc:'))).toBe(true);
  }, 20_000);

  it('a short "wait" of 0.4 s over her reply is not thrown away on the mod side: it is heard, the head is asked, and she stops', async () => {
    const { t, sim } = await replyUnderWay();
    await sim.speak(YUMMY, voicePcm(400, 6), { speed: 1 }); // real time: the overlap is measured by when its audio arrived
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked about the short words');
    expect(t.requests[1]).toMatchObject({ sourceUserId: `mc:${YUMMY}`, userMessage: '待って', speakingNow: true });
    await waitFor(() => sim.playbacks()[0]!.flushedAt !== null, 3_000, 'her reply to be cut');
    expect(t.logs.some(line => line.includes('discard') && line.includes('reason=short'))).toBe(false);
  }, 20_000);

  it('words that are not for her (the head stays quiet) leave her reply alone: loud again, to its end, nothing flushed', async () => {
    const { t, sim } = await replyUnderWay();
    const loud = levels(sim)[0]!;
    await sim.speak(YUMMY, voicePcm(1_400, 7), { speed: 1 });
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked');
    await waitFor(() => t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=not_to_her')), 3_000, 'her loudness to come back');
    const quietest = Math.min(...levels(sim));
    expect(quietest).toBeLessThan(loud * 0.5);
    await waitFor(() => {
      const all = levels(sim);
      return all.length > 5 && all.at(-1)! > loud * 0.95;
    }, 4_000, 'loud audio after the quiet');
    expect(sim.playbacks()[0]!.flushedAt).toBeNull();
    expect(t.sessions).toHaveLength(1);
  }, 20_000);

  it('a head that cannot be reached for the words does not leave her quiet: she is loud again and goes on', async () => {
    const { t, sim } = await replyUnderWay();
    const loud = levels(sim)[0]!;
    await sim.speak(YUMMY, voicePcm(1_400, 8), { speed: 1 }); // no scenario for 'もしもし': the fake head answers 503
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked');
    await waitFor(() => t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=not_to_her')), 3_000, 'her loudness to come back');
    await waitFor(() => {
      const all = levels(sim);
      return all.length > 5 && all.at(-1)! > loud * 0.95;
    }, 4_000, 'loud audio after the quiet');
    expect(sim.playbacks()[0]!.flushedAt).toBeNull();
  }, 20_000);

  it('a person holding the talk key makes her quieter at once (0.6 s of voice, not 0.8 s), and the head\'s decision still decides whether she stops', async () => {
    const { t, sim } = await replyUnderWay();
    const loud = levels(sim)[0]!;
    await sim.speak(YUMMY, voicePcm(600, 7), { speed: 1, directed: true });
    await waitFor(() => levels(sim).some(level => level < loud * 0.7), 2_000, 'her voice to get quieter');
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked');
    expect(t.requests[1]).toMatchObject({ userMessage: 'そっちの鉄は足りてる？', directed: true });
    await waitFor(() => t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=not_to_her')), 3_000, 'her loudness to come back');
    expect(sim.playbacks()[0]!.flushedAt).toBeNull(); // the key alone did not stop her: the head decided not to answer
  }, 20_000);

  it('the same 0.6 s of voice without the key does not make her quieter', async () => {
    const { t, sim } = await replyUnderWay();
    const loud = levels(sim)[0]!;
    await sim.speak(YUMMY, voicePcm(600, 7), { speed: 1 });
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked');
    await sleep(300);
    expect(Math.min(...levels(sim))).toBeGreaterThan(loud * 0.95);
  }, 20_000);
});
