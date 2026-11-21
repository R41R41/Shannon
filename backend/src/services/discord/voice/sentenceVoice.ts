/**
 * dc-voice: voice one sentence into a playback segment. The head's call voice first; when it fails before any
 * audio (HTTP error, timeout, unreadable), VOICEPEAK says that sentence instead. A stream that breaks after some audio
 * is kept as it is (saying the sentence again would double it).
 *
 * Except when the head's settings chose the call voice (its refusal says `noSubstitute`): the voice of the call is one of
 * her candidates, and VOICEPEAK is another person. That sentence is not said, and the reason goes to the log.
 */
import type { ShannonCoreVoiceClient } from '../../integration/shannonCoreVoiceClient.js';
import { wavToPcm48kStereo } from './pcm.js';
import type { SegmentWriter } from './speechPlayer.js';

export interface SentenceVoiceDeps {
  client: Pick<ShannonCoreVoiceClient, 'speech'>;
  /** VOICEPEAK: text -> WAV. */
  voicepeakWav: (text: string) => Promise<Buffer>;
  log?: (message: string) => void;
  /** Called at the first audio of a sentence: the head's name of the voice (when it says) and the ms from asking to that first sound. */
  onVoice?: (info: { voiceName?: string; firstChunkMs: number }) => void;
}

export type SentenceVoiceOutcome = 'head' | 'voicepeak' | 'dropped' | 'failed' | 'aborted';

export async function voiceSentence(
  deps: SentenceVoiceDeps,
  writer: SegmentWriter,
  spec: { text: string; voiceText?: string; style?: string; signal?: AbortSignal },
): Promise<SentenceVoiceOutcome> {
  try {
    const askedAt = performance.now();
    const speech = await deps.client.speech(spec.voiceText ?? spec.text, { style: spec.style, signal: spec.signal });
    if (speech.status === 'ok') {
      let bytes = 0;
      for await (const chunk of speech.chunks) {
        if (bytes === 0 && chunk.length > 0) {
          deps.onVoice?.({ ...(speech.voiceName ? { voiceName: speech.voiceName } : {}), firstChunkMs: performance.now() - askedAt });
        }
        bytes += chunk.length;
        writer.writeMono24k(chunk);
      }
      if (bytes > 0) {
        writer.end();
        return 'head';
      }
      if (spec.signal?.aborted) {
        writer.end();
        return 'aborted';
      }
      if (speech.noSubstitute) {
        deps.log?.(`speech returned no audio (voice=${speech.voiceName ?? '?'}); the call voice is chosen, so this sentence is dropped (not said in VOICEPEAK)`);
        writer.end();
        return 'dropped';
      }
      deps.log?.('speech returned no audio; using VOICEPEAK for this sentence');
    } else if (spec.signal?.aborted || speech.reason === 'aborted') {
      writer.end();
      return 'aborted';
    } else if (speech.noSubstitute) {
      deps.log?.(`speech unavailable (${speech.reason}${speech.httpStatus ? ` ${speech.httpStatus}` : ''}, voice=${speech.voiceName ?? '?'}, ${Array.from(spec.text).length} chars); `
        + 'the call voice is chosen, so this sentence is dropped (not said in VOICEPEAK)');
      writer.end();
      return 'dropped';
    } else {
      deps.log?.(`speech unavailable (${speech.reason}${speech.httpStatus ? ` ${speech.httpStatus}` : ''}); using VOICEPEAK for this sentence`);
    }
  } catch (error) {
    deps.log?.(`speech failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (spec.signal?.aborted) {
    writer.end();
    return 'aborted';
  }
  try {
    const wav = await deps.voicepeakWav(spec.text);
    const pcm = wavToPcm48kStereo(wav);
    if (pcm && pcm.length > 0) {
      writer.writeStereo48k(pcm);
      writer.end();
      return 'voicepeak';
    }
    deps.log?.('VOICEPEAK returned audio that could not be read');
  } catch (error) {
    deps.log?.(`VOICEPEAK failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  writer.end();
  return 'failed';
}
