import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BargeInMonitor } from '../../src/services/discord/voice/bargeIn.js';
import { SpeakerTracker } from '../../src/services/discord/voice/speakerTracker.js';
import type { PlaybackKind, PlaybackReport, SpeechPlayer } from '../../src/services/discord/voice/speechPlayer.js';
import { TurnQueue } from '../../src/services/discord/voice/turnQueue.js';
import { VoiceMouth, type MouthHost, type MouthLineHandle } from '../../src/services/discord/voice/voiceMouthCore.js';
import { fakeVoiceClient } from '../helpers/dcVoiceFakes.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000_000); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A host whose lines take `lineMs` to say, and a conversation flag the test flips for a reply. */
function mouthRig(lineMs: number) {
  const tracker = new SpeakerTracker();
  const state = { conversation: false, busy: false };
  const listeners = new Set<() => void>();
  const spoken: Array<{ text: string; at: number }> = [];
  const host: MouthHost = {
    guildId: 'g', conversationId: 'discord:g:t', client: fakeVoiceClient(), tracker,
    conversationActive: () => state.conversation,
    playbackBusy: () => state.busy,
    onConversationChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    participants: () => ['u'], heard: () => [],
    speakLine: (text): MouthLineHandle => {
      state.busy = true;
      const at = Date.now();
      spoken.push({ text, at });
      const done = new Promise<{ status: 'spoken'; spokenText: string }>(resolve => {
        setTimeout(() => { state.busy = false; resolve({ status: 'spoken', spokenText: text }); }, lineMs);
      });
      return { done, stop: () => undefined };
    },
  };
  const mouth = new VoiceMouth({ enabled: () => true });
  mouth.attach(host);
  return { mouth, state, spoken, notify: () => listeners.forEach(listener => listener()) };
}

describe('monologue lines (3-4 a minute) next to replies', () => {
  it('speaks 4 lines in a minute, all of them, 5 s or more apart, and the 7th in the same minute is the first to be refused', async () => {
    const r = mouthRig(3_000);
    const results = Array.from({ length: 4 }, (_, i) => r.mouth.say({ text: `独り言${i}`, source: `mono:${i}`, maxWaitMs: 60_000 }));
    expect(results.every(result => result.accepted)).toBe(true);
    await tick(40_000);
    expect(r.spoken.map(line => line.text)).toEqual(['独り言0', '独り言1', '独り言2', '独り言3']);
    for (let i = 1; i < r.spoken.length; i += 1) expect(r.spoken[i]!.at - r.spoken[i - 1]!.at).toBeGreaterThanOrEqual(5_000 + 3_000 - 1);
    const more = Array.from({ length: 3 }, (_, i) => r.mouth.say({ text: `さらに${i}`, source: `more:${i}`, maxWaitMs: 60_000 }));
    expect(more.map(result => result.accepted)).toEqual([true, true, false]); // 6 a minute is the cap (RATE_LIMIT)
    await tick(70_000);
  });

  it('a reply in progress holds the lines back and they go once it is over, without losing any', async () => {
    const r = mouthRig(2_000);
    r.state.conversation = true;
    r.state.busy = true;
    r.notify();
    const results = [0, 1, 2].map(i => r.mouth.say({ text: `独り言${i}`, source: `mono:${i}`, maxWaitMs: 60_000 }));
    await tick(20_000);
    expect(r.spoken).toHaveLength(0); // nothing is said into a reply
    r.state.conversation = false;
    r.state.busy = false;
    r.notify();
    await tick(30_000);
    expect(r.spoken.map(line => line.text)).toEqual(['独り言0', '独り言1', '独り言2']);
    expect(await Promise.all(results.map(result => result.done))).toEqual(['spoken', 'spoken', 'spoken']);
  });
});

describe('three people at once against a reply', () => {
  function playerStub() {
    const listeners = new Set<(speaking: boolean, kind: PlaybackKind) => void>();
    let speaking: { kind: PlaybackKind; since: number } | null = null;
    const stops: string[] = [];
    const gains: number[] = [];
    const player = {
      speaking: () => speaking,
      current: () => (speaking ? { segmentTexts: () => ['ながい返事。'] } : null),
      duck: (gain: number) => { gains.push(gain); },
      stop: (reason: string) => {
        if (!speaking) return null;
        stops.push(reason);
        speaking = null;
        for (const listener of [...listeners]) listener(false, 'reply');
        return { reason, playedMs: 0, startedAt: 0, endedAt: 0, segments: [], spokenText: '' } as unknown as PlaybackReport;
      },
      onSpeakingChange: (listener: (speaking: boolean, kind: PlaybackKind) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    return {
      player: player as unknown as SpeechPlayer, stops, gains,
      startReply: () => { speaking = { kind: 'reply', since: Date.now() }; for (const listener of [...listeners]) listener(true, 'reply'); },
    };
  }

  it('makes her quieter once, not once per person, when all three talk over her; the words of one the head answers stop her once', async () => {
    const tracker = new SpeakerTracker();
    const p = playerStub();
    const events: string[] = [];
    const monitor = new BargeInMonitor({ tracker, player: p.player, shouldListen: () => true, onBargeIn: ({ userId }) => events.push(userId) });
    p.startReply();
    await tick(600);
    tracker.start('a'); await tick(50);
    tracker.start('b'); await tick(50);
    tracker.start('c');
    await tick(1_500);
    expect(p.stops).toEqual([]);
    expect(p.gains.length).toBeGreaterThan(0); // one loudness for all three: it never goes beyond the deepest of them
    expect(Math.min(...p.gains)).toBeLessThan(0.3);
    expect(Math.min(...p.gains)).toBeGreaterThanOrEqual(0.1);
    const now = Date.now();
    expect(monitor.settle({ userId: 'b', closedAt: now, startedAt: now - 1_500, endAt: now - 200, text: 'ちょっと待って' })).toBe('overlap');
    expect(p.stops).toEqual([]);
    expect(monitor.decided('b', true)).toBe('stopped');
    expect(p.stops).toEqual(['barge_in']);
    expect(events).toEqual(['b']);
    monitor.dispose();
  });

  it('a reply that begins while the three are already talking makes her quieter after the grace, and nothing keeps firing', async () => {
    const tracker = new SpeakerTracker();
    const p = playerStub();
    const monitor = new BargeInMonitor({ tracker, player: p.player, shouldListen: () => true });
    ['a', 'b', 'c'].forEach(id => tracker.start(id));
    await tick(2_000);
    p.startReply();
    await tick(1_200);
    expect(p.gains).toHaveLength(0); // still inside the first 0.5 s + 0.8 s
    await tick(300);
    expect(p.gains.length).toBeGreaterThan(0);
    ['a', 'b', 'c'].forEach(id => tracker.end(id));
    await tick(20_000);
    expect(p.stops).toHaveLength(0);
    expect(p.gains.at(-1)).toBe(1); // the transcript never came: she is loud again after the longest wait
    const settled = p.gains.length;
    await tick(20_000);
    expect(p.gains).toHaveLength(settled); // and nothing keeps firing
    monitor.dispose();
  });

  it('keeps one turn per person waiting, at most 3, and the person who talks twice is one turn', () => {
    let now = 1_000;
    const run = vi.fn(async () => { await new Promise(() => undefined); return { responded: true }; });
    const queue = new TurnQueue({ run, now: () => now });
    const item = (userId: string, text: string) => ({ userId, name: userId, text, startedAt: now, endAt: now, sttMs: 1, utteranceMs: 1, endpointMs: 1 });
    queue.submit(item('a', '1')); // runs
    queue.submit(item('b', '2'));
    queue.submit(item('b', '3')); // joins b's waiting turn
    queue.submit(item('c', '4'));
    queue.submit(item('d', '5'));
    queue.submit(item('e', '6')); // over the limit: the oldest waiting turn is dropped to "heard"
    expect(queue.pendingCount()).toBe(3);
    expect(queue.heard().map(entry => entry.text)).toEqual(['2、3']);
    now += 20_000;
    queue.submit(item('f', '7')); // the rest went stale meanwhile
    expect(queue.pendingCount()).toBe(1);
    queue.dispose();
  });
});
