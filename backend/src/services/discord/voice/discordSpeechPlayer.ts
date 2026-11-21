import { StreamType, createAudioResource, type AudioPlayer, type AudioResource } from '@discordjs/voice';
import { SpeechPlayer, type SpeechPlayerDeps } from './speechPlayer.js';

/**
 * The guild's AudioPlayer behind `SpeechPlayer`. Raw 48 kHz stereo s16le goes through `StreamType.Raw`, which needs
 * @discordjs/opus or opusscript to encode (both are dependencies); there is no ffmpeg step.
 * `inlineVolume` puts a volume stage in front of the encoder so a reply can be made quieter while it plays (`SpeechPlayer.duck`).
 */
/**
 * `taps` are the two ways to follow what she says without being in the playback path: `onSegment` (each sentence as it starts: the game
 * subtitle) and `onSessionEnd` (the played audio of a finished session: the voice-only recording).
 */
export function createDiscordSpeechPlayer(audioPlayer: AudioPlayer, taps: Pick<SpeechPlayerDeps, 'onSegment' | 'onSessionEnd'> = {}): SpeechPlayer {
  return new SpeechPlayer({
    ...taps,
    port: {
      play: (resource) => { audioPlayer.play(resource as AudioResource); },
      stop: (force) => { audioPlayer.stop(force); },
      onStateChange: (listener) => {
        const handler = (_old: { status: string }, next: { status: string }) => listener(next.status);
        audioPlayer.on('stateChange', handler);
        return () => { audioPlayer.off('stateChange', handler); };
      },
      onError: (listener) => {
        audioPlayer.on('error', listener);
        return () => { audioPlayer.off('error', listener); };
      },
    },
    createResource: (stream) => createAudioResource(stream, { inputType: StreamType.Raw, inlineVolume: true }),
  });
}
