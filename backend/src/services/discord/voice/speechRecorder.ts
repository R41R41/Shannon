/**
 * dc-voice: Shannon's own voice as files, apart from the mixed Discord audio.
 *
 * One WAV per playback session (a reply, a mouth line), 24 kHz mono s16le, holding only what was really played (a cut
 * session ends where it was cut). The file name carries the wall-clock start in UTC to the millisecond, so a video
 * editor can place each file by its name against any recording that has a known start; `index.jsonl` in the same
 * folder has one line per file (start, end, kind, how it ended, the words) for the same purpose.
 *
 * Why one file per session and not one long track: silence between lines is not stored (a 2-hour call with her talking
 * about a fifth of the time is about 70 MB, where a gap-filled track would be 330 MB at the same rate), a cut or broken
 * session cannot damage anything else, and the start time of every line is exact instead of being counted in samples.
 * Without a folder nothing is written. After `maxBytes` (the folder's existing size counts) no more is written.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { makeWav } from './pcm.js';
import type { SessionAudio } from './speechPlayer.js';

export interface SpeechRecorderOptions {
  dir: string;
  maxBytes: number;
  log?: (line: string) => void;
  fs?: Pick<typeof fsp, 'mkdir' | 'writeFile' | 'appendFile' | 'readdir' | 'stat'>;
}

/** 48 kHz stereo s16le -> 24 kHz mono s16le (every two frames averaged into one sample). */
export function pcm48kStereoTo24kMono(pcm: Buffer): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const samples = Math.floor(frames / 2);
  const out = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const at = i * 8;
    const sum = pcm.readInt16LE(at) + pcm.readInt16LE(at + 2) + pcm.readInt16LE(at + 4) + pcm.readInt16LE(at + 6);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / 4))), i * 2);
  }
  return out;
}

/** `2026-11-29T05-12-33.412Z`: sortable, no characters Windows refuses. */
export function recordingStamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/:/g, '-');
}

export interface SpeechRecorder {
  /** For `SpeechPlayerDeps.onSessionEnd`. */
  handle(audio: SessionAudio): void;
  /** Resolves when everything handed over so far has been written (tests, shutdown). */
  idle(): Promise<void>;
}

/** The recorder, or null when no folder is set. */
export function createSpeechRecorder(options: SpeechRecorderOptions | null): SpeechRecorder | null {
  if (!options || !options.dir) return null;
  const fs = options.fs ?? fsp;
  let used: number | null = null;
  let announcedFull = false;
  let chain: Promise<void> = Promise.resolve();

  const folderBytes = async (): Promise<number> => {
    let total = 0;
    try {
      for (const name of await fs.readdir(options.dir)) {
        try { total += (await fs.stat(path.join(options.dir, name))).size; } catch { /* gone meanwhile */ }
      }
    } catch { /* the folder does not exist yet */ }
    return total;
  };

  const write = async (audio: SessionAudio): Promise<void> => {
    await fs.mkdir(options.dir, { recursive: true });
    used ??= await folderBytes();
    const wav = makeWav(pcm48kStereoTo24kMono(audio.pcm), 24_000, 1);
    if (used + wav.length > options.maxBytes) {
      if (!announcedFull) { announcedFull = true; options.log?.(`[DcVoice] voice recording stopped: ${options.dir} reached its size limit`); }
      return;
    }
    const file = `shannon-voice_${recordingStamp(audio.startedAt)}_${audio.kind}.wav`;
    await fs.writeFile(path.join(options.dir, file), wav);
    const line = `${JSON.stringify({
      file, kind: audio.kind, startedAt: new Date(audio.startedAt).toISOString(), startedAtMs: audio.startedAt,
      endedAtMs: audio.endedAt, playedMs: audio.playedMs, reason: audio.reason, text: audio.spokenText,
    })}\n`;
    await fs.appendFile(path.join(options.dir, 'index.jsonl'), line);
    used += wav.length + line.length;
  };

  return {
    handle(audio) {
      // One after another, so the byte count and the index stay in order; a failure is logged and the next one still goes.
      chain = chain.then(() => write(audio)).catch((error) => {
        options.log?.(`[DcVoice] voice recording failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    idle: () => chain,
  };
}

