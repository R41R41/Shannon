/**
 * mod-voice: the small rules. Limits per person and overall, and two microphones that heard the same voice.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_MOD_VOICE_LIMITS, ModVoiceLimits } from '../../src/services/discord/voice/modVoiceLimits.js';
import { RoomDedup, editDistance, rmsOfPcm16 } from '../../src/services/discord/voice/roomDedup.js';
import { VoicePeople } from '../../src/services/discord/voice/voicePeople.js';

describe('ModVoiceLimits', () => {
  it('lets at most maxTalkers people talk at once, and a finished talker frees the place', () => {
    const limits = new ModVoiceLimits({ ...DEFAULT_MOD_VOICE_LIMITS, maxTalkers: 2 });
    expect(limits.admitStart('a')).toEqual({ ok: true });
    expect(limits.admitStart('b')).toEqual({ ok: true });
    expect(limits.admitStart('c')).toEqual({ ok: false, reason: 'talkers' });
    expect(limits.admitStart('a')).toEqual({ ok: true }); // a talker may start again (a new START without the END)
    limits.end('a');
    expect(limits.admitStart('c')).toEqual({ ok: true });
  });

  it('holds a frame count, a frame size and one utterance', () => {
    let now = 1_000_000;
    const limits = new ModVoiceLimits({ ...DEFAULT_MOD_VOICE_LIMITS, maxFramesPerSec: 3, maxUtteranceMs: 400 }, () => now);
    expect(limits.admitAudio('a', 640)).toBe('drop'); // not talking
    limits.admitStart('a');
    expect(limits.admitAudio('a', 4_000)).toBe('drop'); // a frame over 3.3 KB
    expect(limits.admitAudio('a', 3_200)).toBe('ok'); // 100 ms
    expect(limits.admitAudio('a', 3_200)).toBe('ok');
    expect(limits.admitAudio('a', 3_200)).toBe('ok');
    expect(limits.admitAudio('a', 640)).toBe('drop'); // 4th frame in the same second
    now += 1_100;
    expect(limits.admitAudio('a', 3_200)).toBe('ok'); // 400 ms in the utterance now
    expect(limits.admitAudio('a', 3_200)).toBe('stop'); // 500 ms: the utterance is over the limit
  });

  it('rests a person who has used up the minute of voice, and lets them back after the rest', () => {
    let now = 1_000_000;
    const limits = new ModVoiceLimits({ ...DEFAULT_MOD_VOICE_LIMITS, maxFramesPerSec: 100, maxUtteranceMs: 60_000, voicedMsPerMin: 1_000, restMs: 5_000 }, () => now);
    limits.admitStart('a');
    for (let i = 0; i < 10; i += 1) expect(limits.admitAudio('a', 3_200)).toBe('ok'); // 1 s of voice
    expect(limits.admitAudio('a', 3_200)).toBe('stop');
    expect(limits.resting('a')).toBe(true);
    limits.end('a');
    expect(limits.admitStart('a')).toEqual({ ok: false, reason: 'rest' });
    now += 6_000;
    expect(limits.resting('a')).toBe(false);
    expect(limits.admitStart('a')).toEqual({ ok: true });
  });
});

describe('RoomDedup: one voice heard by two microphones', () => {
  const same = 'さっきの話だけど';
  const nearly = 'さっきの話だけどね'; // 1 edit in 9

  it('measures edits', () => {
    expect(editDistance('abc', 'abc')).toBe(0);
    expect(editDistance('abc', 'abd')).toBe(1);
    expect(editDistance('', 'abc')).toBe(3);
    expect(editDistance(same, nearly)).toBe(1);
  });

  it('keeps the louder side and drops the other, whichever transcript comes first', async () => {
    for (const order of ['loudFirst', 'quietFirst'] as const) {
      const dedup = new RoomDedup({ now: () => 5_000 });
      const loud = dedup.register('u1', 5_000, 3_000);
      const quiet = dedup.register('u2', 5_200, 900); // 200 ms later, quieter
      const results = order === 'loudFirst'
        ? [dedup.settle(loud, same), dedup.settle(quiet, nearly)]
        : [dedup.settle(quiet, nearly), dedup.settle(loud, same)];
      const [first, second] = await Promise.all(results);
      const byName = order === 'loudFirst' ? { loud: first, quiet: second } : { quiet: first, loud: second };
      expect(byName).toEqual({ loud: 'keep', quiet: 'drop' });
    }
  });

  it('does not touch different words, short words, a far-apart start, or the same person', async () => {
    const dedup = new RoomDedup({ now: () => 5_000 });
    const a = dedup.register('u1', 5_000, 1_000);
    const b = dedup.register('u2', 5_100, 500);
    expect(await Promise.all([dedup.settle(a, 'こんにちは、元気だった？'), dedup.settle(b, 'ごはん食べに行こう')])).toEqual(['keep', 'keep']);
    const c = dedup.register('u1', 6_000, 1_000);
    const d = dedup.register('u2', 6_050, 500);
    expect(await Promise.all([dedup.settle(c, 'うん'), dedup.settle(d, 'うん')])).toEqual(['keep', 'keep']); // too short to say they are the same
    const e = dedup.register('u1', 7_000, 1_000);
    const f = dedup.register('u2', 7_900, 500); // 900 ms apart
    expect(await Promise.all([dedup.settle(e, same), dedup.settle(f, same)])).toEqual(['keep', 'keep']);
    const g = dedup.register('u1', 20_000, 1_000);
    const h = dedup.register('u1', 20_100, 500); // the same person: nothing to choose
    expect(await Promise.all([dedup.settle(g, same), dedup.settle(h, same)])).toEqual(['keep', 'keep']);
  });

  it('does not wait for an utterance that never gets a transcript for good', async () => {
    const dedup = new RoomDedup({ now: () => 5_000, waitMs: 30 });
    const a = dedup.register('u1', 5_000, 1_000);
    dedup.register('u2', 5_100, 500); // never settled
    const started = Date.now();
    expect(await dedup.settle(a, same)).toBe('keep');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('computes an rms for audio that came without one', () => {
    const pcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i += 1) pcm.writeInt16LE(i % 2 === 0 ? 1000 : -1000, i * 2);
    expect(rmsOfPcm16(pcm)).toBeCloseTo(1000, 3);
    expect(rmsOfPcm16(Buffer.alloc(0))).toBe(0);
  });
});

describe('VoicePeople', () => {
  it('gives a Discord id when the Minecraft name is one the table and the guild know, else mc:<uuid>', () => {
    const people = new VoicePeople({
      discordNamesFor: (name) => (name === 'Rai1241' ? ['ライ', 'RYO07010'] : []),
      findDiscordId: (names) => (names.includes('ryo07010') ? '111' : undefined),
    });
    expect(people.identify('u-1', 'Rai1241')).toBe('111');
    expect(people.identify('u-2', 'someone')).toBe('mc:u-2');
    expect(people.identify('u-3', 'Rai1241')).toBe('111'); // and again for the same person, every time
  });

  it('falls back to mc:<uuid> when the table has the name but the guild has nobody by it', () => {
    const people = new VoicePeople({ discordNamesFor: () => ['ヤミー'], findDiscordId: () => undefined });
    expect(people.identify('u-9', 'yummy34')).toBe('mc:u-9');
  });
});
