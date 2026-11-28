/**
 * mod-voice: the room's player. One playback goes to the Discord call, to the mod's listeners, to both, or to nobody, and it ends in the time
 * its audio takes in every case.
 */
import { describe, expect, it } from 'vitest';
import { FanOutPlayer, MOD_SINK_LEAD_MS, ModSink, Stereo48kToMono24k, type ModAudioOut } from '../../src/services/discord/voice/fanOutPlayer.js';
import { pcm24kMonoTo48kStereo } from '../../src/services/discord/voice/pcm.js';
import { SpeechPlayer } from '../../src/services/discord/voice/speechPlayer.js';
import { FakeAudio, audioMs, sleep, waitFor } from '../helpers/dcVoiceFakes.js';

class Recorder implements ModAudioOut {
  ids: string[] = [];
  starts: Array<{ playId: number; ids: string[]; at: number }> = [];
  chunks: Array<{ playId: number; seq: number; bytes: number; at: number }> = [];
  ends: number[] = [];
  flushes: number[] = [];
  listeners(): string[] { return this.ids; }
  start(playId: number, _gain: number, ids: string[]): void { this.starts.push({ playId, ids, at: Date.now() }); }
  audio(playId: number, seq: number, pcm: Buffer): void { this.chunks.push({ playId, seq, bytes: pcm.length, at: Date.now() }); }
  end(playId: number): void { this.ends.push(playId); }
  flush(playId: number): void { this.flushes.push(playId); }
  get totalBytes(): number { return this.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0); }
}

describe('Stereo48kToMono24k', () => {
  it('gives the same samples however the stream is cut', () => {
    const stereo = pcm24kMonoTo48kStereo(audioMs(100, 7));
    const whole = new Stereo48kToMono24k().push(stereo);
    expect(whole.length).toBe(100 * 48);
    const parts = new Stereo48kToMono24k();
    const pieces: Buffer[] = [];
    for (let at = 0; at < stereo.length; at += 1_001) pieces.push(parts.push(stereo.subarray(at, Math.min(at + 1_001, stereo.length)))); // odd sizes split frames and samples
    expect(Buffer.concat(pieces).equals(whole)).toBe(true);
    expect(whole.readInt16LE(0)).toBe(7);
    expect(whole.readInt16LE(whole.length - 2)).toBe(7);
  });
});

describe('ModSink', () => {
  const run = async (ms: number, listeners: string[]) => {
    const out = new Recorder();
    const statuses: Array<{ status: string; at: number }> = [];
    const sink = new ModSink({ out, playId: 7, listeners, leadMs: 250, onStatus: status => statuses.push({ status, at: Date.now() }) });
    const startedAt = Date.now();
    sink.begin();
    sink.write(pcm24kMonoTo48kStereo(audioMs(ms, 3)));
    sink.end();
    return { out, sink, statuses, startedAt };
  };

  it('sends 50 ms chunks in real time, 250 ms ahead at most, tells the end, and goes idle when the audio has played', async () => {
    const { out, sink, statuses, startedAt } = await run(600, ['a', 'b']);
    expect(out.starts).toEqual([expect.objectContaining({ playId: 7, ids: ['a', 'b'] })]);
    await sleep(40);
    expect(out.chunks.length).toBeGreaterThanOrEqual(5); // the first 250 ms at once, then a chunk as the client plays on
    expect(out.chunks.length).toBeLessThanOrEqual(6);
    await waitFor(() => statuses.some(s => s.status === 'idle'), 2_000, 'the playback to end');
    const elapsed = statuses.find(s => s.status === 'idle')!.at - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(560); // 600 ms of audio takes about 600 ms
    expect(elapsed).toBeLessThan(1_500);
    expect(out.chunks.map(c => c.bytes)).toEqual(Array(12).fill(2_400));
    expect(out.chunks.map(c => c.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(out.ends).toEqual([7]);
    expect(statuses.map(s => s.status)).toEqual(['playing', 'idle']);
    expect(Math.round(sink.playbackMs)).toBe(600);
    // never more than the lead (250 ms) ahead of where the client has played to
    for (let i = 5; i < out.chunks.length; i += 1) {
      const sentMs = (i + 1) * 50;
      const playedMs = out.chunks[i]!.at - startedAt;
      expect(sentMs - playedMs).toBeLessThanOrEqual(250 + 60);
    }
  });

  it('with nobody to hear it sends nothing and still ends in the time the audio takes', async () => {
    const { out, statuses, startedAt } = await run(300, []);
    await waitFor(() => statuses.some(s => s.status === 'idle'), 2_000, 'the playback to end');
    expect(statuses.find(s => s.status === 'idle')!.at - startedAt).toBeGreaterThanOrEqual(260);
    expect(out.starts).toHaveLength(0);
    expect(out.chunks).toHaveLength(0);
    expect(out.ends).toHaveLength(0);
  });

  it('flushes what the client has buffered when it is cut, and sends nothing after', async () => {
    const { out, sink, statuses } = await run(2_000, ['a']);
    await sleep(120);
    sink.stop();
    const sent = out.chunks.length;
    expect(out.flushes).toEqual([7]);
    await sleep(120);
    expect(out.chunks.length).toBe(sent);
    expect(statuses.some(s => s.status === 'idle')).toBe(false);
    sink.stop();
    expect(out.flushes).toEqual([7]); // once
  });

  it('waits for audio that is late (the client runs dry) and goes on from there', async () => {
    const out = new Recorder();
    const statuses: string[] = [];
    const sink = new ModSink({ out, playId: 1, listeners: ['a'], onStatus: status => statuses.push(status) });
    sink.begin();
    sink.write(pcm24kMonoTo48kStereo(audioMs(200, 1)));
    await sleep(350); // the 200 ms are played; nothing more has come
    expect(statuses).toEqual(['playing']);
    const played = sink.playbackMs;
    expect(played).toBeLessThanOrEqual(200);
    sink.write(pcm24kMonoTo48kStereo(audioMs(200, 1)));
    sink.end();
    await waitFor(() => statuses.includes('idle'), 2_000, 'the end');
    expect(out.totalBytes).toBe(400 * 48);
  });

  // 11/29: the body's event loop stalled up to 598 ms in a run, longer than the old 250 ms lead, and the owner's client ran dry.
  it('keeps a second ahead by default, so a body that stalls 0.6 s leaves the client still holding audio', () => {
    const ahead = (leadMs?: number) => {
      let now = 0;
      const out = new Recorder();
      const sink = new ModSink({ out, playId: 3, listeners: ['a'], now: () => now, tickMs: 1e9, ...(leadMs ? { leadMs } : {}) });
      sink.begin();
      sink.write(pcm24kMonoTo48kStereo(audioMs(3_000, 3)));
      now += 598; // no tick for 598 ms: the client plays what it holds
      const held = out.totalBytes / 48 - sink.playbackMs;
      sink.stop();
      return { sentMs: out.totalBytes / 48, held };
    };
    expect(MOD_SINK_LEAD_MS).toBe(1_000);
    expect(ahead().sentMs).toBe(1_000);
    expect(ahead().held).toBeGreaterThan(0);
    expect(ahead(250).held).toBe(0); // the old lead: dry
  });
});

describe('FanOutPlayer under a SpeechPlayer', () => {
  function build(options: { ids?: string[]; humans?: number; discord?: boolean } = {}) {
    const out = new Recorder();
    out.ids = options.ids ?? [];
    const fan = new FanOutPlayer({ mod: out, discordHumans: () => options.humans ?? 0 });
    const audio = new FakeAudio().auto(2);
    if (options.discord) {
      fan.attachDiscord({
        play: (resource) => audio.port.play(resource),
        stop: (force) => audio.port.stop(force),
        onStateChange: (listener) => audio.port.onStateChange(listener),
        onError: (listener) => audio.port.onError(listener),
        createResource: (stream) => audio.createResource(stream),
      });
    }
    const player = new SpeechPlayer({ port: fan.port, createResource: fan.createResource, pollMs: 2 });
    const say = async (text: string, ms: number) => {
      const session = player.open('reply');
      const writer = session.addSegment(text, 'sentence');
      writer.writeMono24k(audioMs(ms, 4));
      writer.end();
      session.finish();
      return session;
    };
    return { out, fan, audio, player, say, dispose: () => { audio.dispose(); player.dispose(); fan.dispose(); } };
  }

  it('Discord only (nobody at the mod): the old single-player path, nothing goes to the mod', async () => {
    const t = build({ discord: true, humans: 2 });
    const session = await t.say('やあ。', 300);
    const report = await session.whenDone();
    expect(report).toMatchObject({ reason: 'completed', spokenText: 'やあ。' });
    expect(t.audio.plays).toBe(1);
    expect(t.out.starts).toHaveLength(0);
    expect(t.audio.resources[0]!.consumedBytes).toBe(300 * 192);
    t.dispose();
  });

  it('the mod only (no call): her voice goes to the listeners in real time, and the playback ends when it has played', async () => {
    const t = build({ ids: ['rai'] });
    const startedAt = Date.now();
    const session = await t.say('こんにちは。', 500);
    const report = await session.whenDone();
    const elapsed = Date.now() - startedAt;
    expect(report).toMatchObject({ reason: 'completed', spokenText: 'こんにちは。' });
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(2_000);
    expect(t.out.starts.map(s => s.ids)).toEqual([['rai']]);
    expect(t.out.totalBytes).toBe(500 * 48);
    expect(t.out.ends).toHaveLength(1);
    t.dispose();
  });

  it('the call and the mod together: both get it, and the call keeps the clock', async () => {
    const t = build({ ids: ['yummy'], discord: true, humans: 1 });
    const session = await t.say('みんなに。', 400);
    const report = await session.whenDone();
    expect(report).toMatchObject({ reason: 'completed', spokenText: 'みんなに。' });
    expect(t.audio.plays).toBe(1);
    expect(t.audio.resources[0]!.consumedBytes).toBe(400 * 192); // the call got every byte
    await waitFor(() => t.out.ends.length === 1, 2_000, 'the mod to be told the end');
    expect(t.out.totalBytes).toBe(400 * 48);
    t.dispose();
  });

  it('a call with nobody in it and somebody at the mod: only the mod is played to', async () => {
    const t = build({ ids: ['yummy'], discord: true, humans: 0 });
    const session = await t.say('こっちだけ。', 300);
    expect((await session.whenDone()).reason).toBe('completed');
    expect(t.audio.plays).toBe(0);
    expect(t.out.totalBytes).toBe(300 * 48);
    t.dispose();
  });

  it('nobody to hear it anywhere: it still ends in the time the audio takes, and nothing is sent', async () => {
    const t = build({});
    const startedAt = Date.now();
    const session = await t.say('だれもいない。', 300);
    expect((await session.whenDone()).reason).toBe('completed');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(260);
    expect(t.out.starts).toHaveLength(0);
    t.dispose();
  });

  it('cut at once: the report says how much was said, and the mod is told to drop its buffer', async () => {
    const t = build({ ids: ['rai'] });
    const session = await t.say('ながいながい文です。', 3_000);
    await waitFor(() => t.player.speaking() !== null, 1_000, 'speaking');
    await sleep(500);
    const report = t.player.stop('barge_in')!;
    expect(report.reason).toBe('barge_in');
    expect(report.playedMs).toBeGreaterThanOrEqual(300);
    expect(report.playedMs).toBeLessThan(900);
    expect(report.spokenText.length).toBeGreaterThan(0);
    expect(report.spokenText.length).toBeLessThan('ながいながい文です。'.length);
    expect(t.out.flushes).toHaveLength(1);
    const sent = t.out.chunks.length;
    await sleep(100);
    expect(t.out.chunks.length).toBe(sent);
    expect((await session.whenDone()).reason).toBe('barge_in');
    t.dispose();
  });

  it('a call that goes away in the middle: that playback ends as cut, and the mod is told to drop its buffer', async () => {
    const t = build({ ids: ['rai'], discord: true, humans: 1 });
    const session = await t.say('途中でつうわが切れる。', 1_500);
    await waitFor(() => t.player.speaking() !== null, 1_000, 'speaking');
    t.fan.detachDiscord();
    const report = await Promise.race([session.whenDone(), sleep(4_000).then(() => null)]);
    expect(report).not.toBeNull();
    expect(report!.reason).toBe('error');
    expect(report!.playedMs).toBeLessThan(1_500);
    expect(t.out.flushes).toHaveLength(1);
    t.dispose();
  });
});

describe('quieter while it plays (SpeechPlayer.duck through the fan-out)', () => {
  /** A recorder that keeps the audio it was sent. */
  class Keeper extends Recorder {
    pcms: Buffer[] = [];
    override audio(playId: number, seq: number, pcm: Buffer): void { super.audio(playId, seq, pcm); this.pcms.push(Buffer.from(pcm)); }
  }

  it('ModSink scales what it sends from now on and gives it back at once; what was sent stays as it was', async () => {
    const out = new Keeper();
    out.ids = ['a'];
    const sink = new ModSink({ out, playId: 1, listeners: ['a'], leadMs: 250 });
    sink.begin();
    sink.write(pcm24kMonoTo48kStereo(audioMs(1_000, 8_000)));
    await sleep(30);
    const before = out.pcms.length;
    expect(out.pcms[0]!.readInt16LE(0)).toBe(8_000);
    sink.setVolume(0.25);
    await waitFor(() => out.pcms.length > before + 1, 1_000, 'more audio after the change');
    expect(out.pcms[before]!.readInt16LE(0)).toBe(2_000);
    expect(out.pcms[before]!.readInt16LE(out.pcms[before]!.length - 2)).toBe(2_000);
    sink.setVolume(1);
    const later = out.pcms.length;
    await waitFor(() => out.pcms.length > later + 1, 1_000, 'audio after the volume is back');
    expect(out.pcms[later + 1]!.readInt16LE(0)).toBe(8_000);
    sink.stop();
  });

  it('a call and the mod together: duck reaches the call\'s volume stage and the mod\'s audio, and a playback made later starts at normal', async () => {
    const out = new Keeper();
    out.ids = ['a'];
    const fan = new FanOutPlayer({ mod: out, discordHumans: () => 1 });
    const audio = new FakeAudio().auto(2);
    fan.attachDiscord({
      play: (resource) => audio.port.play(resource),
      stop: (force) => audio.port.stop(force),
      onStateChange: (listener) => audio.port.onStateChange(listener),
      onError: (listener) => audio.port.onError(listener),
      createResource: (stream) => audio.createResource(stream),
    });
    const player = new SpeechPlayer({ port: fan.port, createResource: fan.createResource, pollMs: 2 });
    const session = player.open('reply');
    session.addSegment('ながい。', 'sentence').writeMono24k(audioMs(1_500, 8_000));
    await waitFor(() => out.pcms.length >= 2, 1_000, 'the first audio');
    player.duck(0.5);
    expect(audio.resources[0]!.gains).toEqual([0.5]);
    const before = out.pcms.length;
    await waitFor(() => out.pcms.length > before + 1, 1_000, 'audio after duck');
    expect(out.pcms[before]!.readInt16LE(0)).toBe(4_000);
    session.stop('manual');
    const next = player.open('reply');
    next.addSegment('つぎ。', 'sentence').writeMono24k(audioMs(300, 8_000));
    await waitFor(() => out.pcms.some(pcm => pcm.length > 0) && out.chunks.some(chunk => chunk.playId === 2), 1_000, 'the next playback');
    const firstOfNext = out.pcms[out.chunks.findIndex(chunk => chunk.playId === 2)]!;
    expect(firstOfNext.readInt16LE(0)).toBe(8_000);
    next.stop('manual');
    audio.dispose();
    player.dispose();
    fan.dispose();
  });
});
