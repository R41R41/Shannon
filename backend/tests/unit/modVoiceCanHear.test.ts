import { describe, expect, it } from 'vitest';
import { canHearCall } from '../../src/services/discord/voice/modVoiceRoom.js';

describe('canHearCall', () => {
  it('hears when neither server- nor self-deafened', () => {
    expect(canHearCall({ deaf: false, selfDeaf: false })).toBe(true);
    expect(canHearCall({})).toBe(true);
  });
  it('does not hear when deafened by the server', () => {
    expect(canHearCall({ deaf: true, selfDeaf: false })).toBe(false);
  });
  it('does not hear when the person turned their own hearing off', () => {
    expect(canHearCall({ deaf: false, selfDeaf: true })).toBe(false);
    expect(canHearCall({ deaf: null, selfDeaf: true })).toBe(false);
  });
});
