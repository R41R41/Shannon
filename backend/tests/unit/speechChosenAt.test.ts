import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSpeechFile, SpeechStore } from '../../src/services/common/speechMode.js';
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

  it('is kept with the way she speaks, so a restart of the body keeps it; reading it back is not a new choice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
    try {
      const file = path.join(dir, 'speech.json');
      const first = new SpeechStore(file, undefined, () => 1000);
      first.set({ mode: 'needed' }, 'person-1');
      expect(first.chosenAt()).toBe(1000);
      const again = new SpeechStore(file, undefined, () => 2000);
      expect(again.get().mode).toBe('needed');
      expect(again.chosenAt()).toBe(1000);
      expect(sinkOf(again).room().speechChosenAt).toBe(1000);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 1, mode: 'needed', chosenAt: 1000 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the same way chosen again is kept too (nothing she does changes, the time does), and a put-back by the body keeps the time of the choice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
    try {
      const file = path.join(dir, 'speech.json');
      let clock = 1000;
      const store = new SpeechStore(file, undefined, () => clock);
      store.set({ mode: 'silent' }, 'person-1');
      clock = 9000;
      store.set({ mode: 'silent' }, 'person-1');
      expect(new SpeechStore(file, undefined, () => 9500).chosenAt()).toBe(9000);
      clock = 12_000;
      store.set({ mode: 'chatty' });
      const read = new SpeechStore(file, undefined, () => 12_500);
      expect(read.get().mode).toBe('chatty');
      expect(read.chosenAt()).toBe(9000);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('a file from before the time was kept has none (the write time of the file is not a choice); a time in the future or not a number is dropped; the way she speaks still reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
    try {
      const file = path.join(dir, 'speech.json');
      fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'needed', rate: 'high', at: 900 }));
      const old = new SpeechStore(file, undefined, () => 1000);
      expect(old.get()).toEqual({ mode: 'needed', rate: 'high' });
      expect(old.chosenAt()).toBeUndefined();
      expect(sinkOf(old).room()).not.toHaveProperty('speechChosenAt');
      for (const bad of [5000, 'soon', null]) {
        fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'needed', rate: 'high', at: 900, chosenAt: bad }));
        expect(new SpeechStore(file, undefined, () => 1000).chosenAt()).toBeUndefined();
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the file a new body writes still reads as before for a body that does not know the time (the same fields, one more)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
    try {
      const file = path.join(dir, 'speech.json');
      new SpeechStore(file, undefined, () => 1000).set({ mode: 'silent', rate: 'low' }, 'person-1');
      // What the version before read: version, mode, rate, at (names and kinds unchanged).
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect([raw.version, raw.mode, raw.rate, raw.at]).toEqual([1, 'silent', 'low', 1000]);
      expect(readSpeechFile(file, 1500)).toEqual({ mode: 'silent', rate: 'low' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
