/**
 * mod-voice: the small changes inside the voice turn that the mod needs: the collector takes 16 kHz mono chunks as they are (and the
 * talk-key mark, the loudness and a taken-back utterance), the queue keeps the mark when it joins utterances, and the turn passes the mark
 * and the speaker's own Minecraft name to the head and shows what was not answered.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { converseVoiceBody, type VoiceTurnRequest } from '../../src/services/integration/shannonCoreVoiceClient.js';
import { SpeakerTracker } from '../../src/services/discord/voice/speakerTracker.js';
import { SpeechFillerStore } from '../../src/services/discord/voice/speechFillerStore.js';
import { SpeechPlayer } from '../../src/services/discord/voice/speechPlayer.js';
import { TurnQueue, type TurnItem } from '../../src/services/discord/voice/turnQueue.js';
import { UtteranceCollector, type Utterance } from '../../src/services/discord/voice/utteranceCollector.js';
import { runDcVoiceTurn, type DcVoiceTurnEnv } from '../../src/services/llm/voice/dcVoiceTurn.js';
import { FakeAudio, audioMs, fakeSpeech, fakeVoiceClient, scriptedTurn, sleep, wavMs } from '../helpers/dcVoiceFakes.js';

class MonoStream extends EventEmitter {
  pcm16kMono = true;
  directed = false;
  cancelled = false;
  rms: number | undefined;
  destroy() { this.emit('close'); return this; }
}

function collect(stream: MonoStream, chunks: number) {
  const events = new EventEmitter();
  const utterances: Utterance[] = [];
  const discards: string[] = [];
  const collector = new UtteranceCollector({
    receiver: { speaking: events, subscribe: () => stream } as never,
    tracker: new SpeakerTracker(),
    endBehaviorAfterSilence: 1,
    decode: () => { throw new Error('a mono stream is not decoded'); },
    isIgnored: () => false,
    shouldCollect: () => true,
    onUtterance: utterance => utterances.push(utterance),
    onDiscard: info => discards.push(`${info.reason}:${Math.round(info.durationMs)}`),
  });
  collector.start();
  events.emit('start', 'u1');
  for (let i = 0; i < chunks; i += 1) stream.emit('data', Buffer.alloc(640, i === 0 ? 7 : 1));
  return { utterances, discards, finish: () => { events.emit('end', 'u1'); stream.emit('end'); } };
}

describe('UtteranceCollector: a very short answer with the talk key held', () => {
  it('keeps 240 ms that was meant for her, drops 160 ms of it, and drops 240 ms that was not', () => {
    const keyed = new MonoStream();
    keyed.directed = true;
    const a = collect(keyed, 12);
    a.finish();
    expect(a.utterances.map(u => Math.round(u.durationMs))).toEqual([240]);
    const short = new MonoStream();
    short.directed = true;
    const b = collect(short, 8);
    b.finish();
    expect(b.discards).toEqual(['short:160']);
    const plain = new MonoStream();
    const c = collect(plain, 12);
    c.finish();
    expect(c.discards).toEqual(['short:240']);
  });
});

describe('UtteranceCollector with the mod\'s 16 kHz mono stream', () => {
  it('joins the chunks without decoding, measures 32 bytes a millisecond, and carries the mark, the loudness and the audio', () => {
    const stream = new MonoStream();
    stream.directed = true;
    stream.rms = 1234;
    const c = collect(stream, 50); // 50 x 20 ms
    stream.rms = 1500; // the speaker's END gives the loudness just before the stream ends
    c.finish();
    expect(c.discards).toEqual([]);
    expect(c.utterances).toHaveLength(1);
    const utterance = c.utterances[0]!;
    expect(utterance.durationMs).toBe(1_000);
    expect(utterance.pcm.length).toBe(0);
    expect(utterance.pcm16kMono!.length).toBe(32_000);
    expect(utterance.pcm16kMono!.readUInt8(0)).toBe(7);
    expect(utterance).toMatchObject({ userId: 'u1', directed: true, rms: 1500, cut: false });
  });

  it('leaves the mark and the loudness out when there are none, and drops what is shorter than half a second', () => {
    const c = collect(new MonoStream(), 40); // 800 ms
    c.finish();
    expect(c.utterances[0]).not.toHaveProperty('directed');
    expect(c.utterances[0]).not.toHaveProperty('rms');
    const s = collect(new MonoStream(), 20); // 400 ms
    s.finish();
    expect(s.utterances).toHaveLength(0);
    expect(s.discards).toEqual(['short:400']);
  });

  it('throws away an utterance the speaker took back', () => {
    const stream = new MonoStream();
    const c = collect(stream, 50);
    stream.cancelled = true;
    c.finish();
    expect(c.utterances).toHaveLength(0);
    expect(c.discards).toEqual(['cancelled:0']);
  });
});

describe('TurnQueue keeps the talk-key mark', () => {
  it('marks a joined item directed when any part was', async () => {
    const seen: TurnItem[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new TurnQueue({ run: async (item) => { seen.push({ ...item }); await gate; return { responded: true }; } });
    const base = { name: 'n', startedAt: 0, endAt: 0, sttMs: 1, utteranceMs: 1, endpointMs: 0 };
    queue.submit({ ...base, userId: 'a', text: 'one' });
    queue.submit({ ...base, userId: 'b', text: 'two' });
    queue.submit({ ...base, userId: 'b', text: 'three', directed: true });
    queue.submit({ ...base, userId: 'b', text: 'four' });
    release();
    await sleep(20);
    expect(seen.map(item => [item.userId, item.text, item.directed ?? false])).toEqual([['a', 'one', false], ['b', 'two、three、four', true]]);
  });
});

const audios: FakeAudio[] = [];
afterEach(() => { for (const audio of audios.splice(0)) audio.dispose(); });

function turnSetup(overrides: Partial<DcVoiceTurnEnv> = {}, turn?: unknown) {
  const audio = new FakeAudio().auto(2);
  audios.push(audio);
  const player = new SpeechPlayer({ port: audio.port, createResource: audio.createResource, pollMs: 2 });
  const requests: VoiceTurnRequest[] = [];
  const client = fakeVoiceClient({
    turn: (async (request: VoiceTurnRequest) => {
      requests.push(request);
      return turn ?? scriptedTurn({ respond: false, filler: null }, [{ type: 'done', reply: '', silent: true, reason: 'table_talk' }]);
    }) as never,
    speech: fakeSpeech().speech,
  });
  const shown: string[] = [];
  const unanswered: string[] = [];
  const now = Date.now();
  const item: TurnItem = { userId: 'mc:u1', name: 'ライ', text: 'こんにちは', startedAt: now - 2_000, endAt: now, queuedAt: now, sttMs: 5, utteranceMs: 900, endpointMs: 0, parts: 1 };
  const env: DcVoiceTurnEnv = {
    conversationId: 'discord:1:2', voiceChannelId: 'mod:1', client, fillers: new SpeechFillerStore(), player,
    speakingNow: () => false, followsShannonTurn: () => false, participants: () => ['mc:u1'], heard: () => [],
    situation: () => undefined, voicepeakWav: async () => wavMs(80), legacy: async () => undefined,
    showHeard: ({ name, text }) => { shown.push(`${name}: ${text}`); },
    showUnanswered: (heard, reason) => { unanswered.push(`${heard.userId}|${heard.name}|${heard.text}|${reason}`); },
    drainMs: 100,
    ...overrides,
  };
  return { env, item, requests, shown, unanswered, client };
}

describe('runDcVoiceTurn for a person at the mod', () => {
  it('sends the mark only when it is there, and asks for the speaker\'s Minecraft name by id', async () => {
    const calls: Array<[string, string | undefined]> = [];
    const t = turnSetup({ speakerMinecraftName: (name, userId) => { calls.push([name, userId]); return 'Rai1241'; } });
    await runDcVoiceTurn(t.env, { ...t.item, directed: true });
    await runDcVoiceTurn(t.env, t.item);
    expect(calls).toEqual([['ライ', 'mc:u1'], ['ライ', 'mc:u1']]);
    expect(t.requests[0]).toMatchObject({ directed: true, speakerMinecraftName: 'Rai1241' });
    expect(t.requests[1]!.directed).toBeUndefined();
    expect('directed' in t.requests[1]!).toBe(false);
  });

  it('carries the mark into both shapes the head takes (the old turn body, and the one converse body)', () => {
    const request: VoiceTurnRequest = {
      requestId: 'r', conversationId: 'discord:1:2', voiceChannelId: 'mod:1', sourceUserId: 'mc:u1', sourceDisplayName: 'ライ', userMessage: 'こんにちは',
      observedAt: new Date().toISOString(), participants: ['mc:u1'], heard: [], followsShannonTurn: false, speakingNow: false,
    };
    const marked = converseVoiceBody({ ...request, directed: true });
    expect(marked.presence).toMatchObject({ directed: true, followsShannonTurn: false });
    expect(converseVoiceBody(request).presence).not.toHaveProperty('directed');
  });

  it('marks the owner at the mod for the head in both shapes, and only when the body says so', async () => {
    const asked: string[] = [];
    const t = turnSetup({ speakerIsOwner: (userId) => { asked.push(userId); return true; } });
    await runDcVoiceTurn(t.env, t.item);
    expect(asked).toEqual(['mc:u1']);
    expect(t.requests[0]).toMatchObject({ speakerIsOwner: true });
    const other = turnSetup({ speakerIsOwner: () => false });
    await runDcVoiceTurn(other.env, other.item);
    expect('speakerIsOwner' in other.requests[0]!).toBe(false);
    const request: VoiceTurnRequest = {
      requestId: 'r', conversationId: 'discord:1:2', voiceChannelId: 'mod:1', sourceUserId: 'mc:u1', sourceDisplayName: 'ライ', userMessage: 'こんにちは',
      observedAt: new Date().toISOString(), participants: ['mc:u1'], heard: [], followsShannonTurn: false, speakingNow: false,
    };
    expect(converseVoiceBody({ ...request, speakerIsOwner: true }).who).toMatchObject({ userId: 'mc:u1', speakerIsOwner: true });
    expect(converseVoiceBody(request).who).not.toHaveProperty('speakerIsOwner');
  });

  it('shows what was not answered when the head decides not to', async () => {
    const t = turnSetup();
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result.responded).toBe(false);
    expect(t.unanswered).toEqual(['mc:u1|ライ|こんにちは|not_addressed']);
    expect(t.shown).toEqual([]); // not announced to everybody
  });

  it('shows what was not answered when the head is rate limited, and not when it answers', async () => {
    const limited = turnSetup();
    limited.client.turn.mockImplementation((async () => ({ status: 'rate_limited' })) as never);
    await runDcVoiceTurn(limited.env, limited.item);
    expect(limited.unanswered).toEqual(['mc:u1|ライ|こんにちは|rate_limited']);

    const answered = turnSetup({}, scriptedTurn({ respond: true, filler: null }, [{ type: 'sentence', index: 0, text: 'うん。' }, { type: 'done', reply: 'うん。', threadId: 't', duplicate: false }]));
    await runDcVoiceTurn(answered.env, answered.item);
    expect(answered.unanswered).toEqual([]);
    expect(answered.shown).toEqual(['ライ: こんにちは']);
    void audioMs;
  });
});
