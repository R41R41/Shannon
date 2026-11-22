import { StreamType, createAudioResource, type AudioPlayer, type AudioResource } from '@discordjs/voice';
import type { DiscordLeg } from './fanOutPlayer.js';

/**
 * The guild's AudioPlayer as the Discord side of the room's player (fanOutPlayer.ts; the mod's listeners are the other side). Raw 48 kHz
 * stereo s16le goes through `StreamType.Raw`, which needs @discordjs/opus or opusscript to encode (both are dependencies); there is no
 * ffmpeg step. The `SpeechPlayer` on top is built by the room, with the taps that follow what she says without being in the playback path:
 * `onSegment` (each sentence as it starts: the game subtitle) and `onSessionEnd` (the played audio of a finished session: the voice-only recording).
 * `inlineVolume` puts a volume stage in front of the encoder so a reply can be made quieter while it plays (`SpeechPlayer.duck`).
 */
export function createDiscordLeg(audioPlayer: AudioPlayer): DiscordLeg {
  return {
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
    createResource: (stream) => createAudioResource(stream, { inputType: StreamType.Raw, inlineVolume: true }),
  };
}
