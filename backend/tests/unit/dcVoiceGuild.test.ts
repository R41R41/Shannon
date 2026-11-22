import { afterEach, describe, expect, it, vi } from 'vitest';
import { DcVoiceGuildSession } from '../../src/services/discord/voice/dcVoiceGuild.js';
import { SpeechFillerStore } from '../../src/services/discord/voice/speechFillerStore.js';
import { SpeechPlayer, type PlaybackSession } from '../../src/services/discord/voice/speechPlayer.js';
import { VoiceMouth } from '../../src/services/discord/voice/voiceMouthCore.js';
import type { TurnItem } from '../../src/services/discord/voice/turnQueue.js';
import type { VoiceTurnRequest } from '../../src/services/integration/shannonCoreVoiceClient.js';
import {
  FakeAudio, FakeReceiver, audioMs, fakeDecode, fakeSpeech, fakeStt, fakeVoiceClient, scriptedTurn, sleep, waitFor, wavMs,
  type ScriptedLine, type SpeechPlan,
} from '../helpers/dcVoiceFakes.js';
import type { VoiceTurnDecision } from '../../src/services/integration/shannonCoreVoiceClient.js';

interface Scenario { decision: VoiceTurnDecision; script: ScriptedLine[] }

const disposables: Array<() => void> = [];
afterEach(() => { for (const dispose of disposables.splice(0)) dispose(); });

const say = (index: number, text: string): ScriptedLine => ({ type: 'sentence', index, text });
const finished = (reply: string): ScriptedLine => ({ type: 'done', reply, threadId: 't', duplicate: false });
const respond = (script: ScriptedLine[], filler: VoiceTurnDecision['filler'] = null): Scenario => ({ decision: { respond: true, filler }, script });

function makeSession(options: {
  scenarios?: Record<string, Scenario>;
  speech?: SpeechPlan;
  manualAudio?: boolean;
  shouldListen?: (userId: string) => boolean;
  headDown?: boolean;
  /** The head holds mouth polls open until the test answers or the request is aborted. */
  holdPolls?: boolean;
  /** More tags for the fake STT (tag -> text). */
  sttTexts?: Record<number, string>;
  bargeIn?: NonNullable<ConstructorParameters<typeof DcVoiceGuildSession>[0]['bargeIn']>;
} = {}) {
  const receiver = new FakeReceiver();
  const audio = new FakeAudio();
  if (!options.manualAudio) audio.auto(2);
  const player = new SpeechPlayer({ port: audio.port, createResource: audio.createResource, pollMs: 2 });
  const sessions: PlaybackSession[] = [];
  const open = player.open.bind(player);
  player.open = (kind, hooks) => { const session = open(kind, hooks); sessions.push(session); return session; };
  const store = new SpeechFillerStore();
  store.set([{ id: 'un', text: 'うん。', pcm: audioMs(80, 5) }]);
  const mouth = new VoiceMouth({ enabled: () => true, pollWaitMs: 25_000 });
  const { speech } = fakeSpeech(options.speech ?? { ms: () => 150 });
  const requests: VoiceTurnRequest[] = [];
  const turn = vi.fn(async (request: VoiceTurnRequest) => {
    requests.push(request);
    const scenario = options.scenarios?.[request.userMessage];
    if (options.headDown || !scenario) return { status: 'unavailable' as const, reason: 'http' as const, httpStatus: 503 };
    return scriptedTurn(scenario.decision, scenario.script);
  });
  const polls = { pending: [] as Array<(value: unknown) => void>, signals: [] as AbortSignal[] };
  const client = fakeVoiceClient({ turn: turn as never, speech });
  if (options.holdPolls) {
    client.mouthPoll.mockImplementation((async (_wait: number, o?: { signal?: AbortSignal }) => new Promise((resolve) => {
      polls.pending.push(resolve);
      if (o?.signal) {
        polls.signals.push(o.signal);
        o.signal.addEventListener('abort', () => resolve({ status: 'unavailable', reason: 'aborted' }));
      }
    })) as never);
  }
  const posts: string[] = [];
  const logs: string[] = [];
  const legacy = vi.fn(async (_item: TurnItem) => undefined);
  const stt = fakeStt({ 1: 'こんにちは', 2: 'ねえ', 3: 'ちょっと', 4: 'さっきの話だけど', ...options.sttTexts });
  const session = new DcVoiceGuildSession({
    guildId: 'g1',
    textChannelId: 't1',
    voiceChannelId: 'v1',
    receiver: receiver as never,
    endBehaviorAfterSilence: 1,
    decodeOpus: fakeDecode,
    isBot: userId => userId === 'bot',
    displayName: userId => `name-${userId}`,
    humanIds: () => ['u1', 'u2'],
    shouldListen: options.shouldListen ?? (() => true),
    player,
    client: client as never,
    fillers: store,
    stt,
    voicepeakWav: async () => wavMs(80),
    legacy,
    showHeard: ({ name, text }) => { posts.push(`${name}: ${text}`); },
    mouth,
    backchannel: false,
    log: line => logs.push(line),
    warn: line => logs.push(line),
    drainMs: 200,
    ...(options.bargeIn ? { bargeIn: options.bargeIn } : {}),
  });
  session.start();
  disposables.push(() => { session.dispose(); audio.dispose(); });
  /** A person speaks for `packets` * 20 ms (tag picks the text) and then falls silent for good. */
  const speak = (userId: string, tag: number, packets = 40) => {
    receiver.speak(userId);
    receiver.feed(userId, packets, tag);
    receiver.quiet(userId);
    receiver.end(userId);
  };
  return { session, receiver, audio, player, sessions, mouth, client, turn, requests, posts, logs, legacy, stt, speak, store, polls };
}

describe('DcVoiceGuildSession: one person talks to Shannon', () => {
  it('hears the utterance, asks the head, shows what was heard once she answers, plays the reply', async () => {
    const t = makeSession({ scenarios: { こんにちは: respond([say(0, 'やあ。'), say(1, 'どうしたの？'), finished('やあ。どうしたの？')], { id: 'un', text: 'うん。' }) } });
    t.speak('u1', 1);
    await waitFor(() => t.sessions.length > 0, 2_000, 'a reply to start');
    await t.sessions[0]!.whenDone();
    await t.session.idle();

    expect(t.receiver.subscriptions[0]!.options.end).toEqual({ behavior: 1, duration: 600 });
    expect(t.posts).toEqual(['name-u1: こんにちは']);
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]).toMatchObject({
      conversationId: 'discord:g1:t1', voiceChannelId: 'v1', sourceUserId: 'u1', sourceDisplayName: 'name-u1',
      userMessage: 'こんにちは', participants: ['u1', 'u2'], heard: [], speakingNow: false, followsShannonTurn: false,
    });
    expect(t.requests[0]!.utteranceMs).toBe(800);
    expect(t.requests[0]!.sttMs).toBe(5);
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。やあ。どうしたの？');
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.logs.filter(line => line.startsWith('[DcVoice] turn ')).length).toBe(1);
  });

  it('uses the old path for the utterance when the head cannot be reached (after the transcript is shown)', async () => {
    const t = makeSession({ headDown: true });
    t.speak('u1', 1);
    await waitFor(() => t.legacy.mock.calls.length > 0, 2_000, 'the old path');
    expect(t.legacy.mock.calls[0]![0]).toMatchObject({ userId: 'u1', name: 'name-u1', text: 'こんにちは' });
    expect(t.posts).toEqual(['name-u1: こんにちは']); // the old path always answers, so what was heard is shown as it takes the utterance
    expect(t.sessions).toHaveLength(0);
  });

  it('ignores a "not for me" decision but remembers it for the next request', async () => {
    const t = makeSession({
      scenarios: {
        ねえ: { decision: { respond: false, filler: null }, script: [{ type: 'done', reply: '', silent: true, reason: 'table_talk' }] },
        こんにちは: respond([say(0, 'うん。'), finished('うん。')]),
      },
    });
    t.speak('u2', 2);
    await waitFor(() => t.requests.length === 1, 2_000, 'first request');
    await t.session.idle();
    expect(t.sessions).toHaveLength(0);
    t.speak('u1', 1);
    await waitFor(() => t.requests.length === 2, 2_000, 'second request');
    expect(t.requests[1]!.heard).toMatchObject([{ userId: 'u2', name: 'name-u2', text: 'ねえ' }]);
    expect(t.posts.some(post => post.includes('ねえ'))).toBe(false); // what she did not answer is not left in the channel
  });

  it('marks a follow-up that comes soon after Shannon spoke', async () => {
    const t = makeSession({ scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]), ねえ: respond([say(0, 'なに？'), finished('なに？')]) } });
    t.speak('u1', 1);
    await waitFor(() => t.sessions.length === 1, 2_000, 'first reply');
    await t.sessions[0]!.whenDone();
    await t.session.idle();
    t.speak('u1', 2);
    await waitFor(() => t.requests.length === 2, 2_000, 'follow-up');
    expect(t.requests[1]!.followsShannonTurn).toBe(true);
    // The head counts its follow-up window (SHANNON_ADDRESSED) from the end of her speech: told only once she has spoken.
    expect(t.requests[0]).not.toHaveProperty('shannonSpokeMsAgo');
    expect(t.requests[1]!.shannonSpokeMsAgo).toBeGreaterThanOrEqual(0);
    expect(t.requests[1]!.shannonSpokeMsAgo).toBeLessThan(8_000);
  });
});

describe('DcVoiceGuildSession: several people', () => {
  it('hears two people talking at the same time separately, and answers them one after the other', async () => {
    const t = makeSession({
      scenarios: {
        こんにちは: respond([say(0, '一人目。'), { wait: 120 }, finished('一人目。')]),
        ねえ: respond([say(0, '二人目。'), finished('二人目。')]),
      },
    });
    // interleaved packets from two people
    t.receiver.speak('u1');
    t.receiver.speak('u2');
    for (let i = 0; i < 40; i += 1) { t.receiver.feed('u1', 1, 1); t.receiver.feed('u2', 1, 2); }
    t.receiver.end('u1');
    t.receiver.end('u2');

    await waitFor(() => t.requests.length >= 1, 2_000, 'first request');
    const firstTurnStarted = Date.now();
    expect(t.requests).toHaveLength(1); // the second person waits while the first is answered
    await waitFor(() => t.requests.length === 2, 3_000, 'second request');
    expect(t.sessions[0]!.isOver).toBe(true); // ...until the first reply was fully played
    expect(Date.now() - firstTurnStarted).toBeGreaterThan(100);
    expect(t.requests.map(r => [r.sourceUserId, r.userMessage])).toEqual([['u1', 'こんにちは'], ['u2', 'ねえ']]);
    expect(t.stt).toHaveBeenCalledTimes(2);
    await waitFor(() => t.sessions.length === 2, 2_000, 'second reply');
    await t.sessions[1]!.whenDone();
    expect(t.posts).toEqual(['name-u1: こんにちは', 'name-u2: ねえ']);
  });

  it('joins what one waiting person says in a row', async () => {
    const t = makeSession({
      scenarios: {
        こんにちは: respond([say(0, '少し長い返事。'), { wait: 200 }, finished('x')]),
        'ねえ、ちょっと': respond([say(0, 'なあに。'), finished('なあに。')]),
      },
    });
    t.speak('u1', 1);
    await waitFor(() => t.requests.length === 1, 2_000, 'first request');
    t.speak('u2', 2);
    await sleep(20);
    t.speak('u2', 3);
    await waitFor(() => t.requests.length === 2, 3_000, 'second request');
    expect(t.requests[1]).toMatchObject({ sourceUserId: 'u2', userMessage: 'ねえ、ちょっと' });
    expect(t.requests).toHaveLength(2);
  });

  it('only transcribes the people it should (push-to-talk), but still sees everybody speak', async () => {
    const t = makeSession({ shouldListen: userId => userId === 'u1', scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) } });
    t.receiver.speak('u2');
    expect(t.session.tracker.isSpeaking('u2')).toBe(true);
    expect(t.receiver.subscriptions).toHaveLength(0);
    expect(t.stt).not.toHaveBeenCalled();
    t.speak('u1', 1);
    await waitFor(() => t.requests.length === 1, 2_000, 'u1 turn');
    expect(t.requests[0]!.sourceUserId).toBe('u1');
  });

  it('ignores bots completely', async () => {
    const t = makeSession();
    t.receiver.speak('bot');
    expect(t.session.tracker.isSpeaking('bot')).toBe(false);
    expect(t.receiver.subscriptions).toHaveLength(0);
  });
});

describe('DcVoiceGuildSession: the mouth and the conversation never overlap', () => {
  it('holds a mouth line until the reply is over, then says it', async () => {
    const t = makeSession({
      scenarios: { こんにちは: respond([say(0, '返事の一文目。'), { wait: 150 }, say(1, '二文目。'), finished('x')]) },
      speech: { ms: () => 200 },
    });
    t.speak('u1', 1);
    await waitFor(() => t.sessions.length === 1, 2_000, 'reply to start');
    const mouthResult = t.mouth.say({ text: 'ダイヤ見つけた！', source: 'minecraft:milestone' });
    expect(mouthResult.accepted).toBe(true);
    await sleep(100);
    expect(t.sessions).toHaveLength(1); // still the reply: the mouth has not started
    expect(await mouthResult.done).toBe('spoken');
    expect(t.sessions.map(s => s.kind)).toEqual(['reply', 'mouth']);
    expect((await t.sessions[0]!.whenDone()).reason).toBe('completed'); // the reply was never cut by the mouth
    expect((await t.sessions[1]!.whenDone()).reason).toBe('completed');
    expect(t.client.said.mock.calls.some(call => (call[0] as { source: string }).source === 'mouth')).toBe(true);
  });

  it('says a mouth line when idle, with the head\'s voice, and a person talking stops it', async () => {
    const t = makeSession({ speech: { ms: () => 3_000 }, manualAudio: true });
    const result = t.mouth.say({ text: 'のんびり話す一言です。', source: 'a' });
    await waitFor(() => t.sessions.length === 1, 2_000, 'mouth line');
    await waitFor(() => t.audio.current !== null, 2_000, 'audio');
    t.receiver.speak('u2'); // a person starts talking
    expect(await result.done).toBe('interrupted');
    expect(t.sessions[0]!.isOver).toBe(true);
  });

  it('does not start a mouth line in the gap between a person finishing and their turn being queued', async () => {
    const t = makeSession({ scenarios: { こんにちは: respond([say(0, 'うん。'), finished('うん。')]) } });
    // the transcription is slow
    t.stt.mockImplementationOnce(async () => { await sleep(150); return { status: 'ok' as const, text: 'こんにちは', sttMs: 150 }; });
    t.speak('u1', 1);
    await sleep(20);
    const mouthResult = t.mouth.say({ text: '割り込みたい一言。', source: 'x' });
    await sleep(100);
    expect(t.sessions).toHaveLength(0); // waiting: an utterance is being transcribed
    await waitFor(() => t.sessions.length >= 1, 2_000, 'first playback');
    expect(t.sessions[0]!.kind).toBe('reply');
    expect(await mouthResult.done).toBe('spoken');
  });
});

describe('DcVoiceGuildSession: barge-in', () => {
  const silent = (reason: string): Scenario => ({ decision: { respond: false, filler: null }, script: [{ type: 'done', reply: '', silent: true, reason }] });

  /** She is 1.5 s into a 3 s sentence of a reply to u1 (the audio is advanced by hand). */
  async function replyUnderWay(options: Parameters<typeof makeSession>[0] = {}) {
    const t = makeSession({
      manualAudio: true,
      speech: { ms: () => 3_000 },
      ...options,
      sttTexts: { 5: 'ながい文、つづき', 6: '待って', 7: 'そっちの鉄は足りてる？', 8: 'もしもし', ...options.sttTexts },
      scenarios: {
        こんにちは: respond([say(0, 'ながい文。'), say(1, 'つづき。'), finished('ながい文。つづき。')]),
        さっきの話だけど: respond([say(0, 'うん、聞くよ。'), finished('うん、聞くよ。')]),
        待って: respond([say(0, 'うん？'), finished('うん？')]),
        'そっちの鉄は足りてる？': silent('not_to_her'),
        ...options.scenarios,
      },
    });
    t.speak('u1', 1);
    await waitFor(() => t.audio.current !== null && t.audio.current.stream.readableLength > 1_600 * 192, 3_000, 'the reply audio');
    t.audio.advance(1_500);
    await waitFor(() => t.player.speaking() !== null, 1_000, 'speaking');
    await sleep(600); // past the 0.5 s grace
    return t;
  }

  /** `u2` talks over her for about `ms` (packets arrive over time, as they do from Discord); `finish` says whether they then fall silent. */
  async function talkOver(t: Awaited<ReturnType<typeof replyUnderWay>>, tag: number, ms: number, finish = true) {
    t.receiver.speak('u2');
    for (let spent = 0; spent < ms; spent += 100) {
      t.receiver.feed('u2', 5, tag);
      await sleep(100);
    }
    if (!finish) return;
    t.receiver.quiet('u2');
    t.receiver.end('u2');
  }

  /** The biggest single change in a list of loudnesses that starts from 1. */
  const biggestStep = (gains: number[]) => gains.reduce((big, gain, at) => Math.max(big, Math.abs(gain - (at === 0 ? 1 : gains[at - 1]!))), 0);

  it('a long voice makes her quieter smoothly; words the head answers stop her while she is still speaking; the head is told what she said; the new reply comes after that', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    const order: string[] = [];
    let playbacksWhenTold = -1;
    t.client.said.mockImplementation(async () => {
      order.push('said:start');
      await sleep(250); // the head takes its time to take the record
      playbacksWhenTold = t.sessions.length;
      order.push('said:done');
      return { status: 'ok' as const };
    });
    const askedFirst = t.turn.getMockImplementation()!;
    t.turn.mockImplementation(async (request: VoiceTurnRequest) => {
      order.push(`turn:${request.sourceUserId}`);
      return askedFirst(request);
    });
    await talkOver(t, 4, 1_100, false);
    expect(biggestStep(resource.gains)).toBeLessThan(0.5); // real timers jitter, a jump would be 0.7
    expect(resource.gain).toBeLessThanOrEqual(0.3); // 0.8 s of voice: she gave way, but she is still talking
    expect(t.sessions[0]!.isOver).toBe(false);
    t.receiver.quiet('u2');
    t.receiver.end('u2'); // the utterance is over: transcribed as words that overlapped her speech, so the head is asked
    await waitFor(() => t.sessions[0]!.isOver, 2_000, 'the cut');
    const report = await t.sessions[0]!.whenDone();
    expect(report.reason).toBe('barge_in');
    expect(report.spokenText).toBe('なが');
    await waitFor(() => t.sessions.length === 2, 3_000, 'the new reply');
    await t.session.idle();
    // She was asked about u2 while she was speaking (the head decided, and that stopped her), and the head was told what she said
    // before the new reply started to play.
    expect(order).toEqual(['turn:u2', 'said:start', 'said:done']);
    expect(playbacksWhenTold).toBe(1);
    expect(t.client.said).toHaveBeenCalledTimes(1);
    expect(t.client.said.mock.calls[0]![0]).toMatchObject({ source: 'reply', interrupted: true, spokenText: 'なが' });
    expect(t.requests[1]).toMatchObject({ sourceUserId: 'u2', userMessage: 'さっきの話だけど', followsShannonTurn: true, speakingNow: true });
    expect(t.posts).toContain('name-u2: さっきの話だけど');
  });

  it('does not wait for ever for the head to be told what she said: after the longest wait the new reply goes on as it did before', async () => {
    const t = await replyUnderWay({ bargeIn: { orderWaitMs: 300 } });
    t.client.said.mockImplementation(() => new Promise(() => undefined)); // the head never takes the record
    await talkOver(t, 4, 1_100);
    await waitFor(() => t.sessions[0]!.isOver, 2_000, 'the cut');
    const cutAt = Date.now();
    await waitFor(() => t.sessions.length === 2, 3_000, 'the new reply');
    expect(Date.now() - cutAt).toBeGreaterThanOrEqual(250);
    expect(Date.now() - cutAt).toBeLessThan(1_500);
  });

  it('words that are not for her (the head decides not to answer) do not stop her: she goes back to her loudness and says it all', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    await talkOver(t, 7, 1_200);
    await waitFor(() => t.requests.length === 2, 2_000, 'the head being asked');
    await waitFor(() => resource.gain === 1 && resource.gains.length > 2, 2_000, 'loud again');
    expect(biggestStep(resource.gains)).toBeLessThan(0.5); // real timers jitter, a jump would be 0.7
    expect(t.sessions[0]!.isOver).toBe(false);
    expect(t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=not_to_her'))).toBe(true);
    t.audio.advance(10_000); // she goes on to the end of what the head said
    await sleep(60);
    t.audio.starve();
    expect((await t.sessions[0]!.whenDone()).reason).toBe('completed');
    await t.session.idle();
    expect(t.client.said).not.toHaveBeenCalled();
    expect(t.requests).toHaveLength(2);
    expect(t.sessions).toHaveLength(1); // nothing else was played
    expect(t.posts.some(post => post.includes('そっちの鉄'))).toBe(false);
  });

  it('what she did not answer is remembered as heard, for the next request', async () => {
    const t = await replyUnderWay();
    await talkOver(t, 7, 1_200);
    await waitFor(() => t.requests.length === 2, 2_000, 'the head being asked');
    await sleep(100);
    t.audio.advance(10_000);
    await sleep(60);
    t.audio.starve();
    await t.sessions[0]!.whenDone();
    await t.session.idle();
    t.speak('u1', 1);
    await waitFor(() => t.requests.length === 3, 3_000, 'the next request');
    expect(t.requests[2]!.heard).toMatchObject([{ userId: 'u2', text: 'そっちの鉄は足りてる？' }]);
    t.session.dispose();
  });

  it('a noise (the transcript is empty) over her reply makes her quieter and then loud again; she is not cut, the head is not asked', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    await talkOver(t, 9, 1_100); // tag 9 has no text: the fake STT says "empty", like a transcript of a game's sound
    await waitFor(() => resource.gain === 1 && resource.gains.length >= 2, 2_000, 'loud again');
    expect(biggestStep(resource.gains)).toBeLessThan(0.5); // real timers jitter, a jump would be 0.7
    expect(t.sessions[0]!.isOver).toBe(false);
    expect(t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=noise'))).toBe(true);
    t.audio.advance(10_000); // she goes on to the end of what the head said
    await sleep(60);
    t.audio.starve();
    const report = await t.sessions[0]!.whenDone();
    expect(report.reason).toBe('completed');
    await t.session.idle();
    expect(t.client.said).not.toHaveBeenCalled();
    expect(t.requests).toHaveLength(1);
  });

  it('a short "wait" of 0.4 s over her reply reaches the head (it is not thrown away as a blip) and stops her when the head answers', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    await talkOver(t, 6, 400);
    await waitFor(() => t.sessions[0]!.isOver, 2_000, 'the cut');
    expect(resource.gains).toEqual([]); // 0.4 s of voice never made her quieter
    expect((await t.sessions[0]!.whenDone()).reason).toBe('barge_in');
    await waitFor(() => t.requests.length === 2, 2_000, 'the head being asked');
    expect(t.requests[1]).toMatchObject({ sourceUserId: 'u2', userMessage: '待って', speakingNow: true });
    await t.session.idle();
  });

  it('a blip of 0.4 s over her reply is transcribed, comes back as noise, and costs her nothing; a blip under 0.3 s is not even transcribed', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    const before = t.stt.mock.calls.length;
    await talkOver(t, 9, 400);
    await waitFor(() => t.stt.mock.calls.length === before + 1, 1_000, 'the transcript');
    await sleep(100);
    await talkOver(t, 9, 200);
    await sleep(200);
    expect(t.stt.mock.calls.length).toBe(before + 1);
    expect(t.logs.some(line => line.includes('discard user=u2 reason=short'))).toBe(true);
    expect(resource.gains).toEqual([]);
    expect(t.sessions[0]!.isOver).toBe(false);
    expect(t.requests).toHaveLength(1);
    t.session.dispose();
  });

  it('a short utterance when she is not speaking is thrown away as before (noise would cost a transcript each)', async () => {
    const t = makeSession({ scenarios: {} });
    t.speak('u1', 6, 22); // 0.44 s
    await waitFor(() => t.logs.some(line => line.includes('discard user=u1 reason=short')), 2_000, 'the discard');
    expect(t.stt).not.toHaveBeenCalled();
    t.session.dispose();
  });

  it('a head that cannot be reached for the words over her does not cut her: they wait in the queue and the old path takes them when she is done', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    await talkOver(t, 8, 1_100); // 'もしもし': no scenario, so the fake head answers 503
    await waitFor(() => t.requests.length === 2, 2_000, 'the head being asked');
    await waitFor(() => resource.gain === 1 && resource.gains.length > 2, 2_000, 'loud again (she is not left quiet for a head that gave no decision)');
    expect(t.logs.some(line => line.includes('barge-in loud again') && line.includes('why=not_to_her'))).toBe(true);
    expect(t.sessions[0]!.isOver).toBe(false);
    expect(t.legacy).not.toHaveBeenCalled();
    t.audio.advance(10_000);
    await sleep(60);
    t.audio.starve();
    expect((await t.sessions[0]!.whenDone()).reason).toBe('completed');
    await waitFor(() => t.legacy.mock.calls.length === 1, 3_000, 'the old path');
    expect(t.legacy.mock.calls[0]![0]).toMatchObject({ userId: 'u2', text: 'もしもし' });
    expect(t.client.said).not.toHaveBeenCalled();
    await t.session.idle();
  });

  it('talking over the reply that an interjection started stops that one too: the second "wait" is asked of the head, and the first reply tells what it said before the third begins', async () => {
    const t = await replyUnderWay();
    const told: string[] = [];
    t.client.said.mockImplementation(async (input: { spokenText: string }) => { told.push(input.spokenText); return { status: 'ok' as const }; });
    await talkOver(t, 4, 1_100); // 'さっきの話だけど': the head answers, so the first reply is stopped and a second one starts
    await waitFor(() => t.sessions.length === 2, 3_000, 'the second reply');
    await waitFor(() => t.audio.current !== null && t.audio.current.stream.readableLength > 1_600 * 192, 3_000, 'the audio of the second reply');
    t.audio.advance(1_500);
    await waitFor(() => t.player.speaking() !== null, 1_000, 'the second reply speaking');
    await sleep(600); // past the first half second of it
    await talkOver(t, 6, 400); // '待って' over the second reply
    await waitFor(() => t.requests.length === 3, 3_000, 'the head being asked a second time');
    expect(t.requests[2]).toMatchObject({ sourceUserId: 'u2', userMessage: '待って', speakingNow: true });
    await waitFor(() => t.sessions[1]!.isOver, 3_000, 'the second reply cut');
    expect((await t.sessions[1]!.whenDone()).reason).toBe('barge_in');
    await waitFor(() => t.sessions.length === 3, 3_000, 'the third reply');
    expect(told).toHaveLength(2); // both cut replies told the head what they said
    await t.session.idle();
  });

  it('her own voice coming back (the words are what she is saying) does not stop her, is not answered, and she gets her loudness back', async () => {
    const t = await replyUnderWay();
    const resource = t.audio.current!;
    await talkOver(t, 5, 1_100);
    await waitFor(() => resource.gain === 1 && resource.gains.length >= 2, 2_000, 'loud again');
    expect(t.sessions[0]!.isOver).toBe(false);
    await t.session.idle();
    expect(t.requests).toHaveLength(1); // no turn for the echo
    expect(t.logs.some(line => line.includes('barge-in echo'))).toBe(true);
    t.session.dispose();
  });

  it('logs how long and how loud an utterance was when its transcript is not words, so a noise can be told from a voice later', async () => {
    const t = makeSession({ scenarios: {} });
    t.speak('u1', 9, 40);
    await waitFor(() => t.logs.some(line => line.includes('stt user=u1 status=empty')), 2_000, 'the stt line');
    expect(t.logs.find(line => line.includes('stt user=u1 status=empty'))).toMatch(/utt=800 level=-\d+/);
    t.session.dispose();
  });

  it('does not treat a quick "un" in the first half second as an interruption', async () => {
    const t = makeSession({ manualAudio: true, speech: { ms: () => 3_000 }, scenarios: { こんにちは: respond([say(0, 'ながい文。'), finished('x')]) } });
    t.speak('u1', 1);
    await waitFor(() => t.audio.current !== null && t.audio.current.stream.readableLength > 100 * 192, 3_000, 'audio');
    t.audio.advance(100);
    await waitFor(() => t.player.speaking() !== null, 1_000, 'speaking');
    t.receiver.speak('u2');
    await sleep(150);
    t.receiver.quiet('u2');
    await sleep(900);
    expect(t.sessions[0]!.isOver).toBe(false);
    t.session.dispose();
  });
});

describe('DcVoiceGuildSession: leaving the VC', () => {
  it('stops listening, stops playing, and the mouth stops asking the head', async () => {
    const t = makeSession({
      manualAudio: true,
      holdPolls: true,
      speech: { ms: () => 3_000 },
      scenarios: { こんにちは: respond([say(0, 'ながい文。'), finished('x')]) },
    });
    await waitFor(() => t.client.mouthPoll.mock.calls.length >= 1, 1_000, 'a poll');
    expect(t.mouth.polling).toBe(true);

    t.speak('u1', 1);
    await waitFor(() => t.audio.current !== null, 3_000, 'playing');
    t.session.dispose();

    expect(t.mouth.polling).toBe(false);
    expect(t.polls.signals.at(-1)!.aborted).toBe(true);
    expect(t.mouth.hasHost()).toBe(false);
    expect(t.sessions[0]!.isOver).toBe(true);
    const calls = t.client.mouthPoll.mock.calls.length;
    await sleep(1_300);
    expect(t.client.mouthPoll.mock.calls.length).toBe(calls); // no more asking
    const subscriptions = t.receiver.subscriptions.length;
    t.receiver.speak('u2'); // nothing is heard after leaving
    expect(t.receiver.subscriptions.length).toBe(subscriptions);
  });
});