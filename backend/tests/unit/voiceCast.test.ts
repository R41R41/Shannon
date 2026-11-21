import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpeechFillerStore } from '../../src/services/discord/voice/speechFillerStore.js';
import { SpeechPlayer } from '../../src/services/discord/voice/speechPlayer.js';
import { voiceSentence } from '../../src/services/discord/voice/sentenceVoice.js';
import type { TurnItem } from '../../src/services/discord/voice/turnQueue.js';
import {
  VoiceTimingStats, WARM_UP_TEXT, formatVoiceCastReply, isVoiceCastOwner, timingLine, warmCallVoice,
} from '../../src/services/discord/voice/voiceCast.js';
import { runDcVoiceTurn, type DcVoiceTurnEnv } from '../../src/services/llm/voice/dcVoiceTurn.js';
import {
  createShannonCoreVoiceClient, type VoiceCastState, type VoiceTurnLine,
} from '../../src/services/integration/shannonCoreVoiceClient.js';
import {
  FakeAudio, audioMs, fakeSpeech, fakeVoiceClient, scriptedTurn, sleep, wavMs, type SpeechPlan,
} from '../helpers/dcVoiceFakes.js';

const token = 'a'.repeat(32);
const configuration = {
  url: 'http://127.0.0.1:4319/v1/platform/turns',
  token,
  bindingsJson: JSON.stringify([{ platform: 'discord', conversationIdPrefix: 'discord:111:', ownerUserId: '333' }]),
  timeoutMs: 3_000,
};
const STATE: VoiceCastState = {
  current: 'voice-a', defaultName: 'voice-a', chosen: true,
  items: [{ name: 'voice-a', engine: 'eleven' }, { name: 'voice-b', engine: 'gemini' }, { name: 'voice-c', engine: 'eleven' }],
};
const headState = { current: 'voice-a', default: 'voice-a', chosen: true, items: STATE.items };

const clientFor = (make: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => make(String(url), init ?? {}));
  return { fetcher, client: createShannonCoreVoiceClient(configuration, fetcher as typeof fetch)! };
};

describe('the client: the call voice', () => {
  it('reads the voices with no name, and changes with a name', async () => {
    const { client, fetcher } = clientFor(() => new Response(JSON.stringify(headState), { status: 200 }));
    expect(await client.voiceCast()).toEqual({ status: 'ok', ...STATE });
    expect(fetcher.mock.calls[0]![0]).toBe('http://127.0.0.1:4319/v1/platform/voice/cast');
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({});
    await client.voiceCast('voice-b');
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({ name: 'voice-b' });
  });

  it('tells a name the head does not have from a head that has no cast', async () => {
    const unknown = clientFor(() => new Response(JSON.stringify({ error: 'UNKNOWN_VOICE', ...headState }), { status: 404 }));
    expect(await unknown.client.voiceCast('nobody')).toEqual({ status: 'unknown', ...STATE });
    const older = clientFor(() => new Response('{"error":"NOT_FOUND"}', { status: 404 }));
    expect(await older.client.voiceCast('voice-b')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 404 });
    const down = clientFor(() => { throw new Error('down'); });
    expect(await down.client.voiceCast()).toMatchObject({ status: 'unavailable' });
  });

  it('carries the voice name of a line, and the head\'s refusal to let another voice say it', async () => {
    const ok = clientFor(() => new Response(new Uint8Array([1, 0, 2, 0]), {
      status: 200, headers: { 'content-type': 'audio/l16;rate=24000;channels=1', 'x-shannon-voice-name': 'voice-b' },
    }));
    const spoken = await ok.client.speech('x');
    expect(spoken).toMatchObject({ status: 'ok', voiceName: 'voice-b' });
    const refused = clientFor(() => new Response(JSON.stringify({ error: 'GEMINI_SPEECH_FAILED', voice: 'voice-b', noSubstitute: true }), { status: 502 }));
    expect(await refused.client.speech('x')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 502, noSubstitute: true, voiceName: 'voice-b' });
    const plain = clientFor(() => new Response(JSON.stringify({ error: 'ELEVEN_SPEECH_FAILED' }), { status: 502 }));
    expect(await plain.client.speech('x')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 502 });
  });
});

function writer() {
  return { index: 0, writeMono24k: vi.fn(), writeStereo48k: vi.fn(), end: vi.fn() };
}

describe('one sentence in the chosen call voice', () => {
  it('is not said in VOICEPEAK when the head refuses it for a chosen voice, and the reason is logged', async () => {
    const { speech } = fakeSpeech({ fail: () => true, noSubstitute: true, voiceName: 'voice-b' });
    const voicepeakWav = vi.fn(async () => wavMs(100));
    const log = vi.fn();
    const w = writer();
    const outcome = await voiceSentence({ client: { speech }, voicepeakWav, log }, w, { text: 'こんにちは。' });
    expect(outcome).toBe('dropped');
    expect(voicepeakWav).not.toHaveBeenCalled();
    expect(w.end).toHaveBeenCalled();
    expect(log.mock.calls[0]![0]).toContain('voice=voice-b');
    expect(log.mock.calls[0]![0]).toContain('dropped');
    expect(log.mock.calls[0]![0]).not.toContain('こんにちは');
  });

  it('is still said in VOICEPEAK when no voice was chosen (the head says nothing of it)', async () => {
    const { speech } = fakeSpeech({ fail: () => true });
    const voicepeakWav = vi.fn(async () => wavMs(100));
    const outcome = await voiceSentence({ client: { speech }, voicepeakWav }, writer(), { text: 'こんにちは。' });
    expect(outcome).toBe('voicepeak');
    expect(voicepeakWav).toHaveBeenCalledWith('こんにちは。');
  });

  it('reports the voice and the time to the first sound once', async () => {
    const { speech } = fakeSpeech({ voiceName: 'voice-c', delay: () => 30, ms: () => 300 });
    const seen: Array<{ voiceName?: string; firstChunkMs: number }> = [];
    await voiceSentence({ client: { speech }, voicepeakWav: async () => wavMs(10), onVoice: info => seen.push(info) }, writer(), { text: 'うん。' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.voiceName).toBe('voice-c');
    expect(seen[0]!.firstChunkMs).toBeGreaterThanOrEqual(25);
  });
});

describe('the fillers when the voice changes', () => {
  const fillers = { status: 'ok' as const, items: [{ id: 'un', text: 'うん。', style: '' }, { id: 'he', text: 'へえ。', style: '' }] };

  it('drops the old voice\'s sounds at once and keeps only those voiced after the change', async () => {
    let voice = 'old';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const client = fakeVoiceClient({
      speech: async (text) => {
        const made = voice;
        if (made === 'old' && text === 'へえ。') await gate;
        async function* chunks() { yield made === 'old' ? audioMs(100, 1) : audioMs(100, 2); }
        return { status: 'ok', chunks: { [Symbol.asyncIterator]: () => chunks() } };
      },
    });
    (client as unknown as { fillers: unknown }).fillers = vi.fn(async () => fillers);
    const store = new SpeechFillerStore();
    const first = store.warmUp(client as never);
    await sleep(20); // 'うん。' of the old voice is made, 'へえ。' waits at the gate
    voice = 'new';
    const second = store.restart(client as never);
    expect(store.size).toBe(0);
    release();
    await Promise.all([first, second]);
    expect(store.size).toBe(2);
    expect(store.get('un')!.pcm.readInt16LE(0)).toBe(2);
    expect(store.get('he')!.pcm.readInt16LE(0)).toBe(2);
  });

  it('leaves no filler when the new voice cannot be made, rather than the old voice\'s', async () => {
    const store = new SpeechFillerStore();
    store.set([{ id: 'un', text: 'うん。', pcm: audioMs(100, 1) }]);
    const client = fakeVoiceClient({ speech: async () => ({ status: 'unavailable', reason: 'http', httpStatus: 502 }) });
    (client as unknown as { fillers: unknown }).fillers = vi.fn(async () => fillers);
    expect(await store.restart(client as never)).toBe(0);
    expect(store.get('un')).toBeUndefined();
  });
});

describe('the numbers and the reply of voice_cast', () => {
  it('averages the last 20 first sounds per voice name, apart from the others', () => {
    const stats = new VoiceTimingStats();
    for (let index = 0; index < 25; index += 1) stats.recordReply('voice-a', index < 5 ? 10_000 : 2_000);
    stats.recordReply('voice-b', 3_000);
    stats.recordReply(undefined, 99);
    stats.recordSynthesis('voice-a', 500);
    expect(stats.summary('voice-a')).toEqual({ reply: { averageMs: 2_000, count: 20 }, synthesis: { averageMs: 500, count: 1 } });
    expect(stats.summary('voice-b').reply).toEqual({ averageMs: 3_000, count: 1 });
    expect(stats.summary('voice-c')).toEqual({ reply: null, synthesis: null });
  });

  it('says the average and the count of the voice, or that it is not measured yet', () => {
    const stats = new VoiceTimingStats();
    expect(timingLine(stats, 'voice-a')).toContain('まだ測っていません');
    stats.recordReply('voice-a', 2_400);
    stats.recordReply('voice-a', 2_600);
    stats.recordSynthesis('voice-a', 900);
    expect(timingLine(stats, 'voice-a')).toBe('この声の直近の最初の音まで：平均 2.5 秒（2 回）、声の合成だけでは：平均 0.9 秒（1 回）');
  });

  it('lists the voices with the one in use and the default, and answers a change with the number of the new voice', () => {
    const stats = new VoiceTimingStats();
    stats.recordReply('voice-b', 3_400);
    const look = formatVoiceCastReply({ ...STATE, current: 'voice-b' }, stats);
    expect(look).toContain('いまの通話の声：**voice-b**（Gemini）');
    expect(look).toContain('・voice-b（Gemini）　← 今、最初の音まで平均 3.4 秒（1 回）');
    expect(look).toContain('・voice-a（ElevenLabs）　← 既定');
    expect(look).toContain('・voice-c（ElevenLabs）');
    const changed = formatVoiceCastReply({ ...STATE, current: 'voice-b' }, stats, { changed: true, fillersRedone: true });
    expect(changed).toContain('通話の声を **voice-b**（Gemini）に切り替えました。相づちをこの声で取り直しています。');
    expect(changed).toContain('この声の直近の最初の音まで：平均 3.4 秒（1 回）');
    expect(changed).not.toContain('候補：');
  });

  it('lets only the owner of a binding use it', () => {
    expect(isVoiceCastOwner(configuration.bindingsJson, '333')).toBe(true);
    expect(isVoiceCastOwner(configuration.bindingsJson, '444')).toBe(false);
    expect(isVoiceCastOwner('', '333')).toBe(false);
    expect(isVoiceCastOwner('not json', '333')).toBe(false);
  });
});

describe('a reply by a named voice', () => {
  const audios: FakeAudio[] = [];
  afterEach(() => { for (const audio of audios.splice(0)) audio.dispose(); });

  function setup(speechPlan: SpeechPlan, lines: VoiceTurnLine[]) {
    const audio = new FakeAudio().auto(2);
    audios.push(audio);
    const player = new SpeechPlayer({ port: audio.port, createResource: audio.createResource, pollMs: 2 });
    const { speech } = fakeSpeech(speechPlan);
    const client = fakeVoiceClient({ turn: (async () => scriptedTurn({ respond: true, filler: null }, lines)) as never, speech });
    const logs: string[] = [];
    const warns: string[] = [];
    const voicepeakWav = vi.fn(async (_text: string) => wavMs(100));
    const stats = { recordReply: vi.fn(), recordSynthesis: vi.fn() };
    const now = Date.now();
    const item: TurnItem = {
      userId: '7', name: 'ライ', text: 'こんにちは', startedAt: now - 2_000, endAt: now, queuedAt: now,
      sttMs: 300, utteranceMs: 1_500, endpointMs: 610, parts: 1,
    };
    const env: DcVoiceTurnEnv = {
      conversationId: 'discord:1:2', voiceChannelId: '9', client, fillers: new SpeechFillerStore(), player, voiceStats: stats,
      speakingNow: () => false, followsShannonTurn: () => false, participants: () => ['8'], heard: () => [], situation: () => undefined,
      voicepeakWav, legacy: vi.fn(async () => undefined), showHeard: () => undefined,
      log: line => logs.push(line), warn: line => warns.push(line), drainMs: 300,
    };
    return { env, item, logs, warns, voicepeakWav, stats };
  }
  const sentence = (index: number, text: string): VoiceTurnLine => ({ type: 'sentence', index, text });
  const done: VoiceTurnLine = { type: 'done', reply: 'x', threadId: 't', duplicate: false };

  it('counts the first sentence\'s time under the voice name and writes the name in the log', async () => {
    const t = setup({ voiceName: 'voice-b', ms: () => 100 }, [sentence(0, '一文目。'), sentence(1, '二文目。'), done]);
    await runDcVoiceTurn(t.env, t.item);
    expect(t.stats.recordReply).toHaveBeenCalledTimes(1);
    expect(t.stats.recordReply.mock.calls[0]![0]).toBe('voice-b');
    expect(t.stats.recordReply.mock.calls[0]![1]).toBeGreaterThan(0);
    expect(t.stats.recordSynthesis).toHaveBeenCalledTimes(2);
    expect(t.logs[0]).toMatch(/ path=head voice=voice-b respond=true|voice=voice-b/);
  });

  it('counts nothing for a head that does not name its voice', async () => {
    const t = setup({ ms: () => 100 }, [sentence(0, '一文目。'), done]);
    await runDcVoiceTurn(t.env, t.item);
    expect(t.stats.recordReply).not.toHaveBeenCalled();
    expect(t.logs[0]).not.toContain('voice=');
  });

  it('drops the one sentence the chosen voice could not make, says the others, and does not say it in VOICEPEAK', async () => {
    const t = setup({ voiceName: 'voice-b', noSubstitute: true, fail: text => text === '失敗。', ms: () => 100 }, [
      sentence(0, '正常。'), sentence(1, '失敗。'), sentence(2, 'また正常。'), done,
    ]);
    await runDcVoiceTurn(t.env, t.item);
    expect(t.voicepeakWav).not.toHaveBeenCalled();
    expect(t.warns.some(line => line.includes('dropped') && line.includes('voice=voice-b'))).toBe(true);
  });
});

describe('warming the voice up', () => {
  it('asks for one short sound, reads it and throws it away', async () => {
    const { speech, stats } = fakeSpeech({ ms: () => 100 });
    expect(await warmCallVoice({ speech })).toBe(true);
    expect(stats.calls).toEqual([{ text: WARM_UP_TEXT, style: undefined }]);
    expect(Array.from(WARM_UP_TEXT).length).toBeLessThanOrEqual(4);
  });

  it('never throws, and says false when the voice could not be made', async () => {
    const { speech } = fakeSpeech({ fail: () => true });
    expect(await warmCallVoice({ speech })).toBe(false);
    expect(await warmCallVoice({ speech: async () => { throw new Error('down'); } })).toBe(false);
  });
});

describe('a call voice that is known to be chosen is not given to another voice on any failure', () => {
  const audio = () => new Response(new Uint8Array([1, 0, 2, 0]), { status: 200, headers: { 'content-type': 'audio/l16;rate=24000;channels=1' } });

  it('marks a 429, a wrong content type and a timeout once the cast says chosen', async () => {
    let mode: 'cast' | '429' | 'type' | 'hang' = 'cast';
    const { client } = clientFor((url, init) => {
      if (url.endsWith('/cast')) return new Response(JSON.stringify(headState), { status: 200 });
      if (mode === '429') return new Response(JSON.stringify({ error: 'BUSY' }), { status: 429 });
      if (mode === 'type') return new Response('x', { status: 200, headers: { 'content-type': 'text/plain' } });
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    // before the cast is read: as before, no mark
    mode = '429';
    expect(await client.speech('x')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 429 });
    await client.voiceCast();
    expect(await client.speech('x')).toMatchObject({ status: 'unavailable', httpStatus: 429, noSubstitute: true });
    mode = 'type';
    expect(await client.speech('x')).toMatchObject({ status: 'unavailable', reason: 'protocol', noSubstitute: true });
    mode = 'hang';
    expect(await client.speech('x', { firstByteTimeoutMs: 30 })).toMatchObject({ status: 'unavailable', reason: 'timeout', noSubstitute: true });
  });

  it('does not mark a head whose cast says it is not chosen, or an aborted line', async () => {
    const state = { ...headState, chosen: false };
    let mode: 'cast' | '429' = 'cast';
    const { client } = clientFor(url => (url.endsWith('/cast')
      ? new Response(JSON.stringify(state), { status: 200 })
      : mode === '429' ? new Response('{}', { status: 429 }) : audio()));
    await client.voiceCast();
    mode = '429';
    expect(await client.speech('x')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 429 });
    const controller = new AbortController();
    controller.abort();
    expect(await client.speech('x', { signal: controller.signal })).not.toHaveProperty('noSubstitute');
  });

  it('learns it from a head refusal that says so, and an older head (404 cast) stays unmarked', async () => {
    let first = true;
    const { client } = clientFor(() => {
      if (first) { first = false; return new Response(JSON.stringify({ error: 'X', noSubstitute: true }), { status: 502 }); }
      return new Response('{}', { status: 429 });
    });
    await client.speech('x');
    expect(await client.speech('x')).toMatchObject({ httpStatus: 429, noSubstitute: true });
    const older = clientFor(url => (url.endsWith('/cast') ? new Response('{"error":"NOT_FOUND"}', { status: 404 }) : new Response('{}', { status: 429 })));
    await older.client.voiceCast();
    expect(await older.client.speech('x')).toEqual({ status: 'unavailable', reason: 'http', httpStatus: 429 });
  });

  it('a chosen voice that gave no audio drops the sentence, and an ok line carries the mark', async () => {
    const empty = clientFor(url => (url.endsWith('/cast')
      ? new Response(JSON.stringify(headState), { status: 200 })
      : new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'audio/l16;rate=24000;channels=1' } })));
    await empty.client.voiceCast();
    const voicepeakWav = vi.fn(async () => wavMs(100));
    const w = writer();
    expect(await voiceSentence({ client: empty.client, voicepeakWav }, w, { text: 'こんにちは。' })).toBe('dropped');
    expect(voicepeakWav).not.toHaveBeenCalled();
    expect(w.end).toHaveBeenCalled();
  });
});

describe('the fillers are voiced two at a time', () => {
  it('never asks the head for more than two sounds at once', async () => {
    const items = Array.from({ length: 8 }, (_, i) => ({ id: `f${i}`, text: `あ${i}。`, style: '' }));
    const { speech, stats } = fakeSpeech({ delay: () => 15 });
    const client = fakeVoiceClient({ speech });
    (client as unknown as { fillers: unknown }).fillers = vi.fn(async () => ({ status: 'ok', items }));
    const store = new SpeechFillerStore();
    expect(await store.warmUp(client as never)).toBe(8);
    expect(stats.max).toBe(2);
  });
});
