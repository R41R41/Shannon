/**
 * mod-voice: Discord's receiver and the mod's as one. A person who speaks through the mod is not taken from Discord too; the call can be
 * absent, come and go, and nobody is left "speaking" when it goes.
 */
import { describe, expect, it } from 'vitest';
import { CompositeReceiver } from '../../src/services/discord/voice/compositeReceiver.js';
import { FakeReceiver } from '../helpers/dcVoiceFakes.js';

const options = { end: { behavior: 1, duration: 600 } };

function build(modActive: Set<string> = new Set()) {
  const mod = new FakeReceiver();
  const discord = new FakeReceiver();
  const composite = new CompositeReceiver({ mod: mod as never, isModActive: id => modActive.has(id) });
  const events: string[] = [];
  composite.speaking.on('start', (id: string) => events.push(`start ${id}`));
  composite.speaking.on('end', (id: string) => events.push(`end ${id}`));
  return { mod, discord, composite, events, modActive };
}

describe('CompositeReceiver', () => {
  it('works with the mod alone while there is no call', () => {
    const t = build();
    t.mod.speak('rai');
    t.mod.quiet('rai');
    expect(t.events).toEqual(['start rai', 'end rai']);
    t.composite.subscribe('rai', options);
    expect(t.mod.subscriptions.map(s => s.userId)).toEqual(['rai']);
  });

  it('passes both sides on and subscribes each person on the side they started on', () => {
    const t = build();
    t.composite.attachDiscord(t.discord as never);
    t.discord.speak('glico');
    t.mod.speak('yummy');
    expect(t.events).toEqual(['start glico', 'start yummy']);
    t.composite.subscribe('glico', options);
    t.composite.subscribe('yummy', options);
    expect(t.discord.subscriptions.map(s => s.userId)).toEqual(['glico']);
    expect(t.mod.subscriptions.map(s => s.userId)).toEqual(['yummy']);
  });

  it('leaves out the Discord input of somebody who speaks through the mod', () => {
    const t = build(new Set(['rai']));
    t.composite.attachDiscord(t.discord as never);
    t.discord.speak('rai'); // the same person, picked up by Discord too
    t.discord.quiet('rai');
    expect(t.events).toEqual([]);
    t.discord.speak('glico'); // somebody on Discord only is still heard
    t.discord.quiet('glico');
    expect(t.events).toEqual(['start glico', 'end glico']);
    // the person stops using the mod (mode off): Discord is theirs again
    t.modActive.delete('rai');
    t.discord.speak('rai');
    expect(t.events.at(-1)).toBe('start rai');
    t.composite.subscribe('rai', options);
    expect(t.discord.subscriptions.map(s => s.userId)).toEqual(['rai']);
  });

  it('tells everybody Discord thought was speaking that they stopped, when the call goes', () => {
    const t = build();
    t.composite.attachDiscord(t.discord as never);
    t.discord.speak('glico');
    t.discord.speak('yummy');
    t.discord.quiet('yummy');
    t.composite.detachDiscord();
    expect(t.events).toEqual(['start glico', 'start yummy', 'end yummy', 'end glico']);
    expect(t.composite.hasDiscord()).toBe(false);
    t.discord.speak('glico'); // the old receiver is not listened to any more
    expect(t.events).toHaveLength(4);
  });

  it('takes a new call in place of the old one', () => {
    const t = build();
    const next = new FakeReceiver();
    t.composite.attachDiscord(t.discord as never);
    t.composite.attachDiscord(next as never);
    t.discord.speak('a');
    next.speak('b');
    expect(t.events).toEqual(['start b']);
  });

  it('hands a person whose call is gone to the mod side (whose stream ends at once when nobody is speaking there)', () => {
    const t = build();
    t.composite.attachDiscord(t.discord as never);
    t.discord.speak('glico');
    t.composite.detachDiscord();
    t.composite.subscribe('glico', options);
    expect(t.discord.subscriptions).toHaveLength(0);
    expect(t.mod.subscriptions.map(s => s.userId)).toEqual(['glico']);
  });

  it('stops listening to both when it is disposed', () => {
    const t = build();
    t.composite.attachDiscord(t.discord as never);
    t.composite.dispose();
    t.discord.speak('a');
    t.mod.speak('b');
    expect(t.events).toEqual([]);
  });
});
