import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_FILLERS, SpeechFillerStore } from '../../src/services/discord/voice/speechFillerStore.js';
import { SpeechPlayer, type PlaybackSession } from '../../src/services/discord/voice/speechPlayer.js';
import type { TurnItem } from '../../src/services/discord/voice/turnQueue.js';
import { runDcVoiceTurn, type DcVoiceTurnEnv } from '../../src/services/llm/voice/dcVoiceTurn.js';
import type { VoiceTurnLine } from '../../src/services/integration/shannonCoreVoiceClient.js';
import {
  FakeAudio, audioMs, fakeSpeech, fakeVoiceClient, sampleRuns, scriptedTurn, sleep, wavMs,
  type ScriptedLine, type SpeechPlan,
} from '../helpers/dcVoiceFakes.js';

type Impl = Parameters<typeof fakeVoiceClient>[0] extends infer P ? (P extends { turn?: infer T } ? T : never) : never;
const audios: FakeAudio[] = [];
afterEach(() => { for (const audio of audios.splice(0)) audio.dispose(); });

function sentence(index: number, text: string, voiceText?: string): VoiceTurnLine {
  return { type: 'sentence', index, text, ...(voiceText ? { voiceText } : {}) };
}
const done = (reply: string): VoiceTurnLine => ({ type: 'done', reply, threadId: 't', duplicate: false });

function setup(options: { speech?: SpeechPlan; fillers?: boolean; turn?: ReturnType<typeof scriptedTurn> | Impl; env?: Partial<DcVoiceTurnEnv> } = {}) {
  const audio = new FakeAudio().auto(2);
  audios.push(audio);
  const player = new SpeechPlayer({ port: audio.port, createResource: audio.createResource, pollMs: 2 });
  const sessions: PlaybackSession[] = [];
  const open = player.open.bind(player);
  player.open = (kind, hooks) => { const session = open(kind, hooks); sessions.push(session); return session; };
  const store = new SpeechFillerStore();
  if (options.fillers !== false) store.set([{ id: 'un', text: 'うん。', pcm: audioMs(100, 5) }]);
  const { speech, stats } = fakeSpeech(options.speech);
  const turn = typeof options.turn === 'function' ? options.turn : vi.fn(async () => options.turn as never);
  const client = fakeVoiceClient({ turn: turn as never, speech });
  /** What was shown to the game as heard (`name: text`). The turn has no way to post to a Discord text channel. */
  const posts: string[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const legacy = vi.fn(async (_item: TurnItem) => undefined);
  const voicepeakWav = vi.fn(async (_text: string) => wavMs(100));
  const now = Date.now();
  const item: TurnItem = {
    userId: '7', name: 'ライ', text: 'こんにちは', startedAt: now - 2_000, endAt: now, queuedAt: now,
    sttMs: 300, utteranceMs: 1_500, endpointMs: 610, parts: 1,
  };
  const env: DcVoiceTurnEnv = {
    conversationId: 'discord:1:2',
    voiceChannelId: '9',
    client,
    fillers: store,
    player,
    speakingNow: () => false,
    followsShannonTurn: () => false,
    participants: () => ['8'],
    heard: () => [],
    situation: () => undefined,
    voicepeakWav,
    legacy,
    showHeard: ({ name, text }) => { posts.push(`${name}: ${text}`); },
    log: (line) => logs.push(line),
    warn: (line) => warns.push(line),
    drainMs: 300,
    ...options.env,
  };
  const played = () => sampleRuns(audio.resources.flatMap(resource => resource.captured));
  return { env, item, client, stats, posts, logs, warns, legacy, voicepeakWav, sessions, audio, played, player };
}

describe('runDcVoiceTurn: through the head', () => {
  it('plays the filler at once, then every sentence in order as one stream, and shows what was heard once', async () => {
    const turn = scriptedTurn(
      { respond: true, reason: 'named', filler: { id: 'un', text: 'うん。' } },
      [sentence(0, '一文目。'), { wait: 5 }, sentence(1, '二文目。', '[softly] 二文目。'), done('一文目。二文目。')],
    );
    const t = setup({
      turn,
      // the first sentence's voice is slow and the second one's quick: the order of play must not change
      speech: { ms: () => 200, delay: text => (text === '一文目。' ? 80 : 5), value: text => (text === '一文目。' ? 1 : 2) },
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    const report = await t.sessions[0]!.whenDone();

    expect(result).toMatchObject({ responded: true, path: 'head' });
    expect(report.reason).toBe('completed');
    expect(report.spokenText).toBe('うん。一文目。二文目。');
    expect(t.played().map(([value]) => value)).toEqual([5, 1, 2]); // filler, sentence one, sentence two: no interleaving
    expect(t.stats.calls.map(call => call.text)).toEqual(['一文目。', '[softly] 二文目。']);
    expect(t.posts).toEqual(['ライ: こんにちは']); // what she heard is shown once she answers; her reply is not posted anywhere (the speech player's subtitle shows it in the game)
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatch(/^\[DcVoice\] turn id=\S+ user=7 endpointMs=610 sttMs=300 decisionMs=100 fillerStartMs=\d+ firstSentenceMs=\d+ firstAudioMs=\d+ totalMs=\d+ path=head respond=true inChars=5 outChars=8/);
    expect(t.logs[0]).not.toContain('こんにちは'); // lengths only, never the text
    const fillerStart = Number(/fillerStartMs=(\d+)/.exec(t.logs[0]!)![1]);
    const sentenceStart = Number(/firstSentenceMs=(\d+)/.exec(t.logs[0]!)![1]);
    expect(fillerStart).toBeLessThan(sentenceStart);
  });

  it('asks the head for at most 2 sentences at a time', async () => {
    const lines: ScriptedLine[] = [0, 1, 2, 3, 4].map(i => sentence(i, `文${i}。`));
    lines.push(done('x'));
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, lines), speech: { delay: () => 40, ms: () => 60 } });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.stats.calls).toHaveLength(5);
    expect(t.stats.max).toBe(2);
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('文0。文1。文2。文3。文4。');
  });

  it('names the conversation by its text channel when the body knows the name (one head titles a conversation nobody bound)', async () => {
    const silent: VoiceTurnLine = { type: 'done', reply: '', silent: true, reason: 'table_talk' };
    const t = setup({ turn: scriptedTurn({ respond: false, filler: null }, [silent]), env: { title: () => ' 雑談 ' } });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.client.turn.mock.calls[0]![0]).toMatchObject({ conversationId: 'discord:1:2', conversationTitle: '雑談' });
    const nameless = setup({ turn: scriptedTurn({ respond: false, filler: null }, [silent]) });
    await runDcVoiceTurn(nameless.env, nameless.item);
    expect(nameless.client.turn.mock.calls[0]![0]).not.toHaveProperty('conversationTitle');
  });

  it('tells the head the Minecraft name of the speaker when the body knows it, and says nothing about it otherwise', async () => {
    const silent: VoiceTurnLine = { type: 'done', reply: '', silent: true, reason: 'table_talk' };
    const known = setup({ turn: scriptedTurn({ respond: false, filler: null }, [silent]), env: { speakerMinecraftName: name => (name === 'ライ' ? 'Rai1241' : undefined) } });
    await runDcVoiceTurn(known.env, known.item);
    expect(known.client.turn.mock.calls[0]![0]).toMatchObject({ sourceDisplayName: 'ライ', speakerMinecraftName: 'Rai1241' });
    const unknown = setup({ turn: scriptedTurn({ respond: false, filler: null }, [silent]), env: { speakerMinecraftName: () => undefined } });
    await runDcVoiceTurn(unknown.env, unknown.item);
    expect(unknown.client.turn.mock.calls[0]![0]).not.toHaveProperty('speakerMinecraftName');
    const without = setup({ turn: scriptedTurn({ respond: false, filler: null }, [silent]) });
    await runDcVoiceTurn(without.env, without.item);
    expect(without.client.turn.mock.calls[0]![0]).not.toHaveProperty('speakerMinecraftName');
  });

  it('does not play a filler it has no audio for', async () => {
    const t = setup({ fillers: false, turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'はい。'), done('はい。')]) });
    await runDcVoiceTurn(t.env, t.item);
    expect((await t.sessions[0]!.whenDone()).segments.map(s => s.kind)).toEqual(['sentence']);
    expect(t.logs[0]).toContain('fillerStartMs=-');
  });

  it('says nothing when the head decides not to respond (the utterance becomes "heard")', async () => {
    const t = setup({ turn: scriptedTurn({ respond: false, reason: 'table_talk', filler: null }, [{ type: 'done', reply: '', silent: true, reason: 'table_talk' }]) });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: false, path: 'head' });
    expect(t.sessions).toHaveLength(0);
    expect(t.stats.calls).toHaveLength(0);
    expect(t.posts).toEqual([]);
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.logs[0]).toContain('respond=false');
  });

  it('says only the sentence that VOICEPEAK has to, when one voice request fails', async () => {
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, '正常。'), sentence(1, '失敗。'), sentence(2, 'また正常。'), done('x')]),
      speech: { fail: text => text === '失敗。', value: () => 1, ms: () => 100 },
    });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.voicepeakWav).toHaveBeenCalledTimes(1);
    expect(t.voicepeakWav).toHaveBeenCalledWith('失敗。');
    expect(t.played().map(([value]) => value)).toEqual([1, 7, 1]); // 7 = the VOICEPEAK wav
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('正常。失敗。また正常。');
  });

  it('after an error line it stops quietly and does not repeat anything through the old path', async () => {
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, '言えた分。'), { type: 'error', status: 502, error: 'MODEL_UNAVAILABLE' }, sentence(1, '出ない。')]),
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result.responded).toBe(true);
    expect(t.legacy).not.toHaveBeenCalled();
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。言えた分。');
    expect(t.posts).toEqual(['ライ: こんにちは']); // what was heard stays shown when the reply breaks off
    expect(t.logs[0]).toContain('note=error:MODEL_UNAVAILABLE');
  });

  it('an error right after the decision leaves just the filler, and still no old path', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [{ type: 'error', status: 502, error: 'MODEL_UNAVAILABLE' }]) });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: true, path: 'filler_only' });
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.logs[0]).toContain('path=filler_only');
  });
});

describe('runDcVoiceTurn: falling back to the old path', () => {
  it.each([
    ['the decision did not come in time', { status: 'unavailable', reason: 'timeout' }],
    ['the head answered with an HTTP error', { status: 'unavailable', reason: 'http', httpStatus: 503 }],
    ['the connection failed', { status: 'unavailable', reason: 'network' }],
    ['the first line was not a decision', { status: 'unavailable', reason: 'protocol' }],
  ])('hands the utterance to invokeGraph -> VOICEPEAK when %s', async (_name, outcome) => {
    const t = setup({ turn: outcome as never });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: true, path: 'legacy' });
    expect(t.legacy).toHaveBeenCalledTimes(1);
    expect(t.legacy.mock.calls[0]![0]).toMatchObject({ userId: '7', text: 'こんにちは' });
    expect(t.sessions).toHaveLength(0);
    expect(t.posts).toEqual(['ライ: こんにちは']); // the old path always answers: what was heard is shown as it takes over
    expect(t.logs[0]).toMatch(/path=legacy respond=true/);
  });

  it('stays silent (no old path) when the head rate-limits', async () => {
    const t = setup({ turn: { status: 'rate_limited' } as never });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: false });
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.posts).toEqual([]);
    expect(t.logs[0]).toContain('note=rate_limited');
  });

  it('does nothing when the turn was aborted from our side (the VC was left)', async () => {
    const t = setup({ turn: { status: 'unavailable', reason: 'aborted' } as never });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.posts).toEqual([]);
  });

  it('passes the decision timeout on to the client (4 s by default is the client\'s; tests may shorten it)', async () => {
    const t = setup({ turn: { status: 'unavailable', reason: 'timeout' } as never, env: { decisionTimeoutMs: 1234 } });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.client.turn.mock.calls[0]![1]).toMatchObject({ decisionTimeoutMs: 1234 });
  });
});

describe('runDcVoiceTurn: what is sent to the head', () => {
  it('sends who is here, what was heard, the situation, and whether Shannon was just speaking', async () => {
    const t = setup({
      turn: { status: 'unavailable', reason: 'http' } as never,
      env: {
        participants: () => ['8', '9'],
        heard: (exclude) => [{ userId: '8', name: 'ミキ', text: '寒いね', at: Date.parse('2026-10-20T10:00:00Z') }].filter(entry => entry.userId !== exclude),
        situation: () => '洞窟を下りている',
        speakingNow: () => true,
        followsShannonTurn: () => true,
      },
    });
    await runDcVoiceTurn(t.env, t.item);
    const sent = t.client.turn.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(sent).toMatchObject({
      conversationId: 'discord:1:2',
      voiceChannelId: '9',
      sourceUserId: '7',
      sourceDisplayName: 'ライ',
      userMessage: 'こんにちは',
      participants: ['8', '9', '7'], // the speaker is always included
      heard: [{ userId: '8', name: 'ミキ', text: '寒いね', at: '2026-10-20T10:00:00.000Z' }],
      situation: '洞窟を下りている',
      followsShannonTurn: true,
      speakingNow: true,
      sttMs: 300,
      utteranceMs: 1500,
    });
    expect(sent.observedAt).toBe(new Date(t.item.endAt).toISOString());
    expect(typeof sent.requestId).toBe('string');
  });
});

describe('runDcVoiceTurn: being cut off', () => {
  it('stops at once, drops the rest, and tells the head what was really said', async () => {
    const turn = scriptedTurn(
      { respond: true, filler: { id: 'un', text: 'うん。' } },
      [sentence(0, 'あいうえおかきくけこ。'), sentence(1, 'まだ言ってない。'), { wait: 60 }, sentence(2, 'これも言わない。'), done('あいうえおかきくけこ。まだ言ってない。これも言わない。')],
    );
    const t = setup({ turn, speech: { ms: () => 2_000, value: () => 1 } });
    const running = runDcVoiceTurn(t.env, t.item);

    // wait until the first sentence has started playing, then cut in
    for (let i = 0; i < 200 && !t.sessions[0]?.startedAt; i += 1) await sleep(5);
    for (let i = 0; i < 400; i += 1) {
      if (t.audio.resources.reduce((sum, resource) => sum + resource.consumedBytes, 0) > 100 * 192 + 600 * 192) break;
      await sleep(2);
    }
    const stopStartedAt = Date.now();
    const report = t.player.stop('barge_in')!;
    const result = await running;

    expect(Date.now() - stopStartedAt).toBeLessThan(100); // the turn lets go immediately
    expect(report.reason).toBe('barge_in');
    expect(result.responded).toBe(true);
    await result.settled;
    expect(t.client.said).toHaveBeenCalledTimes(1);
    const said = t.client.said.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(said).toMatchObject({ conversationId: 'discord:1:2', source: 'reply', interrupted: true });
    expect(said.spokenText).toBe(report.spokenText);
    expect(String(said.spokenText).startsWith('うん。')).toBe(true);
    expect(String(said.spokenText).length).toBeLessThan('うん。あいうえおかきくけこ。'.length);
    // the full intended reply travels with it, including sentences that arrived after the cut
    expect(said.text).toBe('あいうえおかきくけこ。まだ言ってない。これも言わない。');
    expect(t.posts).toEqual(['ライ: こんにちは']); // a reply cut off is not posted either
    expect(t.logs[0]).toContain('note=interrupted:barge_in');
    expect(t.legacy).not.toHaveBeenCalled();
  });
});

describe('runDcVoiceTurn: backchannel before the decision (one person alone in the VC)', () => {
  const longText = 'ちょっと相談したいことがあるんだけど';

  it('starts the filler without waiting for the decision, tells the head which one, and does not play it twice', async () => {
    let playingBeforeDecision = false;
    let ref: ReturnType<typeof setup> | null = null;
    const turn = vi.fn(async () => {
      await sleep(250); // a slow head
      playingBeforeDecision = Boolean(ref!.sessions[0]?.startedAt);
      return scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]);
    });
    const t = setup({ turn: turn as never, env: { participants: () => [] } });
    ref = t;
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect(playingBeforeDecision).toBe(true);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBe('un');
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。いいよ。'); // once
    expect(t.played().map(([value]) => value).filter(value => value === 5)).toHaveLength(1);
  });

  it.each([
    ['a short message', 'うん、そう'],
    ['an urgent word', 'ちょっと止まって、そこ危ないから'],
    ['an apology', 'さっきは本当にごめんなさいでした'],
    ['thanks', 'いつも手伝ってくれてありがとうね'],
  ])('does not for %s', async (_name, text) => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'はい。'), done('はい。')]), env: { participants: () => [] } });
    t.item.text = text;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('はい。');
  });

  it('plays no filler at all with the fillers off (SHANNON_DC_VOICE_FILLER, owner 2026-10-21), even alone and even if the head names one', async () => {
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]),
      env: { participants: () => [], fillers: NO_FILLERS },
    });
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('いいよ。');
  });

  it('does not when other people are in the VC (the decision decides)', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'はい。'), done('はい。')]), env: { participants: () => ['8'] } });
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
  });

  it('lets the filler finish before the old path takes over when the head turns out to be down', async () => {
    const t = setup({ turn: { status: 'unavailable', reason: 'timeout' } as never, env: { participants: () => [] } });
    t.item.text = longText;
    let fillerOverWhenLegacyStarted = false;
    t.legacy.mockImplementation(async () => { fillerOverWhenLegacyStarted = t.sessions[0]!.isOver; });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result.path).toBe('legacy');
    expect(fillerOverWhenLegacyStarted).toBe(true);
  });
});
describe('runDcVoiceTurn: an interjection (words over a reply that is still being spoken)', () => {
  const longText = 'ちょっと相談したいことがあるんだけど';

  it('does not start anything before the head has decided (no early backchannel, even alone and with a long message), then stops her before it plays', async () => {
    const events: string[] = [];
    let ref: ReturnType<typeof setup> | null = null;
    const turn = vi.fn(async () => {
      await sleep(80);
      events.push(`decision (sessions: ${ref!.sessions.length})`);
      return scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]);
    });
    const t = setup({
      turn: turn as never,
      env: {
        participants: () => [],
        interjection: { decided: async (respond) => { events.push(`decided:${respond} (sessions: ${ref!.sessions.length})`); await sleep(40); events.push('decided:over'); } },
      },
    });
    ref = t;
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect(events).toEqual(['decision (sessions: 0)', 'decided:true (sessions: 0)', 'decided:over']);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
    expect(t.sessions).toHaveLength(1); // opened only after `decided` was over
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。いいよ。');
    expect(t.posts[0]).toBe('ライ: ' + longText);
  });

  it('a decision not to answer tells the hook so, plays nothing and posts nothing', async () => {
    const decided: boolean[] = [];
    const silent: VoiceTurnLine = { type: 'done', reply: '', silent: true, reason: 'not_to_her' };
    const t = setup({
      turn: scriptedTurn({ respond: false, filler: null }, [silent]),
      env: { participants: () => [], interjection: { decided: (respond) => { decided.push(respond); } } },
    });
    t.item.text = longText;
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(decided).toEqual([false]);
    expect(result.responded).toBe(false);
    expect(t.sessions).toHaveLength(0);
    expect(t.posts).toEqual([]);
  });

  it('a head that cannot be reached is not the old path: nothing is said or posted, and the caller is told to queue it', async () => {
    const decided: boolean[] = [];
    const t = setup({
      turn: { status: 'unavailable', reason: 'timeout' } as never,
      env: { interjection: { decided: (respond) => { decided.push(respond); } } },
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: false, undecided: true });
    expect(decided).toEqual([]);
    expect(t.legacy).not.toHaveBeenCalled();
    expect(t.posts).toEqual([]);
    expect(t.sessions).toHaveLength(0);
  });
});

describe('runDcVoiceTurn: after she was cut off by a person, the head is told sooner', () => {
  async function cutOff(env: Partial<DcVoiceTurnEnv>, reason: 'barge_in' | 'manual') {
    const turn = scriptedTurn(
      { respond: true, filler: null },
      [sentence(0, 'あいうえおかきくけこ。'), { wait: 1_500 }, sentence(1, 'おそい文。'), done('x')],
    );
    const t = setup({ turn, speech: { ms: () => 2_000, value: () => 1 }, env: { ...env } });
    const running = runDcVoiceTurn(t.env, t.item);
    for (let i = 0; i < 200 && !t.sessions[0]?.startedAt; i += 1) await sleep(5);
    await sleep(100);
    t.player.stop(reason);
    const result = await running;
    const stoppedAt = Date.now();
    await result.settled;
    return { told: Date.now() - stoppedAt, said: t.client.said.mock.calls.length };
  }

  it('reads the head\'s remaining lines for the short time a waiting turn can afford (default 1 s, never more than drainMs), not the whole drain', async () => {
    const afterBarge = await cutOff({ drainMs: 5_000, drainAfterBargeMs: 150 }, 'barge_in');
    expect(afterBarge.said).toBe(1);
    expect(afterBarge.told).toBeLessThan(600);
    const otherStop = await cutOff({ drainMs: 700, drainAfterBargeMs: 150 }, 'manual');
    expect(otherStop.told).toBeGreaterThanOrEqual(600); // any other way of being stopped keeps the whole drain
    const capped = await cutOff({ drainMs: 100, drainAfterBargeMs: 5_000 }, 'barge_in');
    expect(capped.told).toBeLessThan(500);
  });
});

describe('runDcVoiceTurn: how she speaks', () => {
  const lines = (...more: VoiceTurnLine[]): ScriptedLine[] => [sentence(0, '一文目。'), sentence(1, '二文目。'), ...more, done('一文目。二文目。')];

  it('tells the head how she speaks now with the request', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, lines()), env: { speech: () => ({ mode: 'needed', rate: 'high' }) } });
    await runDcVoiceTurn(t.env, t.item);
    expect(t.client.turn.mock.calls[0]![0]).toMatchObject({ speechMode: 'needed', speechRate: 'high' });
    const plain = setup({ turn: scriptedTurn({ respond: true, filler: null }, lines()) }); // a body that does not say: the request does not either
    await runDcVoiceTurn(plain.env, plain.item);
    expect(plain.client.turn.mock.calls[0]![0]).not.toHaveProperty('speechMode');
  });

  it('silent: nothing is voiced or played (no filler either), and each sentence is written in the game chat in order', async () => {
    const written: string[] = [];
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, lines()),
      env: { speech: () => ({ mode: 'silent', rate: 'normal' }), gameLine: async (text) => { written.push(text); return true; } },
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ responded: true, path: 'head' });
    expect(written).toEqual(['一文目。', '二文目。']);
    expect(t.sessions).toHaveLength(0); // no playback was even opened
    expect(t.stats.calls).toHaveLength(0); // nothing was synthesized
    expect(t.voicepeakWav).not.toHaveBeenCalled();
    expect(t.posts).toEqual(['ライ: こんにちは']); // what she heard is still shown
    expect(t.logs[0]).toMatch(/outChars=8/);
  });

  it('silent: a head that cannot be reached does not send the utterance to the old path (it only speaks)', async () => {
    const t = setup({
      turn: (async () => ({ status: 'unavailable', reason: 'network' })) as never,
      env: { speech: () => ({ mode: 'silent', rate: 'normal' }), gameLine: async () => true },
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result).toMatchObject({ path: 'legacy' });
    expect(t.legacy).not.toHaveBeenCalled();
    const chatty = setup({ turn: (async () => ({ status: 'unavailable', reason: 'network' })) as never });
    await runDcVoiceTurn(chatty.env, chatty.item);
    expect(chatty.legacy).toHaveBeenCalledTimes(1);
  });

  it('a speech line from the owner is applied after her own words are over, never before (she says "OK" aloud, then is quiet)', async () => {
    const order: string[] = [];
    let over = false;
    let hooked = false;
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: null }, lines({ type: 'speech', mode: 'silent' })),
      speech: { ms: () => { if (!hooked) { hooked = true; void t.sessions[0]!.whenDone().then(() => { over = true; }); } return 200; } },
      env: {
        speakerIsOwner: () => true,
        setSpeech: (change, by) => { order.push(`set ${JSON.stringify(change)} by ${by} over=${over}`); },
      },
    });
    const result = await runDcVoiceTurn(t.env, t.item);
    const report = await t.sessions[0]!.whenDone();
    expect(result.responded).toBe(true);
    expect(report.reason).toBe('completed');
    expect(report.spokenText).toBe('一文目。二文目。'); // all of it was said
    expect(order).toEqual(['set {"mode":"silent"} by 7 over=true']);
  });

  it('a speech line from anybody but the owner is dropped (the body checks again whatever the head says)', async () => {
    const set = vi.fn();
    const guest = setup({
      turn: scriptedTurn({ respond: true, filler: null }, lines({ type: 'speech', mode: 'silent', rate: 'low' })),
      env: { speakerIsOwner: () => false, setSpeech: set },
    });
    await runDcVoiceTurn(guest.env, guest.item);
    const unknown = setup({
      turn: scriptedTurn({ respond: true, filler: null }, lines({ type: 'speech', mode: 'needed' })),
      env: { setSpeech: set }, // no way to tell who it is: not the owner
    });
    await runDcVoiceTurn(unknown.env, unknown.item);
    expect(set).not.toHaveBeenCalled();
    expect(guest.warns.some(line => line.includes('not the owner'))).toBe(true);
  });

  it('silent also applies a speech line from the owner (so she can be called back)', async () => {
    const set = vi.fn();
    const t = setup({
      turn: scriptedTurn({ respond: true, filler: null }, lines({ type: 'speech', mode: 'chatty' })),
      env: { speech: () => ({ mode: 'silent', rate: 'normal' }), gameLine: async () => true, speakerIsOwner: () => true, setSpeech: set },
    });
    await runDcVoiceTurn(t.env, t.item);
    expect(set).toHaveBeenCalledWith({ mode: 'chatty' }, '7');
  });
});

describe('runDcVoiceTurn: where the speaker stands, whether she is in the call, and being asked into the call', () => {
  const quiet: VoiceTurnLine = { type: 'done', reply: '', silent: true, reason: 'table_talk' };
  const asked = () => scriptedTurn({ respond: true, filler: null }, [sentence(0, 'いくね。'), { type: 'call', action: 'join' } as VoiceTurnLine, done('いくね。')]);

  it('tells the head the place of the speaker and whether she is in the call, and says nothing of what the body does not know', async () => {
    const known = setup({ turn: scriptedTurn({ respond: false, filler: null }, [quiet]),
      env: { speakerPosition: (name, userId) => (name === 'Rai1241' && userId === '7' ? { x: 10, y: 64, z: -3, dimension: 'overworld' } : undefined),
        speakerMinecraftName: () => 'Rai1241', inCall: () => false } });
    await runDcVoiceTurn(known.env, known.item);
    expect(known.client.turn.mock.calls[0]![0]).toMatchObject({ speakerPosition: { x: 10, y: 64, z: -3, dimension: 'overworld' }, inCall: false });
    const inCall = setup({ turn: scriptedTurn({ respond: false, filler: null }, [quiet]), env: { inCall: () => true, speakerPosition: () => undefined } });
    await runDcVoiceTurn(inCall.env, inCall.item);
    expect(inCall.client.turn.mock.calls[0]![0]).toMatchObject({ inCall: true });
    expect(inCall.client.turn.mock.calls[0]![0]).not.toHaveProperty('speakerPosition');
    const without = setup({ turn: scriptedTurn({ respond: false, filler: null }, [quiet]) });
    await runDcVoiceTurn(without.env, without.item);
    expect(without.client.turn.mock.calls[0]![0]).not.toHaveProperty('inCall');
    expect(without.client.turn.mock.calls[0]![0]).not.toHaveProperty('speakerPosition');
  });

  it('comes into the call for whoever asked, once her own words are over and not before', async () => {
    const order: string[] = [];
    let over = false;
    let hooked = false;
    const joined = vi.fn((userId: string) => { order.push(`join ${userId} over=${over}`); });
    const t = setup({
      turn: asked(),
      speech: { ms: () => { if (!hooked) { hooked = true; void t.sessions[0]!.whenDone().then(() => { over = true; }); } return 200; } },
      env: { joinCall: joined, speakerIsOwner: () => false },
    });
    await runDcVoiceTurn(t.env, t.item);
    await t.sessions[0]!.whenDone();
    expect(order).toEqual(['join 7 over=true']); // a guest's ask is carried out the same way
  });

  it('comes too when she is silent (the reply is written), and not at all without the line of the head', async () => {
    const silent = vi.fn();
    const quietAsk = setup({ turn: asked(), env: { speech: () => ({ mode: 'silent', rate: 'normal' }), gameLine: async () => true, joinCall: silent } });
    await runDcVoiceTurn(quietAsk.env, quietAsk.item);
    expect(silent).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    const plain = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'はい。'), done('はい。')]), env: { joinCall: none } });
    await runDcVoiceTurn(plain.env, plain.item);
    expect(none).not.toHaveBeenCalled();
  });

  it('a failure to come is logged, not thrown into the turn', async () => {
    const t = setup({ turn: asked(), env: { joinCall: async () => { throw new Error('no channel'); } } });
    const result = await runDcVoiceTurn(t.env, t.item);
    expect(result.responded).toBe(true);
    await sleep(10);
    expect(t.warns.some(line => line.includes('joinCall failed: no channel'))).toBe(true);
  });
});

describe('runDcVoiceTurn: a short sound before the decision (only with the recorded sounds on)', () => {
  const longText = 'ちょっと相談したいことがあるんだけど';

  it('is played for words meant for her even with others in the call when the recorded sounds are on', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => ['8'], soloFillers: true } });
    t.item.text = longText;
    t.item.directed = true;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBe('un');
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。いいよ。');
  });

  it('is not played, even with the talk key held, when the recorded sounds are off', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => ['8'], soloFillers: false } });
    t.item.text = longText;
    t.item.directed = true;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('いいよ。');
  });

  it('is not played, even with the talk key held, when the head names one and the recorded sounds are off', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => ['8'], soloFillers: false } });
    t.item.text = 'うん';
    t.item.directed = true;
    await runDcVoiceTurn(t.env, t.item);
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('いいよ。');
  });

  it('is played when the head names one, with the talk key held and the recorded sounds on', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => ['8'], soloFillers: true } });
    t.item.text = 'うん';
    t.item.directed = true;
    await runDcVoiceTurn(t.env, t.item);
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('うん。いいよ。');
  });

  it('is not played, for one alone, when the recorded sounds are off and the words were not said with the key', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: { id: 'un', text: 'うん。' } }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => [], soloFillers: false } });
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBeUndefined();
    expect((await t.sessions[0]!.whenDone()).spokenText).toBe('いいよ。'); // the sound the head names is held back too
  });

  it('is still played for one alone when the recorded sounds are on (as before)', async () => {
    const t = setup({ turn: scriptedTurn({ respond: true, filler: null }, [sentence(0, 'いいよ。'), done('いいよ。')]), env: { participants: () => [] } });
    t.item.text = longText;
    await runDcVoiceTurn(t.env, t.item);
    expect((t.client.turn.mock.calls[0]![0] as { fillerId?: string }).fillerId).toBe('un');
  });
});
