import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BargeInMonitor, echoesHer } from '../../src/services/discord/voice/bargeIn.js';
import { pcmLevelDb48kStereo } from '../../src/services/discord/voice/pcm.js';
import { SpeakerTracker } from '../../src/services/discord/voice/speakerTracker.js';
import { SpeechPlayer, type PlaybackKind, type PlaybackReport } from '../../src/services/discord/voice/speechPlayer.js';
import { FakeAudio, audioMs } from '../helpers/dcVoiceFakes.js';

function fakePlayer(spoken: string[] = ['聞こえてますよ。ちゃんと届いてます。']) {
  let speaking: { kind: PlaybackKind; since: number } | null = null;
  const listeners = new Set<(speaking: boolean, kind: PlaybackKind) => void>();
  const stops: string[] = [];
  const gains: number[] = [];
  const report: PlaybackReport = { reason: 'barge_in', playedMs: 900, startedAt: 0, endedAt: 0, segments: [], spokenText: 'うん。' };
  const player = {
    speaking: () => speaking,
    current: () => (speaking ? { segmentTexts: () => spoken } : null),
    duck: (gain: number) => { gains.push(gain); },
    stop: (reason: string) => {
      stops.push(reason);
      speaking = null;
      listeners.forEach(l => l(false, 'reply'));
      return report;
    },
    onSpeakingChange: (listener: (s: boolean, k: PlaybackKind) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return {
    player: player as unknown as SpeechPlayer,
    stops,
    gains,
    shannonStarts: (kind: PlaybackKind = 'reply') => { speaking = { kind, since: Date.now() }; listeners.forEach(l => l(true, kind)); },
    shannonEnds: () => { speaking = null; listeners.forEach(l => l(false, 'reply')); },
  };
}

describe('BargeInMonitor', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(shouldListen: (u: string) => boolean = () => true, spoken?: string[]) {
    const tracker = new SpeakerTracker();
    const { player, stops, gains, shannonStarts, shannonEnds } = fakePlayer(spoken);
    const events: string[] = [];
    const logs: string[] = [];
    const monitor = new BargeInMonitor({ tracker, player, shouldListen, onBargeIn: e => events.push(e.userId), log: line => logs.push(line) });
    return { tracker, stops, gains, shannonStarts, shannonEnds, events, logs, monitor };
  }

  /** What `settle` is told about an utterance of `lengthMs` that ended `endedAgoMs` ago (its collection closed just now). */
  const words = (userId: string, text: string, lengthMs: number, endedAgoMs = 700) => {
    const now = Date.now();
    return { userId, text, startedAt: now - endedAgoMs - lengthMs, endAt: now - endedAgoMs, closedAt: now };
  };

  describe('what a voice does: it makes her quieter, and never stops her by itself', () => {
    it('makes her quieter when a person keeps talking for 0.8 s (and not before), and does not stop her', () => {
      const { tracker, stops, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000); // well past the 0.5 s grace
      tracker.start('a');
      vi.advanceTimersByTime(799);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(2);
      expect(gains).toEqual([0.3]);
      vi.advanceTimersByTime(7_000);
      expect(stops).toEqual([]);
    });

    it('does not count a voice that is gone before 0.8 s', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(700);
      tracker.end('a');
      vi.advanceTimersByTime(2_000);
      expect(gains).toEqual([]);
    });

    it('ignores a reflexive "un" in the first 0.5 s of Shannon\'s speech', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(100);
      tracker.start('a'); // 0.1 s after Shannon began
      vi.advanceTimersByTime(600);
      tracker.end('a'); // 0.7 s: shorter than the grace period would allow
      vi.advanceTimersByTime(2_000);
      expect(gains).toEqual([]);
    });

    it('counts only the part of a voice after the grace period: starting at 0.2 s, still talking -> quieter at 1.3 s', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(200);
      tracker.start('a');
      vi.advanceTimersByTime(1_090);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(20);
      expect(gains).toEqual([0.3]);
    });

    it('also makes her quieter when Shannon starts while the person is already talking (after the grace and 0.8 s)', () => {
      const { tracker, gains, shannonStarts } = setup();
      tracker.start('a');
      vi.advanceTimersByTime(3_000);
      shannonStarts();
      vi.advanceTimersByTime(1_290);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(20);
      expect(gains).toEqual([0.3]);
    });

    it('bridges a short breath: 0.7 s + 0.1 s pause + more still adds up', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(700);
      tracker.end('a');
      vi.advanceTimersByTime(100);
      tracker.start('a'); // within 250 ms: the same run of speech, already 0.8 s old
      vi.advanceTimersByTime(5);
      expect(gains).toEqual([0.3]);
    });

    it('leaves mouth lines and backchannels alone, and people who are not listened to', () => {
      const { tracker, gains, stops, shannonStarts, monitor } = setup(userId => userId !== 'deaf');
      shannonStarts('mouth');
      tracker.start('a');
      vi.advanceTimersByTime(5_000);
      expect(gains).toEqual([]);
      shannonStarts('reply');
      tracker.start('deaf');
      vi.advanceTimersByTime(5_000);
      expect(gains).toEqual([0.3]); // only because of 'a', who is still talking
      expect(monitor.settle(words('deaf', 'ちょっと待って', 1_500))).toBe('ignored');
      expect(stops).toEqual([]);
    });

    it('is loud again after the longest wait when no transcript comes', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(900);
      expect(gains).toEqual([0.3]);
      vi.advanceTimersByTime(8_000);
      expect(gains).toEqual([0.3, 1]);
    });
  });

  describe('what was heard decides (settle)', () => {
    it('words that overlapped her speech stop her, the way a voice over her did before', () => {
      const { tracker, stops, gains, events, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(2_000);
      tracker.start('a');
      vi.advanceTimersByTime(1_200);
      tracker.end('a');
      expect(gains).toEqual([0.3]);
      vi.advanceTimersByTime(700); // the silence wait and the transcript
      expect(monitor.settle(words('a', 'ちょっと待って', 1_200, 700))).toBe('stopped');
      expect(stops).toEqual(['barge_in']);
      expect(events).toEqual(['a']);
    });

    it('words stop her even when the voice was too short to make her quieter ("ストップ", 0.6 s)', () => {
      const { stops, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(3_000); // the voice came and went; the transcript arrives now
      expect(monitor.settle(words('a', 'ストップ', 600, 1_000))).toBe('stopped');
      expect(gains).toEqual([]);
      expect(stops).toEqual(['barge_in']);
    });

    it('noise (no words) gives her loudness back and does not stop her', () => {
      const { tracker, stops, gains, logs, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(900);
      tracker.end('a');
      vi.advanceTimersByTime(600);
      expect(monitor.settle({ userId: 'a', closedAt: Date.now() })).toBe('resumed');
      expect(gains).toEqual([0.3, 1]);
      expect(stops).toEqual([]);
      expect(logs.filter(line => line.includes('loud again'))).toHaveLength(1);
      vi.advanceTimersByTime(20_000);
      expect(gains).toEqual([0.3, 1]); // the longest-wait timer went with it
    });

    it('a stale noise (its collection closed before she went quieter) leaves her quieter', () => {
      const { tracker, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      const earlier = Date.now() - 100;
      tracker.start('a');
      vi.advanceTimersByTime(900);
      expect(monitor.settle({ userId: 'a', closedAt: earlier })).toBe('ignored');
      expect(gains).toEqual([0.3]);
    });

    it('her own voice coming back is not words: she is loud again and the caller is told it was an echo', () => {
      const { tracker, stops, gains, shannonStarts, monitor } = setup(() => true, ['聞こえてますよ。', 'ちゃんと届いてます。']);
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(900);
      tracker.end('a');
      vi.advanceTimersByTime(600);
      expect(monitor.settle(words('a', '聞こえてますよ ちゃんと届いてま', 1_400, 600))).toBe('echo');
      expect(gains).toEqual([0.3, 1]);
      expect(stops).toEqual([]);
    });

    it('words from before she began, or after she was done, are an ordinary turn', () => {
      const { stops, shannonStarts, shannonEnds, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(3_000);
      // it ended 3.2 s ago: before she began to speak, with its transcript only now
      const before = { userId: 'a', text: 'さっきの話だけど', startedAt: Date.now() - 4_500, endAt: Date.now() - 3_200, closedAt: Date.now() };
      expect(monitor.settle(before)).toBe('ignored');
      shannonEnds();
      expect(monitor.settle(words('a', 'ちょっと待って', 1_000))).toBe('ignored'); // she is not speaking any more
      expect(stops).toEqual([]);
    });

    it('with three people, one who was noise lets go, and words from another stop her once', () => {
      const { tracker, stops, gains, events, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      ['a', 'b', 'c'].forEach(id => tracker.start(id));
      vi.advanceTimersByTime(1_000);
      expect(gains).toEqual([0.3, 0.3, 0.3]);
      expect(monitor.settle({ userId: 'a', closedAt: Date.now() })).toBe('resumed');
      expect(gains).toHaveLength(3); // b and c are still waiting to be heard: she stays quieter
      expect(monitor.settle(words('b', 'まって', 1_300, 100))).toBe('stopped');
      expect(stops).toEqual(['barge_in']);
      expect(events).toEqual(['b']);
      expect(monitor.settle(words('c', 'まって', 1_300, 100))).toBe('ignored');
      expect(stops).toHaveLength(1);
    });
  });

  describe('the recorded call (11/22 06:30-06:49): replies that noise cut, and no longer does', () => {
    // Seconds from the start of her speech: when the run of voice began and ended, and when its transcript came. From the log:
    // utterance end = log time - stt time - 0.4 s; the run began 0.4 s before the cut. All three transcripts were noise
    // (hallucination, hallucination, empty). The other three of the six had a transcript with words (not addressed to her);
    // a transcript with words is a voice that said something, so those are not in this table.
    const cases = [
      { name: '06:30:33 (cut at 2.7 s after 17 characters): a 0.9 s run', runStart: 2.3, runEnd: 3.2, transcriptAt: 3.8 },
      { name: '06:31:28 (cut at 5.0 s after 27 characters): a run of 6 s', runStart: 4.6, runEnd: 11.0, transcriptAt: 11.5 },
      { name: '06:41:11 (cut at 1.2 s after 7 characters): the run began 2 s before she did', runStart: -2.0, runEnd: 2.1, transcriptAt: 4.5 },
    ];
    for (const c of cases) {
      it(`${c.name}: she is not cut and ends at normal loudness`, () => {
        const { tracker, stops, gains, shannonStarts, monitor } = setup();
        if (c.runStart < 0) {
          tracker.start('a');
          vi.advanceTimersByTime(-c.runStart * 1_000);
        }
        shannonStarts();
        const began = Date.now();
        const goTo = (seconds: number) => vi.advanceTimersByTime(Math.max(0, began + seconds * 1_000 - Date.now()));
        if (c.runStart >= 0) {
          goTo(c.runStart);
          tracker.start('a');
        }
        goTo(c.runEnd);
        tracker.end('a');
        goTo(c.transcriptAt);
        expect(monitor.settle({ userId: 'a', closedAt: Date.now() })).toBe('resumed');
        expect(stops).toEqual([]);
        expect(gains.at(-1)).toBe(1);
      });
    }
  });
});

describe('echoesHer', () => {
  it('is her own words, said back through a speaker (spacing, punctuation and a few wrong characters do not matter)', () => {
    expect(echoesHer('聞こえてますよ ちゃんと届いてま', ['聞こえてますよ。', 'ちゃんと届いてます。'])).toBe(true);
    expect(echoesHer('バイクラでケーキ ですね', ['バイクラでケーキ、ですね。', 'いい依頼です。'])).toBe(true);
  });
  it('is not what a person says that merely shares a few characters, or anything too short to tell', () => {
    expect(echoesHer('ちょっと待って', ['バイクラでケーキ、ですね。'])).toBe(false);
    expect(echoesHer('ストップ', ['ケーキを作ります。'])).toBe(false);
    expect(echoesHer('うん', ['うん、聞くよ。'])).toBe(false); // two characters: a person's "un" is not an echo
    expect(echoesHer('聞こえてます', [])).toBe(false);
  });
});

describe('pcmLevelDb48kStereo', () => {
  it('is dB below full scale, -99 for silence', () => {
    const half = Buffer.alloc(3_840);
    for (let at = 0; at < half.length; at += 2) half.writeInt16LE(16_384, at);
    expect(pcmLevelDb48kStereo(half)).toBe(-6);
    expect(pcmLevelDb48kStereo(Buffer.alloc(3_840))).toBe(-99);
    expect(pcmLevelDb48kStereo(Buffer.alloc(0))).toBe(-99);
  });
});

describe('SpeechPlayer.duck', () => {
  it('sets the loudness of what is playing, keeps it for a resource made later in the same reply; a new reply starts at normal', () => {
    const audio = new FakeAudio();
    const player = new SpeechPlayer({ port: audio.port, createResource: audio.createResource, pollMs: 2 });
    const first = player.open('reply');
    const writer = first.addSegment('ながい文。', 'sentence');
    writer.writeMono24k(audioMs(400, 5));
    expect(audio.resources).toHaveLength(1);
    player.duck(0.3);
    expect(audio.resources[0]!.gains).toEqual([0.3]);
    expect(first.segmentTexts()).toEqual(['ながい文。']);
    // the library ran dry and the session makes a new resource: it keeps the quieter loudness
    audio.starve();
    writer.writeMono24k(audioMs(400, 5));
    expect(audio.resources).toHaveLength(2);
    expect(audio.resources[1]!.gains).toEqual([0.3]);
    first.stop('manual');
    const second = player.open('reply');
    second.addSegment('つぎ。', 'sentence').writeMono24k(audioMs(400, 5));
    expect(audio.resources.at(-1)!.gains).toEqual([]); // never asked: normal
    player.dispose();
  });
});
