/**
 * mod-voice: one voice room's ears and mouth, with or without a Discord call.
 *
 * The room's receiver is the Discord one and the mod's put together (`CompositeReceiver`), its player is the Discord AudioPlayer and the mod's
 * listeners at once (`FanOutPlayer`). The conversation session (`DcVoiceGuildSession`) is built on those two and does not know which side a
 * person is on. Discord comes and goes (`attachDiscord`, `detachDiscord`) while the room and its conversation stay; a mod person is admitted
 * when the mod says HELLO and released at BYE. This class also decides who hears her where:
 *   - a person at the mod who is in the Discord call with working ears hears her in Discord, not twice (except while she is in the game, below);
 *   - everybody else at the mod (not in the call, or deaf in it) hears her through the mod;
 *   - nobody to hear: the mouth is not attached, so a line is turned away rather than voiced for nobody.
 * While her body is in the game and somebody here uses the mod's voice, the conversation moves to the mod (`shannonSuppressesOpenMic`): the call's
 * open microphones are not listened to (push-to-talk still is), and she is heard through the mod by everybody who can, in the call only by
 * those who cannot. An empty room (no call, nobody at the mod) is closed after `idleCloseMs`.
 */
import type { ModPerson, ModVoiceHub } from './modVoiceHub.js';
import { HeardReason, type ModState } from './modVoiceProtocol.js';
import { ModReceiver } from './modVoiceReceiver.js';
import type { ModVoiceLimits } from './modVoiceLimits.js';
import { CompositeReceiver } from './compositeReceiver.js';
import { FanOutPlayer, type DiscordLeg, type ModAudioOut, type ModSinkOptions } from './fanOutPlayer.js';
import { SpeechPlayer, type SpeechPlayerDeps } from './speechPlayer.js';
import type { VoicePeople } from './voicePeople.js';
import type { ReceiverLike } from './utteranceCollector.js';

/** Whether a Discord member can hear the call: neither deafened by the server nor by themselves. */
export const canHearCall = (voice: { deaf?: boolean | null; selfDeaf?: boolean | null }): boolean => !voice.deaf && !voice.selfDeaf;

export interface DiscordAttach {
  receiver: ReceiverLike;
  /** The Discord voice channel's id. */
  voiceChannelId: string;
  leg: DiscordLeg;
  /** The people (not bots) in the Discord call. */
  humanIds: () => string[];
  /** In the call and neither self- nor server-deafened. */
  hasLiveEars: (id: string) => boolean;
}

export interface ModVoiceRoomOptions {
  hub: ModVoiceHub;
  limits: ModVoiceLimits;
  people: VoicePeople;
  guildId: string;
  /** `discord:<guild>:<text channel>`, the conversation this room serves (for logs). */
  conversationId: string;
  /** The tap for the game subtitle and the recorder (`SpeechPlayer`'s). */
  taps?: Pick<SpeechPlayerDeps, 'onSegment' | 'onSessionEnd'>;
  /** A display name for a Minecraft name (the body's table), for a mod person who is not on Discord. */
  displayNameOf?: (minecraftName: string) => string;
  /** The room has had nobody for `idleCloseMs`: whoever owns it closes it. */
  onIdle?: () => void;
  idleCloseMs?: number;
  sink?: ModSinkOptions;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

/** The session side of the room that this talks to (a `DcVoiceGuildSession`). */
interface SessionLike { setAudience(present: boolean): void }

export class ModVoiceRoom {
  readonly modReceiver: ModReceiver;
  readonly receiver: CompositeReceiver;
  readonly fan: FanOutPlayer;
  readonly player: SpeechPlayer;
  private discord: DiscordAttach | null = null;
  private session: SessionLike | null = null;
  /** uuid -> id of the mod people this room has taken. */
  private readonly members = new Map<string, string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private shannonInGame = false;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly options: ModVoiceRoomOptions) {
    const { hub } = options;
    // Before the receiver sees the START: the id it takes the utterance under is the one looked up now.
    this.offs.push(hub.on('start', (person) => this.refreshId(person)));
    this.modReceiver = new ModReceiver({
      hub,
      owns: (uuid) => this.members.has(uuid),
      limits: options.limits,
      onLimited: (person, reason) => {
        options.warn?.(`[ModVoice] ${person.name} held by a limit (${reason})`);
        if (reason === 'rest') hub.sendHeard(person.uuid, false, HeardReason.RateLimited, '');
      },
      log: options.log,
    });
    this.receiver = new CompositeReceiver({ mod: this.modReceiver, isModActive: (id) => this.isModActive(id) });
    const out: ModAudioOut = {
      listeners: () => this.hearingIds(),
      start: (playId, gain, ids) => hub.sendPlayStart(playId, gain, ids.map(id => this.uuidOf(id)).filter((uuid): uuid is string => uuid !== undefined)),
      audio: (playId, seq, pcm) => hub.sendPlayAudio(playId, seq, pcm),
      end: (playId) => hub.sendPlayEnd(playId),
      flush: (playId) => hub.sendPlayFlush(playId),
    };
    this.fan = new FanOutPlayer({ mod: out, discordHumans: () => (this.shannonSuppressesOpenMic() ? this.discordOnlyHumans() : this.discord?.humanIds().length ?? 0), sink: options.sink });
    this.player = new SpeechPlayer({ port: this.fan.port, createResource: this.fan.createResource, ...(options.taps ?? {}) });
    this.offs.push(this.player.onSpeakingChange((speaking) => {
      const state: ModState = speaking ? 3 : 0;
      for (const id of this.hearingIds()) this.sendState(id, state);
    }));
    this.offs.push(hub.on('bye', (person) => this.release(person.uuid)));
    this.offs.push(hub.on('mode', () => this.updateAudience()));
    this.offs.push(hub.on('lat', (person, seq, ms) => options.log?.(`[ModVoice] lat ${person.name} seq=${seq} endToFirstSoundMs=${ms}`)));
    this.armIdleTimer();
  }

  get guildId(): string { return this.options.guildId; }

  get conversationId(): string { return this.options.conversationId; }

  /** What the head is told as the voice channel: the Discord call's while it is attached, else one for the mod's own room (the head does not read it). */
  voiceChannelId(): string { return this.discord?.voiceChannelId ?? `mod:${this.options.guildId}`; }

  /** The conversation session built on this room's receiver and player. */
  bindSession(session: SessionLike): void {
    this.session = session;
    session.setAudience(this.hasAudience());
  }

  // ── Discord side ──────────────────────────────────────────────────────────

  attachDiscord(attach: DiscordAttach): void {
    if (this.disposed) return;
    this.discord = attach;
    this.receiver.attachDiscord(attach.receiver);
    this.fan.attachDiscord(attach.leg);
    for (const uuid of [...this.members.keys()]) {
      const person = this.options.hub.person(uuid);
      if (person) this.refreshId(person);
    }
    this.clearIdleTimer();
    this.updateAudience();
  }

  detachDiscord(): void {
    if (!this.discord) return;
    this.receiver.detachDiscord();
    this.fan.detachDiscord();
    this.discord = null;
    this.updateAudience();
    this.armIdleTimer();
  }

  hasDiscord(): boolean { return this.discord !== null; }

  // ── mod people ────────────────────────────────────────────────────────────

  /** Takes a person who said HELLO into this room (their id is set here). */
  admit(person: ModPerson): void {
    if (this.disposed) return;
    person.id = this.options.people.identify(person.uuid, person.name);
    this.members.set(person.uuid, person.id);
    this.clearIdleTimer();
    this.updateAudience();
  }

  /**
   * Looks a person up again. One that joined before the guild's member list could name them is `mc:<uuid>`; once the list can, they are
   * their Discord id, or the head sees two people (and the call's own input of the same person would be taken as well).
   */
  refreshId(person: ModPerson): void {
    if (this.disposed) return;
    const before = this.members.get(person.uuid);
    if (before === undefined) return;
    const id = this.options.people.identify(person.uuid, person.name);
    if (id === before) return;
    this.modReceiver.cancelId(before);
    person.id = id;
    this.members.set(person.uuid, id);
    this.options.log?.(`[ModVoice] ${person.name} is ${id} from now on (was ${before})`);
  }

  release(uuid: string): void {
    if (!this.members.delete(uuid)) return;
    this.updateAudience();
    this.armIdleTimer();
  }

  owns(uuid: string): boolean { return this.members.has(uuid); }

  hasModPeople(): boolean { return this.members.size > 0; }

  /** Somebody here has the mod's voice on (mode not off): the conversation can move to the mod. */
  hasModVoicePeople(): boolean {
    for (const uuid of this.members.keys()) if ((this.options.hub.person(uuid)?.mode ?? 0) !== 0) return true;
    return false;
  }

  // ── her body in the game ──────────────────────────────────────────────────

  /** Whether her body is in the game server now (the watcher's flag; the room reads it live). */
  setShannonInGame(inGame: boolean): void { this.shannonInGame = inGame; }

  /**
   * The call's open microphones are not listened to: she is in the game and somebody in this room has the mod's voice on. Only this room: a room
   * with nobody at the mod keeps listening to its call as before (nobody could hear it otherwise).
   */
  shannonSuppressesOpenMic(): boolean { return this.shannonInGame && this.hasModVoicePeople(); }

  /** The people in the Discord call who are not heard through the mod (they have no mod voice on). */
  discordOnlyHumans(): number {
    const viaMod = new Set<string>();
    for (const [uuid, id] of this.members) if ((this.options.hub.person(uuid)?.mode ?? 0) !== 0) viaMod.add(id);
    return (this.discord?.humanIds() ?? []).filter(id => !viaMod.has(id)).length;
  }

  /** How many people are in the Discord call (not bots). */
  discordHumanCount(): number { return this.discord?.humanIds().length ?? 0; }

  /** The mod's own name for this id (a Minecraft name), when it is a mod person of this room. */
  minecraftNameOf(id: string): string | undefined {
    const uuid = this.uuidOf(id);
    return uuid ? this.options.hub.person(uuid)?.name : undefined;
  }

  /** What to call a mod person who is not on Discord (the head sees this as the display name). */
  modDisplayName(id: string): string | undefined {
    const name = this.minecraftNameOf(id);
    return name === undefined ? undefined : this.options.displayNameOf?.(name) ?? name;
  }

  /** The person speaks through the mod: connected, mode not off, mic open. */
  isModActive(id: string): boolean {
    const uuid = this.uuidOf(id);
    return uuid !== undefined && this.options.hub.modActive(id);
  }

  /** Everybody in the room: the Discord call's people and the mod's (mode not off), each once. */
  humanIds(): string[] {
    const ids = new Set<string>(this.discord?.humanIds() ?? []);
    for (const [uuid, id] of this.members) {
      const person = this.options.hub.person(uuid);
      if (person && person.mode !== 0) ids.add(id);
    }
    return [...ids];
  }

  /** Who hears her through the mod if she speaks now. */
  hearingIds(): string[] {
    const ids: string[] = [];
    for (const [uuid, id] of this.members) {
      const person = this.options.hub.person(uuid);
      if (!person || person.mode === 0) continue;
      if (!this.shannonSuppressesOpenMic() && this.discord?.hasLiveEars(id)) continue; // she is heard in the call (not while the conversation has moved to the mod)
      ids.push(id);
    }
    return ids;
  }

  hasAudience(): boolean { return this.discord !== null || this.hearingIds().length > 0; }

  // ── what goes back to a person ────────────────────────────────────────────

  turnState(userId: string, state: 'listening' | 'thinking' | 'idle'): void {
    this.sendState(userId, state === 'listening' ? 1 : state === 'thinking' ? 2 : 0);
  }

  unanswered(heard: { userId: string; text: string }, reason: 'not_addressed' | 'dropped' | 'rate_limited'): void {
    const uuid = this.uuidOf(heard.userId);
    if (!uuid) return;
    const code = reason === 'not_addressed' ? HeardReason.NotAddressed : reason === 'dropped' ? HeardReason.Dropped : HeardReason.RateLimited;
    this.options.hub.sendHeard(uuid, false, code, heard.text);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    for (const off of this.offs.splice(0)) off();
    this.receiver.dispose();
    this.modReceiver.dispose();
    this.fan.dispose();
    this.members.clear();
    this.discord = null;
    this.session = null;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private uuidOf(id: string): string | undefined {
    for (const [uuid, memberId] of this.members) if (memberId === id) return uuid;
    return undefined;
  }

  private sendState(id: string, state: ModState): void {
    const uuid = this.uuidOf(id);
    if (uuid) this.options.hub.sendState(uuid, state);
  }

  private updateAudience(): void {
    this.session?.setAudience(this.hasAudience());
  }

  private armIdleTimer(): void {
    if (this.disposed || this.discord || this.members.size > 0 || this.idleTimer || !this.options.onIdle) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.discord && this.members.size === 0) this.options.onIdle?.();
    }, this.options.idleCloseMs ?? 10 * 60_000);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }
}
