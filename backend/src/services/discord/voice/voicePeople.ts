/**
 * mod-voice: who a person at the mod is, for the head.
 *
 * The head keeps one id per person (its owner check and the "alone / shared" count depend on the ids being the same everywhere), so a person
 * who is on Discord too must carry their Discord id, whichever way they speak. A Minecraft name is looked up in the body's table of Discord
 * names and then among the guild's members; found: the Discord id. Not found: `mc:<uuid>`, which the head accepts as an id and which is the
 * same for that person from then on.
 */
export interface VoicePeopleDeps {
  /** The Discord names the body's table knows for a Minecraft name (`MinebotConfig.resolveDiscordNames`). */
  discordNamesFor: (minecraftName: string) => string[];
  /** The id of the guild member whose name (display name or user name) is one of these, compared in lower case. */
  findDiscordId: (lowerCaseNames: string[]) => string | undefined;
}

export const MOD_ID_PREFIX = 'mc:';

export function modOnlyId(uuid: string): string { return `${MOD_ID_PREFIX}${uuid}`; }

export class VoicePeople {
  constructor(private readonly deps: VoicePeopleDeps) {}

  /** The id for this person. Looked up again at each call (the guild's member list can fill in after a start). */
  identify(uuid: string, minecraftName: string): string {
    const names = this.deps.discordNamesFor(minecraftName).map(name => name.trim().toLowerCase()).filter(Boolean);
    const found = names.length > 0 ? this.deps.findDiscordId(names) : undefined;
    return found ?? modOnlyId(uuid);
  }
}
