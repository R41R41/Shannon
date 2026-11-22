import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BargeInMonitor, echoesHer } from '../../src/services/discord/voice/bargeIn.js';
import { pcmLevelDb } from '../../src/services/discord/voice/pcm.js';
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
      const kind = speaking?.kind ?? 'reply';
      speaking = null;
      listeners.forEach(l => l(false, kind));
      return report;
    },
    onSpeakingChange: (listener: (s: boolean, k: PlaybackKind) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return {
    player: player as unknown as SpeechPlayer,
    stops,
    gains,
    shannonStarts: (kind: PlaybackKind = 'reply') => { speaking = { kind, since: Date.now() }; listeners.forEach(l => l(true, kind)); },
    shannonEnds: () => { const kind = speaking?.kind ?? 'reply'; speaking = null; listeners.forEach(l => l(false, kind)); },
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

  /** The biggest single change of loudness in a list that starts from 1. */
  const biggestStep = (gains: number[]) => gains.reduce((big, gain, at) => Math.max(big, Math.abs(gain - (at === 0 ? 1 : gains[at - 1]!))), 0);

  describe('what a voice does: it makes her quieter, smoothly, and never stops her by itself', () => {
    it('does nothing for a voice shorter than 0.8 s, makes her quieter after it, and does not stop her', () => {
      const { tracker, stops, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000); // well past the 0.5 s grace
      tracker.start('a');
      vi.advanceTimersByTime(790);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(60);
      expect(gains.length).toBeGreaterThan(0);
      expect(gains[0]).toBeLessThan(1);
      vi.advanceTimersByTime(7_000);
      expect(stops).toEqual([]);
    });

    it('goes down in steps, not a jump: 0.3 about 0.2 s after the 0.8 s, a 50 ms step is a fifth of the range', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(1_800); // 1.8 s of voice
      expect(biggestStep(gains)).toBeLessThanOrEqual(0.2 + 1e-9);
      expect(gains.length).toBeGreaterThanOrEqual(4);
      expect(gains[0]).toBeCloseTo(0.8, 5); // 1 -> 0.8 -> 0.6 -> 0.4 -> 0.3 (and on, as the voice goes on)
      expect(gains[2]).toBeLessThan(0.5);
      expect(Math.min(...gains)).toBeLessThan(0.3);
    });

    it('gets quieter the longer the voice goes on: 0.3 at 0.8 s, 0.2 at 2 s, and no further', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(800 + 600); // 1.4 s of voice: half way between 0.3 and 0.2 is 0.25
      expect(gains.at(-1)!).toBeLessThan(0.3);
      expect(gains.at(-1)!).toBeGreaterThan(0.22);
      vi.advanceTimersByTime(1_000); // 2.4 s
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      vi.advanceTimersByTime(5_000);
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      expect(Math.min(...gains)).toBeCloseTo(0.2, 5);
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

    it('counts only the part of a voice after the grace period: starting at 0.2 s, still talking -> quieter after 1.3 s', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(200);
      tracker.start('a');
      vi.advanceTimersByTime(1_080);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(70);
      expect(gains.length).toBeGreaterThan(0);
    });

    it('also makes her quieter when Shannon starts while the person is already talking (after the grace and 0.8 s)', () => {
      const { tracker, gains, shannonStarts } = setup();
      tracker.start('a');
      vi.advanceTimersByTime(3_000);
      shannonStarts();
      vi.advanceTimersByTime(1_280);
      expect(gains).toEqual([]);
      vi.advanceTimersByTime(70);
      expect(gains.length).toBeGreaterThan(0);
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
      expect(gains.length).toBeGreaterThan(0); // at once, not at the next step
    });

    it('leaves mouth lines and backchannels alone, and people who are not listened to', () => {
      const { tracker, gains, stops, shannonStarts, monitor } = setup(userId => userId !== 'deaf');
      shannonStarts('mouth');
      tracker.start('a');
      vi.advanceTimersByTime(5_000);
      expect(gains).toEqual([]);
      shannonStarts('backchannel');
      vi.advanceTimersByTime(5_000);
      expect(gains).toEqual([]);
      tracker.end('a');
      shannonStarts('reply');
      tracker.start('deaf');
      vi.advanceTimersByTime(5_000);
      expect(gains).toEqual([]); // nobody she listens to is talking
      expect(monitor.settle(words('deaf', 'ちょっと待って', 1_500))).toBe('ignored');
      expect(stops).toEqual([]);
    });

    it('is loud again, smoothly, the longest wait after the voice when no transcript comes (and not while the voice goes on)', () => {
      const { tracker, gains, shannonStarts } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(12_000); // a long voice: the wait only starts when it ends
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      tracker.end('a');
      vi.advanceTimersByTime(7_900);
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      vi.advanceTimersByTime(700);
      expect(gains.at(-1)).toBe(1);
      const climb = gains.slice(gains.lastIndexOf(0.2) + 1);
      expect(climb.length).toBeGreaterThanOrEqual(3);
      expect(climb.every((gain, at) => gain > (at === 0 ? 0.2 : climb[at - 1]!))).toBe(true);
      expect(Math.max(...climb.map((gain, at) => gain - (at === 0 ? 0.2 : climb[at - 1]!)))).toBeLessThanOrEqual(0.2 + 1e-9);
    });
  });

  describe('what was heard, and what the head decides (settle, decided)', () => {
    it('words that overlapped her speech do not stop her by themselves: the head is asked, and its "answer" stops her', () => {
      const { tracker, stops, events, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(2_000);
      tracker.start('a');
      vi.advanceTimersByTime(1_200);
      tracker.end('a');
      vi.advanceTimersByTime(700); // the silence wait and the transcript
      expect(monitor.settle(words('a', 'ちょっと待って', 1_200, 700))).toBe('overlap');
      expect(stops).toEqual([]);
      expect(monitor.decided('a', true)).toBe('stopped');
      expect(stops).toEqual(['barge_in']);
      expect(events).toEqual(['a']);
    });

    it('words the head decides not to answer (people talking to each other) leave her going and bring her loudness back', () => {
      const { tracker, stops, gains, logs, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(1_500);
      tracker.end('a');
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)!).toBeLessThan(0.3);
      expect(monitor.settle(words('a', 'そっちの鉄はもう足りてる？', 1_500, 600))).toBe('overlap');
      expect(monitor.decided('a', false)).toBe('resumed');
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)).toBe(1);
      expect(stops).toEqual([]);
      expect(logs.filter(line => line.includes('loud again') && line.includes('why=not_to_her'))).toHaveLength(1);
      vi.advanceTimersByTime(20_000);
      expect(gains.at(-1)).toBe(1);
    });

    it('short words stop her when the head answers, even though the voice was too short to make her quieter ("ストップ", 0.6 s)', () => {
      const { stops, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(3_000); // the voice came and went; the transcript arrives now
      expect(monitor.settle(words('a', 'ストップ', 600, 1_000))).toBe('overlap');
      expect(gains).toEqual([]);
      expect(monitor.decided('a', true)).toBe('stopped');
      expect(stops).toEqual(['barge_in']);
    });

    it('a short "wait" of 0.3 s that lay inside her speech is still words over her', () => {
      const { stops, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(3_000);
      expect(monitor.settle(words('a', '待って', 300, 900))).toBe('overlap');
      expect(monitor.decided('a', true)).toBe('stopped');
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
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)).toBe(1);
      expect(stops).toEqual([]);
      expect(logs.filter(line => line.includes('loud again'))).toHaveLength(1);
      const settled = gains.length;
      vi.advanceTimersByTime(20_000);
      expect(gains).toHaveLength(settled); // nothing keeps moving
    });

    it('a stale noise (its collection closed before she went quieter) leaves her quieter', () => {
      const { tracker, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      const earlier = Date.now() - 100;
      tracker.start('a');
      vi.advanceTimersByTime(900);
      expect(monitor.settle({ userId: 'a', closedAt: earlier })).toBe('ignored');
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)!).toBeLessThan(0.5);
    });

    it('her own voice coming back is not words: she is loud again and the caller is told it was an echo (the head is not asked)', () => {
      const { tracker, stops, gains, shannonStarts, monitor } = setup(() => true, ['聞こえてますよ。', 'ちゃんと届いてます。']);
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(900);
      tracker.end('a');
      vi.advanceTimersByTime(600);
      expect(monitor.settle(words('a', '聞こえてますよ ちゃんと届いてま', 1_400, 600))).toBe('echo');
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)).toBe(1);
      expect(stops).toEqual([]);
    });

    it('words from before she began, or after she was done, are an ordinary turn; a decision with nothing of hers left to stop stops nothing', () => {
      const { stops, shannonStarts, shannonEnds, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(3_000);
      // it ended 3.2 s ago: before she began to speak, with its transcript only now
      const before = { userId: 'a', text: 'さっきの話だけど', startedAt: Date.now() - 4_500, endAt: Date.now() - 3_200, closedAt: Date.now() };
      expect(monitor.settle(before)).toBe('ignored');
      shannonEnds();
      expect(monitor.settle(words('a', 'ちょっと待って', 1_000))).toBe('ignored'); // she is not speaking any more
      expect(monitor.decided('a', true)).toBe('none');
      expect(stops).toEqual([]);
    });

    it('with three people, one who was noise lets go, and the words of another that the head answers stop her once', () => {
      const { tracker, stops, gains, events, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      ['a', 'b', 'c'].forEach(id => tracker.start(id));
      vi.advanceTimersByTime(1_000);
      expect(monitor.settle({ userId: 'a', closedAt: Date.now() })).toBe('resumed');
      vi.advanceTimersByTime(600);
      expect(gains.at(-1)!).toBeLessThan(0.3); // b and c are still waiting to be heard: she stays quiet
      expect(monitor.settle(words('b', 'まって', 1_300, 100))).toBe('overlap');
      expect(monitor.decided('b', true)).toBe('stopped');
      expect(stops).toEqual(['barge_in']);
      expect(events).toEqual(['b']);
      expect(monitor.settle(words('c', 'まって', 1_300, 100))).toBe('ignored');
      expect(monitor.decided('c', true)).toBe('none');
      expect(stops).toHaveLength(1);
    });
  });

  describe('several people, and a person who holds the talk key', () => {
    it('is as quiet as the people who are still waiting ask, no quieter: when one person is settled she rises to the other person depth', () => {
      const { tracker, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('a');
      vi.advanceTimersByTime(3_000); // a: long voice, as deep as she goes
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      tracker.end('a');
      vi.advanceTimersByTime(500);
      tracker.start('b');
      vi.advanceTimersByTime(900); // b: 0.9 s of voice, hardly past the first depth
      expect(monitor.decided('a', false)).toBe('resumed'); // a was not talking to her
      vi.advanceTimersByTime(300); // b's voice has gone on for 1.2 s: about 0.27 by its own length
      expect(gains.at(-1)!).toBeGreaterThan(0.23); // a's depth no longer holds her down
      expect(gains.at(-1)!).toBeLessThan(0.3);
      tracker.end('b');
      monitor.decided('b', false);
      vi.advanceTimersByTime(1_000);
      expect(gains.at(-1)!).toBe(1);
    });

    it('a voice that follows another keeps her quiet only while it asks for it: both settled means normal loudness', () => {
      const { tracker, gains, shannonStarts, monitor } = setup();
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      for (const person of ['a', 'b', 'c']) {
        tracker.start(person);
        vi.advanceTimersByTime(1_500);
        tracker.end(person);
        vi.advanceTimersByTime(300);
      }
      expect(Math.min(...gains)).toBeGreaterThanOrEqual(0.2 - 1e-9);
      for (const person of ['a', 'b', 'c']) monitor.decided(person, false);
      vi.advanceTimersByTime(1_500);
      expect(gains.at(-1)!).toBe(1);
    });

    it('a person who holds the talk key makes her quieter from the first moment, and goes on to the same depth; it does not stop her', () => {
      const tracker = new SpeakerTracker();
      const { player, stops, gains, shannonStarts } = fakePlayer();
      const monitor = new BargeInMonitor({ tracker, player, shouldListen: () => true, isDirected: userId => userId === 'key' });
      shannonStarts();
      vi.advanceTimersByTime(100); // not even the 0.5 s grace of her speech
      tracker.start('key');
      vi.advanceTimersByTime(200);
      expect(gains.length).toBeGreaterThan(0);
      expect(gains.at(-1)!).toBeLessThan(0.8);
      vi.advanceTimersByTime(2_000);
      expect(gains.at(-1)!).toBeCloseTo(0.2, 5);
      expect(stops).toEqual([]);
      tracker.end('key');
      expect(monitor.settle({ userId: 'key', closedAt: Date.now() })).toBe('resumed'); // pressed and said nothing
      vi.advanceTimersByTime(1_500);
      expect(gains.at(-1)!).toBe(1);
    });

    it('a short voice of another person does not make her quieter at once: only the talk key does', () => {
      const tracker = new SpeakerTracker();
      const { player, gains, shannonStarts } = fakePlayer();
      new BargeInMonitor({ tracker, player, shouldListen: () => true, isDirected: userId => userId === 'key' });
      shannonStarts();
      vi.advanceTimersByTime(1_000);
      tracker.start('other');
      vi.advanceTimersByTime(300);
      expect(gains).toEqual([]);
    });
  });

  describe('a short utterance is worth hearing while she speaks', () => {
    it('is heard from 0.3 s while she speaks a reply or a mouth line, and for 1.5 s after; never otherwise, never below 0.3 s', () => {
      const { shannonStarts, shannonEnds, monitor } = setup();
      expect(monitor.listensToShort(450)).toBe(false); // she has not spoken
      shannonStarts('reply');
      expect(monitor.listensToShort(450)).toBe(true);
      expect(monitor.listensToShort(299)).toBe(false);
      shannonEnds();
      vi.advanceTimersByTime(1_400);
      expect(monitor.listensToShort(450)).toBe(true);
      vi.advanceTimersByTime(200);
      expect(monitor.listensToShort(450)).toBe(false);
      shannonStarts('mouth');
      expect(monitor.listensToShort(450)).toBe(true);
      shannonStarts('backchannel');
      expect(monitor.listensToShort(450)).toBe(false);
    });
  });

  describe('noise that is long: shapes a real call has, none of which cut her', () => {
    // Seconds from the start of her speech: when a run of voice began and ended, and when its transcript came back as noise.
    const cases = [
      { name: 'a 0.9 s run 2.3 s into her reply', runStart: 2.3, runEnd: 3.2, transcriptAt: 3.8 },
      { name: 'a run of 6 s', runStart: 4.6, runEnd: 11.0, transcriptAt: 11.5 },
      { name: 'a run that began 2 s before she did', runStart: -2.0, runEnd: 2.1, transcriptAt: 4.5 },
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
        goTo(c.transcriptAt + 1);
        expect(stops).toEqual([]);
        expect(gains.at(-1) ?? 1).toBe(1);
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

describe('pcmLevelDb', () => {
  it('is dB below full scale, -99 for silence, whatever the sample rate or channel count', () => {
    const half = Buffer.alloc(3_840);
    for (let at = 0; at < half.length; at += 2) half.writeInt16LE(16_384, at);
    expect(pcmLevelDb(half)).toBe(-6); // 20 ms of 48 kHz stereo
    expect(pcmLevelDb(half.subarray(0, 640))).toBe(-6); // 20 ms of 16 kHz mono
    expect(pcmLevelDb(Buffer.alloc(3_840))).toBe(-99);
    expect(pcmLevelDb(Buffer.alloc(0))).toBe(-99);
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
