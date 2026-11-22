/**
 * UtteranceCollector.dropUnlistened: when a person stops being listened to while they are being collected, what they were saying is let go
 * (nothing is answered); people who are still listened to go on.
 */
import { describe, expect, it } from 'vitest';
import { SpeakerTracker } from '../../src/services/discord/voice/speakerTracker.js';
import { UtteranceCollector, type Utterance } from '../../src/services/discord/voice/utteranceCollector.js';
import { FakeReceiver } from '../helpers/dcVoiceFakes.js';
import { fakeDecode } from '../helpers/dcVoiceFakes.js';

function setup() {
  const receiver = new FakeReceiver();
  const listened = new Set(['a', 'b']);
  const utterances: Utterance[] = [];
  const discards: Array<{ userId: string; reason: string }> = [];
  const collector = new UtteranceCollector({
    receiver: receiver as never,
    tracker: new SpeakerTracker({}),
    endBehaviorAfterSilence: 1,
    decode: fakeDecode,
    isIgnored: () => false,
    shouldCollect: userId => listened.has(userId),
    onUtterance: utterance => utterances.push(utterance),
    onDiscard: info => discards.push({ userId: info.userId, reason: info.reason }),
  });
  collector.start();
  return { receiver, listened, collector, utterances, discards };
}

describe('UtteranceCollector.dropUnlistened', () => {
  it('lets go of the collections of people no longer listened to, and leaves the others to finish', () => {
    const t = setup();
    t.receiver.speak('a');
    t.receiver.speak('b');
    t.receiver.feed('a', 40, 1);
    t.receiver.feed('b', 40, 1);
    expect(t.collector.isCollecting('a') && t.collector.isCollecting('b')).toBe(true);
    t.listened.delete('a');
    expect(t.collector.dropUnlistened()).toBe(1);
    expect(t.collector.isCollecting('a')).toBe(false);
    expect(t.collector.isCollecting('b')).toBe(true);
    expect(t.receiver.stream('a').destroyed).toBe(true);
    expect(t.discards).toEqual([{ userId: 'a', reason: 'cancelled' }]);
    t.receiver.quiet('b');
    t.receiver.end('b');
    expect(t.utterances.map(utterance => utterance.userId)).toEqual(['b']);
    expect(t.utterances.some(utterance => utterance.userId === 'a')).toBe(false); // the dropped one never becomes an utterance
  });

  it('does nothing when everybody is still listened to', () => {
    const t = setup();
    t.receiver.speak('a');
    t.receiver.feed('a', 40, 1);
    expect(t.collector.dropUnlistened()).toBe(0);
    expect(t.collector.isCollecting('a')).toBe(true);
  });
});
