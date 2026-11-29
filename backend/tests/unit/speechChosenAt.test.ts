import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SpeechStore } from '../../src/services/common/speechMode.js';
import { createDiscordLiveSpeechSink } from '../../src/services/discord/liveSpeechSink.js';

const sinkOf = (store: SpeechStore) => createDiscordLiveSpeechSink({ channels: { cache: new Map() }, user: null, on: () => undefined } as never, {
  isRunning: () => true, target: null, voice: async () => null, speech: () => store.get(), speechChosenAt: () => store.chosenAt(),
});

describe('speechChosenAt: when a person last chose how she speaks', () => {
  it('is absent until somebody chooses, and is not in the room either', () => {
    const store = new SpeechStore(undefined, undefined, () => 1000);
    expect(store.chosenAt()).toBeUndefined();
    expect(sinkOf(store).room()).not.toHaveProperty('speechChosenAt');
  });

  it('moves when a person chooses a different way, and the room carries it', () => {
    let clock = 1000;
    const store = new SpeechStore(undefined, undefined, () => clock);
    expect(store.set({ mode: 'needed' }, 'person-1')).toBe(true);
    expect(store.chosenAt()).toBe(1000);
    expect(sinkOf(store).room().speechChosenAt).toBe(1000);
    clock = 5000;
    store.set({ rate: 'high' }, 'person-1');
    expect(store.chosenAt()).toBe(5000);
  });

  it('moves when the same way is chosen again (a choice made again is still a choice)', () => {
    let clock = 1000;
    const store = new SpeechStore(undefined, undefined, () => clock);
    store.set({ mode: 'needed' }, 'person-1');
    clock = 9000;
    expect(store.set({ mode: 'needed' }, 'person-1')).toBe(false);
    expect(store.chosenAt()).toBe(9000);
  });

  it('does not move when the body puts a value back itself (no one named)', () => {
    let clock = 1000;
    const store = new SpeechStore(undefined, undefined, () => clock);
    store.set({ mode: 'silent' }, 'person-1');
    clock = 7000;
    store.set({ mode: 'chatty' });
    expect(store.get().mode).toBe('chatty');
    expect(store.chosenAt()).toBe(1000);
  });

  it('does not move for an empty choice', () => {
    const store = new SpeechStore(undefined, undefined, () => 4000);
    store.set({}, 'person-1');
    expect(store.chosenAt()).toBeUndefined();
  });

  it('is not made by reading the saved file back at a start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
    try {
      const file = path.join(dir, 'speech.json');
      const first = new SpeechStore(file, undefined, () => 1000);
      first.set({ mode: 'needed' }, 'person-1');
      expect(first.chosenAt()).toBe(1000);
      const again = new SpeechStore(file, undefined, () => 2000);
      expect(again.get().mode).toBe('needed');
      expect(again.chosenAt()).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
