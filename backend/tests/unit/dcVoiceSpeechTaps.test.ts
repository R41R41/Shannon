import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createGameSubtitle } from '../../src/services/discord/voice/gameSubtitle.js';
import { pcm48kStereoTo24kMono, createSpeechRecorder, recordingStamp } from '../../src/services/discord/voice/speechRecorder.js';
import {
  SpeechPlayer, type PlayerPort, type ResourceLike, type SessionAudio,
} from '../../src/services/discord/voice/speechPlayer.js';
import { converseVoiceBody } from '../../src/services/integration/shannonCoreVoiceClient.js';
import { isOwnerMinecraftName, minecraftNameOf } from '../../src/services/discord/voice/VoiceManager.js';

class Resource implements ResourceLike {
  playbackDuration = 0;
  consumed = 0;
  constructor(readonly stream: PassThrough) {}
  consume(ms: number) {
    const want = Math.min(ms * 192, this.stream.readableLength);
    if (want > 0) this.stream.read(want);
    this.consumed += want;
    this.playbackDuration = Math.floor(this.consumed / 3840) * 20;
  }
}

function rig(taps: Record<string, unknown> = {}) {
  const listeners = new Set<(status: string) => void>();
  let current: Resource | null = null;
  const emit = (status: string) => { for (const listener of [...listeners]) listener(status); };
  const port: PlayerPort = {
    play: (resource) => { current = resource as Resource; emit('playing'); },
    stop: () => { current = null; emit('idle'); },
    onStateChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    onError: () => () => undefined,
  };
  let clock = 5_000;
  const player = new SpeechPlayer({
    port, createResource: (stream: Readable) => new Resource(stream as PassThrough), now: () => clock, pollMs: 5, ...taps,
  });
  return {
    player,
    advance: (ms: number) => { clock += ms; current?.consume(ms); },
    finish: () => {
      const resource = current;
      if (!resource) return;
      resource.consume(1e9);
      if (resource.stream.writableEnded && resource.stream.readableLength === 0) { current = null; emit('idle'); }
    },
  };
}

/** n ms of 24 kHz mono audio (48 bytes per ms), a constant sample value. */
const audioMs = (ms: number, value = 1000) => {
  const out = Buffer.alloc(ms * 48);
  for (let i = 0; i < out.length; i += 2) out.writeInt16LE(value, i);
  return out;
};

describe('the speech player taps', () => {
  it('reports every sentence start once, with its words, for every kind of session', async () => {
    const seen: Array<[string, string, string]> = [];
    const t = rig({ onSegment: (kind: string, start: { kind: string; text: string }) => seen.push([kind, start.kind, start.text]) });
    const reply = t.player.open('reply');
    const filler = reply.addSegment('うん。', 'filler');
    filler.writeMono24k(audioMs(100)); filler.end();
    const s1 = reply.addSegment('一つ目だよ。', 'sentence');
    s1.writeMono24k(audioMs(100)); s1.end();
    reply.finish();
    t.advance(120);
    t.advance(120);
    t.finish();
    await reply.whenDone();
    const line = t.player.open('mouth');
    const w = line.addSegment('独り言だよ。', 'line');
    w.writeMono24k(audioMs(100)); w.end();
    line.finish();
    t.advance(60);
    t.finish();
    await line.whenDone();
    expect(seen).toEqual([
      ['reply', 'filler', 'うん。'],
      ['reply', 'sentence', '一つ目だよ。'],
      ['mouth', 'line', '独り言だよ。'],
    ]);
  });

  it('hands over only the played part of a cut session, and the whole of a finished one', async () => {
    const ended: SessionAudio[] = [];
    const t = rig({ onSessionEnd: (audio: SessionAudio) => ended.push(audio) });
    const full = t.player.open('reply');
    const a = full.addSegment('全部。', 'sentence');
    a.writeMono24k(audioMs(200)); a.end();
    full.finish();
    t.advance(30);
    t.finish();
    await full.whenDone();
    expect(ended).toHaveLength(1);
    expect(ended[0]!.reason).toBe('completed');
    expect(ended[0]!.pcm.length).toBe(200 * 192);

    const cut = t.player.open('reply');
    const b = cut.addSegment('途中まで。', 'sentence');
    b.writeMono24k(audioMs(1000)); // not ended: more would come
    t.advance(30);
    await new Promise(resolve => setTimeout(resolve, 15)); // the player notices the start on its own timer
    t.advance(300);
    cut.stop('barge_in');
    await cut.whenDone();
    expect(ended).toHaveLength(2);
    expect(ended[1]!.reason).toBe('barge_in');
    expect(ended[1]!.pcm.length).toBeGreaterThan(0);
    expect(ended[1]!.pcm.length).toBeLessThan(1000 * 192);
    expect(ended[1]!.pcm.length % 4).toBe(0);
  });

  it('a throwing tap does not break playback', async () => {
    const t = rig({ onSegment: () => { throw new Error('x'); }, onSessionEnd: () => { throw new Error('y'); } });
    const session = t.player.open('reply');
    const w = session.addSegment('文。', 'sentence');
    w.writeMono24k(audioMs(100)); w.end();
    session.finish();
    t.advance(30);
    t.finish();
    expect((await session.whenDone()).reason).toBe('completed');
  });
});

describe('the voice-only recording', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const fresh = () => { const dir = path.join(mkdtempSync(path.join(tmpdir(), 'dcrec-')), 'voice'); dirs.push(path.dirname(dir)); return dir; };
  const audio = (overrides: Partial<SessionAudio> = {}): SessionAudio => {
    const pcm = Buffer.alloc(48_000 * 4); // one second, 48 kHz stereo
    for (let i = 0; i < 48_000; i += 1) { pcm.writeInt16LE(3000, i * 4); pcm.writeInt16LE(1000, i * 4 + 2); }
    return { kind: 'reply', reason: 'completed', startedAt: Date.UTC(2026, 0, 15, 5, 12, 33, 412), endedAt: Date.UTC(2026, 0, 15, 5, 12, 34, 412), playedMs: 1000, spokenText: 'やあ', pcm, ...overrides };
  };

  it('writes nothing without a folder', () => {
    expect(createSpeechRecorder(null)).toBeNull();
    expect(createSpeechRecorder({ dir: '', maxBytes: 1 })).toBeNull();
  });

  it('writes one 24 kHz mono WAV per session, named by its UTC start, plus an index line', async () => {
    const dir = fresh();
    const recorder = createSpeechRecorder({ dir, maxBytes: 10_000_000 })!;
    recorder.handle(audio());
    recorder.handle(audio({ kind: 'mouth', startedAt: Date.UTC(2026, 0, 15, 5, 13, 0, 5), spokenText: '独り言' }));
    await recorder.idle();
    const files = readdirSync(dir).sort();
    expect(files).toEqual([
      'index.jsonl',
      'shannon-voice_2026-01-15T05-12-33.412Z_reply.wav',
      'shannon-voice_2026-01-15T05-13-00.005Z_mouth.wav',
    ]);
    const wav = readFileSync(path.join(dir, files[1]!));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.length).toBe(44 + 24_000 * 2); // one second at 24 kHz mono: 48 KB
    expect(wav.readInt16LE(44)).toBe(2000); // (3000 + 1000) / 2
    const lines = readFileSync(path.join(dir, 'index.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ kind: 'reply', startedAt: '2026-01-15T05:12:33.412Z', text: 'やあ', reason: 'completed' });
  });

  it('stops writing once the folder is full, and says so once', async () => {
    const dir = fresh();
    const logs: string[] = [];
    const recorder = createSpeechRecorder({ dir, maxBytes: 60_000, log: line => logs.push(line) })!;
    recorder.handle(audio());
    recorder.handle(audio({ startedAt: 1 }));
    recorder.handle(audio({ startedAt: 2 }));
    await recorder.idle();
    expect(readdirSync(dir).filter(name => name.endsWith('.wav'))).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });

  it('a write that fails is logged and the next one still goes', async () => {
    const dir = fresh();
    const logs: string[] = [];
    let fail = true;
    const real = (await import('node:fs')).promises;
    const recorder = createSpeechRecorder({
      dir, maxBytes: 10_000_000, log: line => logs.push(line),
      fs: { ...real, writeFile: ((...args: Parameters<typeof real.writeFile>) => {
        if (fail) { fail = false; return Promise.reject(new Error('disk')); }
        return real.writeFile(...args);
      }) as typeof real.writeFile },
    })!;
    recorder.handle(audio({ startedAt: 10 }));
    recorder.handle(audio({ startedAt: 20 }));
    await recorder.idle();
    expect(logs[0]).toContain('disk');
    expect(readdirSync(dir).filter(name => name.endsWith('.wav'))).toHaveLength(1);
  });

  it('downmixes by averaging and names files so that they sort by time', () => {
    const pcm = Buffer.alloc(16);
    [100, 300, 200, 400, -100, -300, 0, 0].forEach((value, index) => pcm.writeInt16LE(value, index * 2));
    const mono = pcm48kStereoTo24kMono(pcm);
    expect(mono.length).toBe(4);
    expect([mono.readInt16LE(0), mono.readInt16LE(2)]).toEqual([250, -100]);
    expect(recordingStamp(Date.UTC(2026, 0, 2, 3, 4, 5, 6))).toBe('2026-01-02T03-04-05.006Z');
    expect(recordingStamp(1) < recordingStamp(2_000_000_000_000)).toBe(true);
  });
});

describe('the game subtitle', () => {
  const sent: Array<{ url: string; message: string }> = [];
  const fetcher = ((url: string, init: { body: string }) => {
    sent.push({ url, message: JSON.parse(init.body).message });
    return Promise.resolve(new Response('{}'));
  }) as unknown as typeof fetch;

  it('posts each spoken sentence to /bot_chat once, and never a filler or a backchannel', () => {
    sent.length = 0;
    let clock = 0;
    const subtitle = createGameSubtitle({ baseUrl: () => 'http://127.0.0.1:8081', fetcher, now: () => clock });
    subtitle('reply', { index: 0, kind: 'filler', text: 'うん。', at: 0 });
    subtitle('backchannel', { index: 0, kind: 'sentence', text: 'うん', at: 0 });
    subtitle('reply', { index: 1, kind: 'sentence', text: 'いいね！作ろう！', at: 0 });
    subtitle('mouth', { index: 0, kind: 'line', text: '鉄が要るかも。', at: 0 });
    expect(sent).toEqual([
      { url: 'http://127.0.0.1:8081/bot_chat', message: 'いいね！作ろう！' },
      { url: 'http://127.0.0.1:8081/bot_chat', message: '鉄が要るかも。' },
    ]);
  });

  it('shows the same words twice within a few seconds once, and again after that', () => {
    sent.length = 0;
    let clock = 0;
    const subtitle = createGameSubtitle({ baseUrl: () => 'http://x', fetcher, now: () => clock });
    const start = { index: 0, kind: 'sentence' as const, text: 'できた！', at: 0 };
    subtitle('reply', start);
    clock += 2_000;
    subtitle('mouth', start);
    clock += 4_000;
    subtitle('reply', start);
    expect(sent).toHaveLength(2);
  });

  it('does nothing with no mod address, and never throws when the mod is down', async () => {
    sent.length = 0;
    createGameSubtitle({ baseUrl: () => '', fetcher })('reply', { index: 0, kind: 'sentence', text: 'a', at: 0 });
    expect(sent).toHaveLength(0);
    const down = (() => Promise.reject(new Error('refused'))) as unknown as typeof fetch;
    expect(() => createGameSubtitle({ baseUrl: () => 'http://x', fetcher: down })('reply', { index: 0, kind: 'sentence', text: 'a', at: 0 })).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 5));
  });
});

describe('the speaker minecraft name', () => {
  const request = { requestId: 'r1', conversationId: 'discord:1:2', voiceChannelId: '9', sourceUserId: '7', sourceDisplayName: 'ライ', userMessage: 'こんにちは', observedAt: '2026-01-15T00:00:00.000Z', participants: ['7'], heard: [], followsShannonTurn: false, speakingNow: false };
  it('rides in the one-head body under who, and only when known', () => {
    expect(converseVoiceBody({ ...request, speakerMinecraftName: 'Rai1241' }).who).toEqual({ userId: '7', displayName: 'ライ', speakerMinecraftName: 'Rai1241' });
    expect(converseVoiceBody(request).who).toEqual({ userId: '7', displayName: 'ライ' });
  });
  const table = { 'ライ': 'Rai1241', 'ryo07010': 'Rai1241', 'ヤミー': 'yummy34' };
  it('takes the owner by the mod own Minecraft name, not by a Discord name, and nobody when the table has no owner', () => {
    expect(isOwnerMinecraftName('Rai1241', 'ライ', table)).toBe(true);
    expect(isOwnerMinecraftName(' rai1241 ', 'ライ', table)).toBe(true);
    expect(isOwnerMinecraftName('yummy34', 'ライ', table)).toBe(false);
    expect(isOwnerMinecraftName('ライ', 'ライ', table)).toBe(false);
    expect(isOwnerMinecraftName(undefined, 'ライ', table)).toBe(false);
    expect(isOwnerMinecraftName('Rai1241', 'ライ', {})).toBe(false);
  });
  it('is the table entry for a known Discord name, case-insensitively for the latin ones, and nothing otherwise', () => {
    expect(minecraftNameOf('ライ', table)).toBe('Rai1241');
    expect(minecraftNameOf('RYO07010', table)).toBe('Rai1241');
    expect(minecraftNameOf(' ヤミー ', table)).toBe('yummy34');
    expect(minecraftNameOf('知らない人', table)).toBeUndefined();
    expect(minecraftNameOf('constructor', {})).toBeUndefined();
    expect(minecraftNameOf('toString', table)).toBeUndefined();
  });
});
