/**
 * Stopping her voice by hand and the monologue setting: the CTRL frame, the guild session's `silence`, the spoken "be quiet", a reply that
 * was still being thought over, and how her live lines are handled in each setting. The head and the speech-to-text are fakes; the mod's
 * link is a real TCP connection.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { LiveMonologue, monologueFromArg, monologueFromName, monologueNotice } from '../../src/services/common/liveMonologue.js';
import { isSilencePhrase } from '../../src/services/discord/voice/dcVoiceGuild.js';
import { ModVoiceHub, type ModPerson } from '../../src/services/discord/voice/modVoiceHub.js';
import { CtrlOp, ToBody, parseCtrl } from '../../src/services/discord/voice/modVoiceProtocol.js';
import { createDiscordLiveSpeechSink, type LiveVoiceMouth } from '../../src/services/discord/liveSpeechSink.js';
import type { LiveSpeechItem } from '../../src/services/common/liveSpeech.js';
import { sleep, waitFor } from '../helpers/dcVoiceFakes.js';
import { finished, makeModFixture, respond, say, type ModFixture } from '../helpers/modVoiceFixture.js';
import { ModLinkSim, encodeCtrl, encodeHello, voicePcm } from '../helpers/modVoiceLinkSim.js';

const RAI = '11111111-1111-4111-8111-111111111111';
const TOKEN = 't'.repeat(32);

const fixtures: ModFixture[] = [];
const hubs: ModVoiceHub[] = [];
const sims: ModLinkSim[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
  for (const sim of sims.splice(0)) sim.close();
  for (const hub of hubs.splice(0)) await hub.close();
});

describe('CTRL frame', () => {
  it('is 18 bytes: the uuid, the op and the arg; anything else is malformed', () => {
    const frame = encodeCtrl(RAI, CtrlOp.Monologue, 2);
    expect(frame[4]).toBe(ToBody.CTRL);
    expect(ToBody.CTRL).toBe(0x0a);
    expect(parseCtrl(frame.subarray(5))).toEqual({ uuid: RAI, op: 2, arg: 2 });
    expect(parseCtrl(Buffer.alloc(17))).toBeNull();
    expect(parseCtrl(Buffer.alloc(19))).toBeNull();
  });

  it('reaches the hub as a ctrl event for a known person only (even with the mode off); an unknown op is delivered too (the listener decides)', async () => {
    const hub = new ModVoiceHub({ port: 0, token: () => TOKEN });
    hubs.push(hub);
    const port = await hub.listen();
    const got: string[] = [];
    hub.on('ctrl', (person: ModPerson, op, arg) => got.push(`${person.name} ${op} ${arg}`));
    const sim = await ModLinkSim.connect(port, TOKEN);
    sims.push(sim);
    sim.send(encodeCtrl(RAI, CtrlOp.Stop, 0)); // not said HELLO yet: dropped
    sim.send(encodeHello(RAI, 'Rai1241', 0, false));
    sim.ctrl(RAI, CtrlOp.Stop, 0);
    sim.ctrl(RAI, CtrlOp.Monologue, 1);
    sim.ctrl(RAI, 99, 7);
    await waitFor(() => got.length === 3, 1_000, 'the ctrl events');
    expect(got).toEqual(['Rai1241 1 0', 'Rai1241 2 1', 'Rai1241 99 7']);
  });
});

describe('isSilencePhrase', () => {
  it.each(['黙って', 'だまって', 'ちょっと黙って', 'ねえ、静かに！', 'シャノン静かに', 'うるさい', '声を止めて', 'しゃべるのやめてよ', '喋らないでください'])(
    'takes %s as a request to be quiet', (text) => { expect(isSilencePhrase(text)).toBe(true); },
  );
  it.each(['ストップ', '止まって', '黙って作業して', '静かな場所に行こう', 'ありがとう', '', '！？', 'うるさいゾンビがいる'])(
    'leaves "%s" to the head', (text) => { expect(isSilencePhrase(text)).toBe(false); },
  );
});

describe('liveMonologue', () => {
  it('starts as voice, tells a listener of a change only, and maps the mod and Discord values', () => {
    const monologue = new LiveMonologue();
    const seen: string[] = [];
    monologue.onChange((mode, by) => seen.push(`${mode}:${by}`));
    expect(monologue.get()).toBe('voice');
    monologue.set('voice', 'a');
    monologue.set('off', 'rai');
    monologue.set('off', 'rai');
    expect(seen).toEqual(['off:rai']);
    expect([0, 1, 2, 3].map(monologueFromArg)).toEqual(['voice', 'text', 'off', null]);
    expect(['voice', 'text', 'off', 'x', null].map(monologueFromName)).toEqual(['voice', 'text', 'off', null, null]);
    expect(monologueNotice('text')).toBe('独り言：文字だけ');
  });
});

describe('live lines in each monologue setting', () => {
  const item = (kind: string): LiveSpeechItem => ({ id: kind, text: 'やった', urgency: 'ordinary', expiresAt: new Date(Date.now() + 60_000).toISOString(), kind });
  function sinkWith(mode: () => 'voice' | 'text' | 'off') {
    const said: string[] = [];
    const lines: string[] = [];
    const mouth: LiveVoiceMouth = {
      state: () => ({ inVoice: true, humanSpeaking: false, sinceHumanMs: 9_000 }),
      say: ({ source }) => { said.push(source); return { id: 'm', accepted: true, done: Promise.resolve('spoken') }; },
    };
    const sink = createDiscordLiveSpeechSink({ channels: { cache: new Map() }, user: null, on: () => undefined } as never, {
      isRunning: () => true, target: null, voice: async () => mouth, monologue: mode,
      gameLine: async (text) => { lines.push(text); return true; },
    });
    return { sink, said, lines };
  }

  it('voice: said as it always was, and the room is not marked', async () => {
    const t = sinkWith(() => 'voice');
    await sleep(5);
    expect(t.sink.room()).toEqual({ voice: true, humanSpeaking: false, sinceHumanMs: 9_000 });
    expect(await t.sink.speak(item('found'))).toMatchObject({ outcome: 'spoken' });
    expect(t.said).toEqual(['minecraft:live:found']);
  });

  it('text only: the head is told nobody listens (it writes the written line), the line goes to the game chat and is not voiced', async () => {
    const t = sinkWith(() => 'text');
    await sleep(5);
    expect(t.sink.room().voice).toBe(false);
    expect(await t.sink.speak(item('found'))).toMatchObject({ outcome: 'posted' });
    expect(t.said).toEqual([]);
    expect(t.lines).toEqual(['やった']);
  });

  it('off: the head is told, an ordinary line is declined as muted, and the end of a request is still said', async () => {
    const t = sinkWith(() => 'off');
    await sleep(5);
    expect(t.sink.room()).toMatchObject({ voice: true, monologue: 'off' });
    expect(await t.sink.speak(item('found'))).toEqual({ id: 'found', outcome: 'declined', reason: 'muted' });
    expect(await t.sink.speak(item('task_done'))).toMatchObject({ outcome: 'spoken' });
    expect(t.said).toEqual(['minecraft:live:task_done']);
    expect(t.lines).toEqual([]);
  });
});

describe('silence of the guild session', () => {
  async function speaking() {
    const t = await makeModFixture({
      speech: { ms: () => 4_000, value: () => 9_000 }, withMouth: true,
      texts: { 1: 'こんにちは', 2: '黙って', 3: 'これはどう', 4: '黙って作業して' },
      scenarios: {
        こんにちは: respond([say(0, 'ながい文。'), finished('ながい文。')]),
        これはどう: respond([say(0, 'うん、いいよ。'), finished('うん、いいよ。')]),
        黙って作業して: respond([say(0, 'わかった。'), finished('わかった。')]),
      },
    });
    fixtures.push(t);
    const sim = await t.connect();
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => t.room.owns(RAI), 1_000, 'admission');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10, directed: true });
    await waitFor(() => (sim.playbacks()[0]?.audio.length ?? 0) > 2, 4_000, 'her voice to be on its way');
    return { t, sim };
  }

  it('a spoken "be quiet" while she speaks cuts her (the link is told to flush) and does not go to the head', async () => {
    const { t, sim } = await speaking();
    await sim.speak(RAI, voicePcm(700, 2), { speed: 10, directed: true });
    await waitFor(() => sim.playbacks()[0]!.flushedAt !== null, 3_000, 'her reply to be cut');
    expect(t.requests.map(r => r.userMessage)).toEqual(['こんにちは']);
    expect(t.logs.some(line => line.includes('silence reason=voice_phrase'))).toBe(true);
  });

  it('a sentence that only starts with such a word goes to the head as usual', async () => {
    const { t, sim } = await speaking();
    await sim.speak(RAI, voicePcm(1_400, 4), { speed: 1, directed: true });
    await waitFor(() => t.requests.length === 2, 3_000, 'the head to be asked');
    expect(t.requests[1]!.userMessage).toBe('黙って作業して');
  });

  it('with nothing sounding, the same words are an ordinary turn for the head', async () => {
    const t = await makeModFixture({ texts: { 2: '黙って' }, scenarios: { 黙って: respond([say(0, 'はい。'), finished('はい。')]) } });
    fixtures.push(t);
    const sim = await t.connect();
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => t.room.owns(RAI), 1_000, 'admission');
    await sim.speak(RAI, voicePcm(700, 2), { speed: 10, directed: true });
    await waitFor(() => t.requests.length === 1, 3_000, 'the head to be asked');
    expect(t.requests[0]!.userMessage).toBe('黙って');
  });

  it('silence() cuts what plays, holds the mouth quiet, and later words are answered as usual', async () => {
    const { t, sim } = await speaking();
    t.session.silence('ctrl', 'u1');
    await waitFor(() => sim.playbacks()[0]!.flushedAt !== null, 3_000, 'her reply to be cut');
    expect(t.mouth!.hushed()).toBe(true);
    expect(t.mouth!.say({ text: 'ねえ', source: 's' })).toMatchObject({ accepted: false, reason: 'hushed' });
    await sim.speak(RAI, voicePcm(900, 3), { speed: 10, directed: true });
    await waitFor(() => sim.playbacks().length === 2 && sim.playbacks()[1]!.audio.length > 0, 4_000, 'the next reply');
    expect(t.requests.map(r => r.userMessage)).toEqual(['こんにちは', 'これはどう']);
  });

  it('a reply the head is still thinking over when the stop comes is not spoken', async () => {
    const t = await makeModFixture({
      speech: { ms: () => 1_000 }, texts: { 1: 'こんにちは' },
      scenarios: { こんにちは: respond([{ wait: 600 }, say(0, 'おそい返事。'), finished('おそい返事。')]) },
    });
    fixtures.push(t);
    const sim = await t.connect();
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => t.room.owns(RAI), 1_000, 'admission');
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10, directed: true });
    await waitFor(() => t.requests.length === 1, 3_000, 'the head to be asked');
    t.session.silence('slash');
    await sleep(1_500);
    expect(sim.playbacks().every(p => p.audio.length === 0)).toBe(true);
  });
});
