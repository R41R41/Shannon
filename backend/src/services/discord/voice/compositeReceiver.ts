/**
 * mod-voice: Discord's receiver and the mod's, as one `ReceiverLike` for the room.
 *
 * `speaking` start/end come from both. A person who speaks through the mod (`isModActive`) is not taken from Discord as well: that side's
 * start, end and audio are left out, so one voice is never heard twice. `subscribe` goes to the side the person last started on. The Discord
 * side may be absent (nobody in the call) or come and go (`attachDiscord`/`detachDiscord`): the room is not rebuilt for it. When it goes,
 * everybody Discord thought was speaking is told to have stopped, so the speaker tracker does not hold a voice for good.
 */
import { EventEmitter } from 'node:events';
import type { ReceiverLike, StreamLike } from './utteranceCollector.js';

type Side = 'discord' | 'mod';

export interface CompositeReceiverOptions {
  /** The mod's receiver (`ModReceiver`); its `speaking` events are passed on as they are. */
  mod: ReceiverLike;
  /** The person speaks through the mod now: their Discord input is not taken. */
  isModActive: (userId: string) => boolean;
}

export class CompositeReceiver implements ReceiverLike {
  readonly speaking = new EventEmitter();
  private discord: ReceiverLike | null = null;
  private discordOffs: Array<() => void> = [];
  private readonly discordSpeaking = new Set<string>();
  private readonly side = new Map<string, Side>();
  private readonly modOffs: Array<() => void> = [];
  private disposed = false;

  constructor(private readonly options: CompositeReceiverOptions) {
    const onModStart = (userId: string) => { this.side.set(userId, 'mod'); this.speaking.emit('start', userId); };
    const onModEnd = (userId: string) => { this.speaking.emit('end', userId); };
    options.mod.speaking.on('start', onModStart);
    options.mod.speaking.on('end', onModEnd);
    this.modOffs.push(
      () => options.mod.speaking.off('start', onModStart),
      () => options.mod.speaking.off('end', onModEnd),
    );
  }

  hasDiscord(): boolean { return this.discord !== null; }

  attachDiscord(receiver: ReceiverLike): void {
    if (this.disposed) return;
    this.detachDiscord();
    const onStart = (userId: string) => {
      if (this.options.isModActive(userId)) return;
      this.discordSpeaking.add(userId);
      this.side.set(userId, 'discord');
      this.speaking.emit('start', userId);
    };
    const onEnd = (userId: string) => {
      if (!this.discordSpeaking.delete(userId)) return; // its start was left out
      this.speaking.emit('end', userId);
    };
    receiver.speaking.on('start', onStart);
    receiver.speaking.on('end', onEnd);
    this.discord = receiver;
    this.discordOffs = [() => receiver.speaking.off('start', onStart), () => receiver.speaking.off('end', onEnd)];
  }

  detachDiscord(): void {
    for (const off of this.discordOffs.splice(0)) off();
    this.discord = null;
    for (const userId of [...this.discordSpeaking]) {
      this.discordSpeaking.delete(userId);
      this.speaking.emit('end', userId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.detachDiscord();
    this.disposed = true;
    for (const off of this.modOffs.splice(0)) off();
    this.speaking.removeAllListeners();
  }

  subscribe(userId: string, options: { end: { behavior: number; duration: number } }): StreamLike {
    if (this.side.get(userId) === 'mod' || !this.discord) return this.options.mod.subscribe(userId, options);
    return this.discord.subscribe(userId, options);
  }
}
