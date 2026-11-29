/**
 * Stopping her voice by hand and how she speaks: the CTRL frame, the guild session's `silence`, the spoken "be quiet", a reply that
 * was still being thought over, and how her live lines are handled in each way of speaking. The head and the speech-to-text are fakes; the mod's
 * link is a real TCP connection.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  SpeechStore, SPEECH_NEEDED_KINDS, SPEECH_REMEMBER_MS, speechLabel, speechModeFromArg, speechModeFromName, speechRateFromArg, speechRateFromName, readSpeechFile,
  type SpeechState,
} from '../../src/services/common/speechMode.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    const frame = encodeCtrl(RAI, CtrlOp.SpeechMode, 2);
    expect(frame[4]).toBe(ToBody.CTRL);
    expect(ToBody.CTRL).toBe(0x0a);
    expect(parseCtrl(frame.subarray(5))).toEqual({ uuid: RAI, op: 3, arg: 2 });
    expect(CtrlOp).toEqual({ Stop: 1, SpeechMode: 3, SpeechRate: 4, Login: 0x10, Logout: 0x11, OnAirStart: 0x20, OnAirStop: 0x21, OnAirAsk: 0x22 }); // 2 is retired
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
    sim.ctrl(RAI, CtrlOp.SpeechRate, 1);
    sim.ctrl(RAI, 99, 7);
    await waitFor(() => got.length === 3, 1_000, 'the ctrl events');
    expect(got).toEqual(['Rai1241 1 0', 'Rai1241 4 1', 'Rai1241 99 7']);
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

describe('speechMode', () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'speech-')), 'saves', 'speech_mode.json');

  it('starts chatty / normal, tells a listener of a change only, and keeps a rate through the other modes', () => {
    const store = new SpeechStore();
    const seen: string[] = [];
    store.onChange((state, by) => seen.push(`${state.mode}/${state.rate}:${by}`));
    expect(store.get()).toEqual({ mode: 'chatty', rate: 'normal' });
    expect(store.set({ mode: 'chatty' }, 'a')).toBe(false);
    expect(store.set({ rate: 'high' }, 'rai')).toBe(true);
    expect(store.set({ mode: 'silent' }, 'rai')).toBe(true);
    expect(store.set({ mode: 'silent', rate: 'high' }, 'rai')).toBe(false);
    expect(store.set({ mode: 'chatty' }, 'rai')).toBe(true);
    expect(seen).toEqual(['chatty/high:rai', 'silent/high:rai', 'chatty/high:rai']);
    expect(store.get()).toEqual({ mode: 'chatty', rate: 'high' });
  });

  it('maps the mod numbers and the Discord / head words, and words the corner label', () => {
    expect([0, 1, 2, 3].map(speechModeFromArg)).toEqual(['chatty', 'needed', 'silent', null]);
    expect([0, 1, 2, 3].map(speechRateFromArg)).toEqual(['low', 'normal', 'high', null]);
    expect(['chatty', 'needed', 'silent', 'voice', null, 2].map(speechModeFromName)).toEqual(['chatty', 'needed', 'silent', null, null, null]);
    expect(['low', 'normal', 'high', 'x'].map(speechRateFromName)).toEqual(['low', 'normal', 'high', null]);
    expect(speechLabel('chatty', 'normal')).toBe('話し方：よく話す（ふつう）');
    expect(speechLabel('chatty', 'low')).toBe('話し方：よく話す（少なめ）');
    expect(speechLabel('needed', 'high')).toBe('話し方：必要な時だけ');
    expect(speechLabel('silent', 'low')).toBe('話し方：話さない');
    expect(SPEECH_NEEDED_KINDS.slice(0, 4)).toEqual(['task_done', 'stuck', 'near_death', 'died']);
    // The head's list (`@shannon/mind` `SPEECH_NEEDED_KINDS`) is the same list: the voice of what happens to her is said, her monologue is not.
    for (const kind of ['attacked', 'scared', 'surprised', 'got_away', 'killed', 'respawned', 'scenery', 'player_near', 'hungry', 'night_fell', 'morning', 'slept']) {
      expect(SPEECH_NEEDED_KINDS).toContain(kind);
    }
    for (const kind of ['thinking', 'plan_step', 'plan_changed', 'material_needed', 'material_got', 'milestone_passed', 'milestone_late', 'working']) {
      expect(SPEECH_NEEDED_KINDS).not.toContain(kind);
    }
  });

  it('is saved at each change (version, mode, rate, the write time, and the time of the choice by a person) and read again after a restart', () => {
    const file = tmp();
    const first = new SpeechStore(file);
    first.set({ mode: 'needed', rate: 'low' }, 'rai');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, mode: 'needed', rate: 'low', at: expect.any(Number), chosenAt: expect.any(Number) });
    expect(new SpeechStore(file).get()).toEqual({ mode: 'needed', rate: 'low' });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['speech_mode.json']); // no temporary file is left
  });

  it('remembers what the owner chose for twelve hours, and then she talks as she does by default (a button tried in passing a day before)', () => {
    const file = tmp();
    let clock = Date.parse('2026-01-14T00:40:17.000Z');
    const first = new SpeechStore(file, undefined, () => clock);
    first.set({ mode: 'needed' }, 'rai');
    clock += SPEECH_REMEMBER_MS - 1_000;
    expect(new SpeechStore(file, undefined, () => clock).get()).toEqual({ mode: 'needed', rate: 'normal' });
    clock += 2_000;
    expect(new SpeechStore(file, undefined, () => clock).get()).toEqual({ mode: 'chatty', rate: 'normal' });
    // The next choice is kept again from its own time.
    const later = new SpeechStore(file, undefined, () => clock);
    later.set({ mode: 'silent' }, 'rai');
    clock += 60_000;
    expect(new SpeechStore(file, undefined, () => clock).get().mode).toBe('silent');
    // A file written before the time was kept is judged by the file's own time.
    fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'needed', rate: 'normal' }));
    expect(readSpeechFile(file, Date.now())).toEqual({ mode: 'needed', rate: 'normal' });
    expect(readSpeechFile(file, Date.now() + SPEECH_REMEMBER_MS + 60_000)).toEqual({ mode: 'chatty', rate: 'normal' });
  });

  it('goes back to the default for a missing, broken or unknown file, and keeps working when it cannot write', () => {
    const file = tmp();
    expect(readSpeechFile(file)).toEqual({ mode: 'chatty', rate: 'normal' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(readSpeechFile(file)).toEqual({ mode: 'chatty', rate: 'normal' });
    fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'loud', rate: 'high' }));
    expect(readSpeechFile(file)).toEqual({ mode: 'chatty', rate: 'high' });
    const warned: string[] = [];
    fs.writeFileSync(path.join(path.dirname(file), 'a-file'), 'x'); // a directory cannot be made under a file
    const store = new SpeechStore(path.join(path.dirname(file), 'a-file', 'speech_mode.json'), line => warned.push(line));
    expect(store.set({ mode: 'silent' })).toBe(true);
    expect(store.get().mode).toBe('silent');
    expect(warned).toHaveLength(1);
  });
});

describe('live lines in each way of speaking', () => {
  const item = (kind: string): LiveSpeechItem => ({ id: kind, text: 'やった', urgency: 'ordinary', expiresAt: new Date(Date.now() + 60_000).toISOString(), kind });
  function sinkWith(state: SpeechState) {
    const said: string[] = [];
    const lines: string[] = [];
    const mouth: LiveVoiceMouth = {
      state: () => ({ inVoice: true, humanSpeaking: false, sinceHumanMs: 9_000 }),
      say: ({ source }) => { said.push(source); return { id: 'm', accepted: true, done: Promise.resolve('spoken') }; },
    };
    const sink = createDiscordLiveSpeechSink({ channels: { cache: new Map() }, user: null, on: () => undefined } as never, {
      isRunning: () => true, target: null, voice: async () => mouth, speech: () => state,
      gameLine: async (text) => { lines.push(text); return true; },
    });
    return { sink, said, lines };
  }

  it('chatty: said as it always was, and the room says how she speaks', async () => {
    const t = sinkWith({ mode: 'chatty', rate: 'high' });
    await sleep(5);
    expect(t.sink.room()).toEqual({ voice: true, humanSpeaking: false, sinceHumanMs: 9_000, speechMode: 'chatty', speechRate: 'high' });
    expect(await t.sink.speak(item('item_got'))).toMatchObject({ outcome: 'spoken' });
    expect(t.said).toEqual(['minecraft:live:item_got']);
  });

  it('needed: only the kinds that are not a monologue are voiced', async () => {
    const t = sinkWith({ mode: 'needed', rate: 'normal' });
    await sleep(5);
    expect(t.sink.room()).toMatchObject({ voice: true, speechMode: 'needed' });
    for (const kind of ['plan_step', 'thinking', 'working']) expect(await t.sink.speak(item(kind))).toEqual({ id: kind, outcome: 'declined', reason: 'muted' });
    const said = ['task_done', 'stuck', 'near_death', 'died', 'attacked', 'got_away', 'respawned', 'hungry', 'night_fell', 'item_got'];
    for (const kind of said) expect(await t.sink.speak(item(kind))).toMatchObject({ outcome: 'spoken' });
    expect(t.said).toEqual(said.map(kind => `minecraft:live:${kind}`));
    expect(t.lines).toEqual([]);
  });

  it('silent: the head is told nobody listens; a kind that gets through is written in the game chat and never voiced; the rest is muted', async () => {
    const t = sinkWith({ mode: 'silent', rate: 'low' });
    await sleep(5);
    expect(t.sink.room()).toMatchObject({ voice: false, speechMode: 'silent', speechRate: 'low' });
    expect(await t.sink.speak(item('thinking'))).toEqual({ id: 'thinking', outcome: 'declined', reason: 'muted' });
    expect(await t.sink.speak(item('task_done'))).toMatchObject({ outcome: 'posted' });
    expect(await t.sink.speak(item('attacked'))).toMatchObject({ outcome: 'posted' });
    expect(t.said).toEqual([]);
    expect(t.lines).toEqual(['やった', 'やった']);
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
