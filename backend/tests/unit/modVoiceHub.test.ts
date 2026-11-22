/**
 * mod-voice: the TCP end of the mod server's link, over a real socket on 127.0.0.1.
 */
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ModVoiceHub, type ModPerson } from '../../src/services/discord/voice/modVoiceHub.js';
import { FromBody, encodeFrame } from '../../src/services/discord/voice/modVoiceProtocol.js';
import { ModLinkSim, encodeAuth, encodeStart, parseHeard, parsePlayId, parseState, voicePcm } from '../helpers/modVoiceLinkSim.js';
import { sleep } from '../helpers/dcVoiceFakes.js';

const TOKEN = 't'.repeat(32);
const U1 = '12345678-90ab-cdef-1234-567890abcdef';
const U2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const dispose of disposables.splice(0)) await dispose(); });

async function startHub(token = TOKEN) {
  const warns: string[] = [];
  const hub = new ModVoiceHub({ port: 0, token: () => token, warn: line => warns.push(line), authTimeoutMs: 150 });
  const port = await hub.listen();
  const events: string[] = [];
  const people: ModPerson[] = [];
  hub.on('hello', (person, fresh) => { people.push(person); events.push(`hello ${person.name} ${fresh ? 'new' : 'again'} mode=${person.mode} mic=${person.micOk}`); });
  hub.on('mode', (person, before) => events.push(`mode ${person.name} ${before.mode}->${person.mode} mic ${before.micOk}->${person.micOk}`));
  hub.on('bye', person => events.push(`bye ${person.name}`));
  hub.on('start', (person, seq, flags) => events.push(`start ${person.name} ${seq} ${flags}`));
  hub.on('audio', (person, seq, pcm) => events.push(`audio ${person.name} ${seq} ${pcm.length}`));
  hub.on('end', (person, seq, rms, flags) => events.push(`end ${person.name} ${seq} ${rms} ${flags}`));
  hub.on('ack', (person, playId, ms) => events.push(`ack ${person.name} ${playId} ${ms}`));
  hub.on('lat', (person, seq, ms) => events.push(`lat ${person.name} ${seq} ${ms}`));
  hub.on('link', connected => events.push(`link ${connected}`));
  disposables.push(() => hub.close());
  return { hub, port, events, warns, people };
}

async function link(port: number, token: string | null = TOKEN) {
  const sim = await ModLinkSim.connect(port, token);
  disposables.push(() => sim.close());
  return sim;
}

describe('ModVoiceHub: who may link', () => {
  it('answers a good AUTH with AUTH_OK', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    expect(sim.authOk).toBe(true);
    expect(sim.frames[0]).toMatchObject({ kind: FromBody.AUTH_OK });
    expect(sim.frames[0]!.body).toEqual(Buffer.from([1]));
    expect(t.hub.linked()).toBe(true);
    expect(t.events).toContain('link true');
  });

  it('closes a link whose token is wrong, whose first frame is not AUTH, or that never says AUTH', async () => {
    const t = await startHub();
    const wrong = await link(t.port, 'x'.repeat(32));
    await wrong.waitFor(() => wrong.closed, 3_000, 'the close');
    const first = await link(t.port, null);
    first.send(encodeStart(U1, 1, 0));
    await first.waitFor(() => first.closed, 3_000, 'the close');
    const silent = await link(t.port, null);
    await silent.waitFor(() => silent.closed, 1_500, 'the auth timeout');
    expect(t.hub.linked()).toBe(false);
    expect(t.events).toEqual([]);
  });

  it('refuses everybody when the body has no usable token (too short)', async () => {
    const t = await startHub('short');
    const sim = await link(t.port, 'short');
    await sim.waitFor(() => sim.closed, 3_000, 'the close');
    expect(sim.authOk).toBe(false);
  });

  it('closes a link that sends a frame of an impossible length', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    const bad = Buffer.alloc(5);
    bad.writeUInt32BE(10_000_000, 0);
    sim.send(bad);
    await sim.waitFor(() => sim.closed, 3_000, 'the close');
    expect(t.hub.linked()).toBe(false);
  });

  it('lets the newest link replace the older one (the mod server restarted)', async () => {
    const t = await startHub();
    const first = await link(t.port);
    first.hello(U1, 'Rai1241');
    await first.waitFor(() => t.hub.persons().length === 1, 3_000, 'hello');
    const second = await link(t.port);
    await first.waitFor(() => first.closed, 3_000, 'the old link to be closed');
    expect(second.closed).toBe(false);
    expect(t.hub.persons()).toEqual([]);
    expect(t.events.filter(e => e.startsWith('bye'))).toEqual(['bye Rai1241']);
  });

  it('refuses a port that is already taken', async () => {
    const taken = net.createServer();
    await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve));
    const port = (taken.address() as net.AddressInfo).port;
    disposables.push(() => new Promise<void>(resolve => taken.close(() => resolve())));
    const hub = new ModVoiceHub({ port, token: () => TOKEN });
    await expect(hub.listen()).rejects.toThrow();
  });
});

describe('ModVoiceHub: people and what they send', () => {
  it('keeps who is there, their mode and mic, and tells what changes', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    sim.hello(U1, 'Rai1241', 1, true);
    sim.hello(U2, 'yummy34', 0, false);
    await sim.waitFor(() => t.hub.persons().length === 2, 3_000, 'both hello');
    t.people[0]!.id = 'd-rai';
    t.people[1]!.id = 'mc:yummy';
    expect(t.hub.modActive('d-rai')).toBe(true);
    expect(t.hub.modHearing('d-rai')).toBe(true);
    expect(t.hub.modActive('mc:yummy')).toBe(false); // mode off
    expect(t.hub.modHearing('mc:yummy')).toBe(false);
    sim.setMode(U2, 2, false);
    await sim.waitFor(() => t.events.some(e => e.startsWith('mode yummy34')), 3_000, 'mode');
    expect(t.hub.modActive('mc:yummy')).toBe(false); // no working mic
    expect(t.hub.modHearing('mc:yummy')).toBe(true); // but she may be heard through the mod
    sim.setMode(U2, 2, true);
    await sim.waitFor(() => t.hub.modActive('mc:yummy'), 3_000, 'mic ok');
    sim.hello(U1, 'Rai1241', 2, true); // a repeated HELLO
    await sim.waitFor(() => t.events.includes('hello Rai1241 again mode=2 mic=true'), 3_000, 'repeated hello');
    expect(t.hub.personById('d-rai')!.mode).toBe(2);
    sim.bye(U1);
    await sim.waitFor(() => t.events.includes('bye Rai1241'), 3_000, 'bye');
    expect(t.hub.persons().map(p => p.name)).toEqual(['yummy34']);
    expect(t.events.slice(0, 2)).toEqual(['link true', 'hello Rai1241 new mode=1 mic=true']);
  });

  it('turns START / AUDIO / END / ACK / LAT into events, and ignores people who never said HELLO', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    sim.hello(U1, 'Rai1241');
    await sim.speak(U1, voicePcm(300, 1), { seq: 5, directed: true, speed: 100 });
    sim.send(encodeFrame(0x7e, Buffer.from('a newer mod may send more')));
    await sim.speak(U2, voicePcm(100, 1), { seq: 9 }); // U2 is a stranger
    await sim.waitFor(() => t.events.some(e => e.startsWith('end Rai1241')), 3_000, 'end');
    await sleep(30);
    expect(t.events.filter(e => /Rai1241 \d/.test(e))).toEqual(['start Rai1241 5 1', 'audio Rai1241 5 3200', 'audio Rai1241 5 3200', 'audio Rai1241 5 3200', expect.stringMatching(/^end Rai1241 5 \d+ 0$/)]);
    expect(t.events.some(e => e.includes('9'))).toBe(false);
    expect(t.hub.linked()).toBe(true);
  });

  it('sends state, heard, and the playback frames to the link', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    t.hub.sendState(U1, 2);
    t.hub.sendHeard(U1, false, 0, 'ねえ');
    t.hub.sendPlayStart(4, 1, [U1, U2]);
    t.hub.sendPlayAudio(4, 0, Buffer.alloc(2400, 1));
    t.hub.sendPlayEnd(4);
    t.hub.sendPlayFlush(4);
    await sim.waitFor(() => sim.frames.length >= 7, 3_000, 'the frames');
    const bodies = sim.frames.slice(1);
    expect(bodies.map(f => f.kind)).toEqual([FromBody.STATE, FromBody.HEARD, FromBody.PLAY_START, FromBody.PLAY_AUDIO, FromBody.PLAY_END, FromBody.PLAY_FLUSH]);
    expect(parseState(bodies[0]!.body)).toEqual({ uuid: U1, state: 2 });
    expect(parseHeard(bodies[1]!.body)).toEqual({ uuid: U1, answered: false, reason: 0, text: 'ねえ' });
    expect(parsePlayId(bodies[4]!.body)).toBe(4);
    expect(sim.playbacks()).toMatchObject([{ playId: 4, listeners: [U1, U2], flushedAt: expect.any(Number), endedAt: expect.any(Number) }]);
  });

  it('sends nothing, and does not fail, when no link is there', async () => {
    const t = await startHub();
    expect(() => { t.hub.sendState(U1, 1); t.hub.sendPlayAudio(1, 0, Buffer.alloc(10)); }).not.toThrow();
    const sim = await link(t.port);
    sim.close();
    await sim.waitFor(() => !t.hub.linked(), 3_000, 'the link to be gone');
    expect(() => t.hub.sendHeard(U1, true, 0, 'x')).not.toThrow();
  });

  it('says "bye" for everybody and "link false" when the link closes', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    sim.hello(U1, 'Rai1241');
    sim.hello(U2, 'yummy34');
    await sim.waitFor(() => t.hub.persons().length === 2, 3_000, 'hellos');
    sim.close();
    await sim.waitFor(() => !t.hub.linked(), 3_000, 'the link to be gone');
    expect(t.events.slice(-3)).toEqual(['bye Rai1241', 'bye yummy34', 'link false']);
    expect(t.hub.persons()).toEqual([]);
  });

  it('sends a raw AUTH frame again later without harm (ignored)', async () => {
    const t = await startHub();
    const sim = await link(t.port);
    sim.send(encodeAuth(TOKEN));
    sim.hello(U1, 'Rai1241');
    await sim.waitFor(() => t.hub.persons().length === 1, 3_000, 'hello after a second AUTH');
    expect(t.hub.linked()).toBe(true);
  });
});
