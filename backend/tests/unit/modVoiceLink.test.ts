/**
 * mod-voice, through the link: the mod server's side (a TCP client that plays recorded-style audio in bundles) talks to the real hub,
 * receiver, fan-out player, room and conversation session. Speech-to-text and the head are fakes (the same kind as the Discord voice tests).
 * What this shows: a person at the mod is heard and answered with no Discord call, her voice and the state and the heard text come back down
 * the link, the push-to-talk mark reaches the head, and Discord and the mod together neither double up nor leave anybody out.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { FromBody } from '../../src/services/discord/voice/modVoiceProtocol.js';
import { sleep, waitFor } from '../helpers/dcVoiceFakes.js';
import { finished, makeModFixture, respond, say, stayQuiet, type ModFixture, type ModFixtureOptions } from '../helpers/modVoiceFixture.js';
import { encodeLat, voicePcm, type ModLinkSim } from '../helpers/modVoiceLinkSim.js';

const RAI = '11111111-1111-4111-8111-111111111111';
const YUMMY = '22222222-2222-4222-8222-222222222222';
const GLICO = '33333333-3333-4333-8333-333333333333';

const fixtures: ModFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });

async function start(options: ModFixtureOptions = {}): Promise<{ t: ModFixture; sim: ModLinkSim }> {
  const t = await makeModFixture(options);
  fixtures.push(t);
  const sim = await t.connect();
  return { t, sim };
}

async function join(t: ModFixture, sim: ModLinkSim, uuid: string, name: string, mode: 0 | 1 | 2 = 1, micOk = true): Promise<void> {
  sim.hello(uuid, name, mode, micOk);
  await waitFor(() => t.room.owns(uuid), 1_000, `${name} to be admitted`);
}

describe('mod voice: a person at the mod, with no Discord call', () => {
  it('is heard, answered with her voice down the link, and what she heard comes back on their screen', async () => {
    const { t, sim } = await start({
      scenarios: { こんにちは: respond([say(0, 'やあ。'), say(1, 'どうしたの？'), finished('やあ。どうしたの？')]) },
      speech: { ms: () => 300 },
      display: { Rai1241: 'ライ' },
    });
    await join(t, sim, RAI, 'Rai1241');
    await sim.speak(RAI, voicePcm(900, 1), { directed: true, speed: 10 });

    await waitFor(() => t.requests.length === 1, 3_000, 'the head to be asked');
    expect(t.requests[0]).toMatchObject({
      conversationId: 'discord:g1:t1',
      voiceChannelId: 'mod:g1',
      sourceUserId: `mc:${RAI}`,
      sourceDisplayName: 'ライ',
      speakerMinecraftName: 'Rai1241',
      userMessage: 'こんにちは',
      participants: [`mc:${RAI}`],
      followsShannonTurn: false,
      directed: true,
      speakingNow: false,
    });
    expect(t.requests[0]!.utteranceMs).toBe(900);

    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice, to its end');
    const playback = sim.playbacks()[0]!;
    expect(playback.listeners).toEqual([RAI]);
    expect(playback.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(600 * 48); // both sentences, 24 kHz mono
    expect(playback.audio.every(chunk => chunk.length <= 2_400)).toBe(true); // 50 ms at most
    expect(playback.seqs).toEqual(playback.seqs.map((_, i) => i));
    expect(t.posts).toEqual(['ライ: こんにちは']);
    // the person's own state: being transcribed, thought over, spoken to, and back to idle
    await waitFor(() => t.sessions.length > 0 && t.sessions[0]!.isOver, 3_000, 'the reply to be over');
    await sleep(30);
    const states = sim.states(RAI);
    expect(states.indexOf(1)).toBeGreaterThanOrEqual(0);
    expect(states.indexOf(2)).toBeGreaterThan(states.indexOf(1));
    expect(states.indexOf(3)).toBeGreaterThan(states.indexOf(2));
    expect(states.at(-1)).toBe(0);
    expect(t.legacy).not.toHaveBeenCalled();
  });

  it('does not send the push-to-talk mark when it was not pressed, and sends the mod person\'s own Minecraft name', async () => {
    const { t, sim } = await start({ scenarios: { さっきの話だけど: respond([say(0, 'うん。'), finished('うん。')]) } });
    await join(t, sim, YUMMY, 'yummy34');
    await sim.speak(YUMMY, voicePcm(900, 4), { speed: 10 });
    await waitFor(() => t.requests.length === 1, 3_000, 'the head to be asked');
    expect(t.requests[0]!.directed).toBeUndefined();
    expect(t.requests[0]).toMatchObject({ sourceUserId: `mc:${YUMMY}`, sourceDisplayName: 'yummy34', speakerMinecraftName: 'yummy34' });
  });

  it('shows what was not answered only to the one who said it', async () => {
    const { t, sim } = await start({ scenarios: { ねえ: stayQuiet() }, texts: { 2: 'ねえ' } });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    await sim.speak(YUMMY, voicePcm(900, 2), { speed: 10 });
    await waitFor(() => sim.heard().length === 1, 3_000, 'the unanswered line');
    expect(sim.heard(YUMMY)).toEqual([{ uuid: YUMMY, answered: false, reason: 0, text: 'ねえ' }]);
    expect(sim.heard(RAI)).toEqual([]);
    expect(t.posts).toEqual([]); // not announced to everybody
    expect(t.unanswered).toEqual([{ userId: `mc:${YUMMY}`, text: 'ねえ', reason: 'not_addressed' }]);
    expect(sim.playbacks()).toEqual([]);
  });

  it('throws away an utterance the speaker took back, and one from a person whose mode is off or whose mic is not open', async () => {
    const { t, sim } = await start({ scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) } });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34', 0, true); // off
    await join(t, sim, GLICO, 'guriko8670', 1, false); // no mic
    await sim.speak(RAI, voicePcm(900, 1), { cancelled: true, speed: 10 });
    await sim.speak(YUMMY, voicePcm(900, 1), { speed: 10 });
    await sim.speak(GLICO, voicePcm(900, 1), { speed: 10 });
    await sleep(300);
    expect(t.requests).toHaveLength(0);
    expect(t.stt).not.toHaveBeenCalled();
    expect(t.logs.some(line => line.includes('reason=cancelled'))).toBe(true);
    expect(sim.states()).toEqual([]);
  });

  it('measures the time from the end of the speech to the first sound (real time, the head and the speech are fakes)', async () => {
    const { t, sim } = await start({
      scenarios: { こんにちは: respond([{ wait: 80 }, say(0, 'うん、聞くよ。'), finished('うん、聞くよ。')]) },
      speech: { ms: () => 400, delay: () => 60 },
    });
    await join(t, sim, RAI, 'Rai1241');
    const { endSentAt } = await sim.speak(RAI, voicePcm(1_000, 1), { directed: true, speed: 1 });
    await waitFor(() => sim.playbacks()[0]?.firstAudioAt != null, 4_000, 'the first sound');
    const firstSoundMs = sim.playbacks()[0]!.firstAudioAt! - endSentAt;
    const turnLine = t.logs.find(line => line.startsWith('[DcVoice] turn '))
      ?? (await waitFor(() => t.logs.some(line => line.startsWith('[DcVoice] turn ')), 3_000, 'the turn log'), t.logs.find(line => line.startsWith('[DcVoice] turn '))!);
    // eslint-disable-next-line no-console
    console.info(`[mod voice latency] speech 1000 ms in real time; end sent -> first sound down the link: ${firstSoundMs} ms (head wait 80 ms + voice wait 60 ms are the fakes'); body log: ${turnLine}`);
    expect(firstSoundMs).toBeGreaterThanOrEqual(80 + 60);
    expect(firstSoundMs).toBeLessThan(80 + 60 + 500); // what the body adds: collecting, the fake STT, the queue, the player, the first chunk
  });

  it('holds only maxTalkers people at once', async () => {
    const { t, sim } = await start({
      limits: { maxTalkers: 1 },
      scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) },
    });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    // Rai starts and goes on; Yummy tries to start meanwhile and is let go
    const raiSpeaking = sim.speak(RAI, voicePcm(1_000, 1), { speed: 2 });
    await sleep(60);
    await sim.speak(YUMMY, voicePcm(900, 4), { speed: 10 });
    await raiSpeaking;
    await waitFor(() => t.requests.length >= 1, 3_000, 'the head to be asked');
    await sleep(150);
    expect(t.requests.map(r => r.sourceUserId)).toEqual([`mc:${RAI}`]);
  });

  it('keeps one of two microphones that heard the same voice, the louder one', async () => {
    const { t, sim } = await start({ scenarios: { これはおなじこえ: respond([say(0, 'うん。'), finished('うん。')]) } });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    await Promise.all([
      sim.speak(YUMMY, voicePcm(900, 5), { rms: 900, speed: 10 }), // the quiet copy, from the other PC
      sim.speak(RAI, voicePcm(900, 5), { rms: 3_000, speed: 10 }), // the speaker's own mic
    ]);
    await waitFor(() => t.requests.length >= 1, 3_000, 'the head to be asked');
    await sleep(200);
    expect(t.requests.map(r => r.sourceUserId)).toEqual([`mc:${RAI}`]);
    expect(t.logs.some(line => line.includes('same voice heard twice') && line.includes(`mc:${YUMMY}`))).toBe(true);
  });

  it('logs the client\'s own first-sound time (LAT) next to the body\'s', async () => {
    const { t, sim } = await start();
    await join(t, sim, RAI, 'Rai1241');
    sim.send(encodeLat(RAI, 7, 4_200));
    await waitFor(() => t.logs.some(line => line.includes('lat Rai1241 seq=7 endToFirstSoundMs=4200')), 3_000, 'the LAT line');
  });

  it('stops her when a person at the mod talks over her, drops the mod\'s buffer, tells the head what was said, and hears them next', async () => {
    const { t, sim } = await start({
      speech: { ms: () => 3_000 },
      scenarios: {
        こんにちは: respond([say(0, 'ながい文。'), say(1, 'つづき。'), finished('ながい文。つづき。')]),
        さっきの話だけど: respond([say(0, 'うん、聞くよ。'), finished('うん、聞くよ。')]),
      },
    });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => t.room.player.speaking() !== null, 4_000, 'her voice to start');
    await sleep(650); // past the first half second, which does not count
    const interrupting = sim.speak(YUMMY, voicePcm(1_000, 4), { speed: 1 }); // a full second, in real time
    await waitFor(() => sim.playbacks()[0]?.flushedAt != null, 2_000, 'the cut');
    const report = await t.sessions[0]!.whenDone();
    expect(report.reason).toBe('barge_in');
    expect(report.spokenText.length).toBeGreaterThan(0);
    await t.session.idle();
    expect(t.client.said).toHaveBeenCalledTimes(1);
    expect(t.client.said.mock.calls[0]![0]).toMatchObject({ source: 'reply', interrupted: true, spokenText: report.spokenText });
    await interrupting;
    await waitFor(() => t.requests.length === 2, 3_000, 'the second person\'s turn');
    expect(t.requests[1]).toMatchObject({ sourceUserId: `mc:${YUMMY}`, userMessage: 'さっきの話だけど', followsShannonTurn: true });
  });
});

describe('mod voice: the mouth (her own lines) with no Discord call', () => {
  it('is turned away while nobody can hear it, and spoken once somebody is at the mod', async () => {
    const { t, sim } = await start({ withMouth: true });
    const before = t.mouth!.say({ text: 'できた！どこに置けばいい？渡せばいいかな？', source: 'minecraft:done' });
    expect(before).toMatchObject({ accepted: false, reason: 'not_in_voice' });

    await join(t, sim, YUMMY, 'yummy34');
    const during = t.mouth!.say({ text: 'できた！どこに置けばいい？渡せばいいかな？', source: 'minecraft:done' });
    expect(during.accepted).toBe(true);
    expect(await during.done).toBe('spoken');
    const playback = sim.playbacks().at(-1)!;
    expect(playback.listeners).toEqual([YUMMY]);
    expect(playback.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(150 * 48);
    expect(t.sessions.map(s => s.kind)).toEqual(['mouth']);

    sim.bye(YUMMY); // the last person leaves
    await waitFor(() => !t.room.hasModPeople(), 3_000, 'the person to be gone');
    expect(t.mouth!.say({ text: 'まただれもいない。', source: 'x' })).toMatchObject({ accepted: false, reason: 'not_in_voice' });
  });

  it('says it to the mod person even when a call is attached but nobody is in it', async () => {
    const { t, sim } = await start({ withMouth: true, discord: { humans: [] } });
    await join(t, sim, YUMMY, 'yummy34');
    const result = t.mouth!.say({ text: '独り言だよ。', source: 'a' });
    expect(await result.done).toBe('spoken');
    expect(sim.playbacks().at(-1)!.listeners).toEqual([YUMMY]);
    expect(t.discordAudio.plays).toBe(0); // nothing is played to an empty call
  });
});

describe('mod voice: with a Discord call at the same time', () => {
  const spec = { humans: ['d-rai', 'd-glico'] };

  it('hears a person once (the mod, not Discord too), and still hears people who are on Discord only', async () => {
    const { t, sim } = await start({
      discord: spec,
      discordIds: { Rai1241: 'd-rai' },
      scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]), ねえ: respond([say(0, 'なあに。'), finished('なあに。')]) },
    });
    await join(t, sim, RAI, 'Rai1241');
    // Rai is on Discord too: their Discord input is not taken while they speak through the mod
    t.discordReceiver.speak('d-rai');
    expect(t.discordReceiver.subscriptions).toHaveLength(0);
    t.discordReceiver.quiet('d-rai');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => t.requests.length === 1, 3_000, 'the head to be asked');
    expect(t.requests[0]).toMatchObject({ sourceUserId: 'd-rai', speakerMinecraftName: 'Rai1241', participants: expect.arrayContaining(['d-rai', 'd-glico']) });
    // Glico is on Discord only: heard as before
    t.discordReceiver.speak('d-glico');
    expect(t.discordReceiver.subscriptions.map(s => s.userId)).toEqual(['d-glico']);
    t.discordReceiver.feed('d-glico', 40, 2);
    t.discordReceiver.quiet('d-glico');
    t.discordReceiver.end('d-glico');
    await waitFor(() => t.requests.length === 2, 3_000, 'Glico\'s turn');
    expect(t.requests[1]).toMatchObject({ sourceUserId: 'd-glico', userMessage: 'ねえ' });
  });

  it('plays to the call, and through the mod only to those who are not hearing the call', async () => {
    const { t, sim } = await start({
      discord: { humans: ['d-rai'] },
      discordIds: { Rai1241: 'd-rai' },
      scenarios: { さっきの話だけど: respond([say(0, 'うん、聞くよ。'), finished('うん、聞くよ。')]) },
    });
    await join(t, sim, RAI, 'Rai1241'); // in the call, ears on: hears it there
    await join(t, sim, YUMMY, 'yummy34'); // not in the call: hears it through the mod
    await sim.speak(YUMMY, voicePcm(900, 4), { speed: 10 });
    await waitFor(() => t.sessions.length === 1, 3_000, 'her reply');
    await t.sessions[0]!.whenDone();
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 2_000, 'the mod\'s end');
    expect(sim.playbacks()[0]!.listeners).toEqual([YUMMY]);
    expect(t.discordAudio.plays).toBe(1);
    expect(t.discordAudio.resources[0]!.consumedBytes).toBe(150 * 192); // the call got the whole sentence
    expect(sim.playbacks()[0]!.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(150 * 48);
  });

  it('plays through the mod to a person in the call who has their ears off', async () => {
    const { t, sim } = await start({
      discord: { humans: ['d-rai'], deaf: ['d-rai'] },
      discordIds: { Rai1241: 'd-rai' },
      scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) },
    });
    await join(t, sim, RAI, 'Rai1241');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice');
    expect(sim.playbacks()[0]!.listeners).toEqual([RAI]);
    expect(t.discordAudio.plays).toBe(1);
  });

  it('goes on through the mod when the call leaves, and takes the call back when it returns', async () => {
    const { t, sim } = await start({
      discord: { humans: ['d-glico'] },
      scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) },
    });
    await join(t, sim, YUMMY, 'yummy34');
    t.room.detachDiscord(); // the call is over; the mod person is still there
    expect(t.room.hasDiscord()).toBe(false);
    expect(t.room.voiceChannelId()).toBe('mod:g1');
    await sim.speak(YUMMY, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice, with no call');
    expect(t.requests[0]).toMatchObject({ voiceChannelId: 'mod:g1', sourceUserId: `mc:${YUMMY}` });
    const second = t.attachDiscord({ humans: ['d-glico'] });
    expect(t.room.voiceChannelId()).toBe('v1');
    second.receiver.speak('d-glico');
    expect(second.receiver.subscriptions.map(s => s.userId)).toEqual(['d-glico']);
  });

  it('does not leave a Discord speaker "speaking" for good when the call goes', async () => {
    const { t } = await start({ discord: { humans: ['d-glico'] } });
    t.discordReceiver.speak('d-glico');
    expect(t.session.tracker.isSpeaking('d-glico')).toBe(true);
    t.room.detachDiscord();
    expect(t.session.tracker.isSpeaking('d-glico')).toBe(false);
  });
});

describe('mod voice: the link and the room', () => {
  it('forgets a person at BYE and when the link closes, and the room is told when it is left empty', async () => {
    const { t, sim } = await start({ idleCloseMs: 60 });
    await join(t, sim, RAI, 'Rai1241');
    await join(t, sim, YUMMY, 'yummy34');
    expect(t.room.humanIds().sort()).toEqual([`mc:${RAI}`, `mc:${YUMMY}`].sort());
    sim.bye(RAI);
    await waitFor(() => !t.room.owns(RAI), 3_000, 'Rai to be gone');
    expect(t.room.humanIds()).toEqual([`mc:${YUMMY}`]);
    sim.close();
    await waitFor(() => !t.room.hasModPeople(), 3_000, 'the link to be gone');
    await waitFor(() => t.idles.length === 1, 3_000, 'the empty room to be reported');
  });

  it('counts only people whose mode is on as being in the conversation, and lets her be heard by a person whose mic is closed', async () => {
    const { t, sim } = await start();
    await join(t, sim, RAI, 'Rai1241', 1, false);
    await join(t, sim, YUMMY, 'yummy34', 0, true);
    expect(t.room.humanIds()).toEqual([`mc:${RAI}`]);
    expect(t.room.hearingIds()).toEqual([`mc:${RAI}`]);
    expect(t.room.isModActive(`mc:${RAI}`)).toBe(false);
    sim.setMode(YUMMY, 1, true);
    await waitFor(() => t.room.isModActive(`mc:${YUMMY}`), 3_000, 'the mode change');
    expect(t.room.humanIds().sort()).toEqual([`mc:${RAI}`, `mc:${YUMMY}`].sort());
  });

  it('every frame she sends is one of the known kinds', async () => {
    const { t, sim } = await start({ scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) } });
    await join(t, sim, RAI, 'Rai1241');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice');
    const known = new Set<number>([FromBody.AUTH_OK, FromBody.STATE, FromBody.PLAY_START, FromBody.PLAY_AUDIO, FromBody.PLAY_END, FromBody.PLAY_FLUSH, FromBody.HEARD]);
    expect(sim.frames.every(frame => known.has(frame.kind))).toBe(true);
    expect(t.hub.linked()).toBe(true);
  });
});
