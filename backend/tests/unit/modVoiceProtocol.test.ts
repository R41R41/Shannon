/**
 * mod-voice: the frames of the link between the UI mod's server side and the body, byte by byte. The expected hex strings below are the
 * promise both sides build to (u32 length of kind+body, u8 kind, body; big-endian).
 */
import { describe, expect, it } from 'vitest';
import {
  FrameDecoder, MOD_MAX_FRAME_BYTES, encodeAuthOk, encodeFrame, encodeHeard, encodePlayAudio, encodePlayEnd, encodePlayFlush, encodePlayStart,
  encodeState, parseAck, parseAudio, parseBye, parseEnd, parseHello, parseLat, parseMode, parseStart, uuidToBuffer, uuidToString,
} from '../../src/services/discord/voice/modVoiceProtocol.js';
import { encodeAck, encodeAudio, encodeAuth, encodeBye, encodeEnd, encodeHello, encodeLat, encodeModeChange, encodeStart } from '../helpers/modVoiceLinkSim.js';

const U1 = '12345678-90ab-cdef-1234-567890abcdef';
const U2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const U1_HEX = '1234567890abcdef1234567890abcdef';
const U2_HEX = 'aaaaaaaabbbbccccddddeeeeeeeeeeee';

describe('mod-voice frames: the exact bytes', () => {
  it('mod server -> body', () => {
    expect(encodeAuth('tok').toString('hex')).toBe('00000004' + '01' + '746f6b');
    expect(encodeHello(U1, 'Rai1241', 1, true).toString('hex')).toBe('0000001b' + '02' + U1_HEX + '07' + '52616931323431' + '01' + '01');
    expect(encodeModeChange(U1, 2, false).toString('hex')).toBe('00000013' + '03' + U1_HEX + '02' + '00');
    expect(encodeBye(U1).toString('hex')).toBe('00000011' + '04' + U1_HEX);
    expect(encodeStart(U1, 7, 1).toString('hex')).toBe('00000016' + '05' + U1_HEX + '00000007' + '01');
    const pcm = Buffer.alloc(3200, 1);
    const audio = encodeAudio(U1, 7, pcm);
    expect(audio.subarray(0, 25).toString('hex')).toBe('00000c95' + '06' + U1_HEX + '00000007');
    expect(audio.length).toBe(4 + 1 + 16 + 4 + 3200);
    expect(encodeEnd(U1, 7, 1234, 0).toString('hex')).toBe('00000018' + '07' + U1_HEX + '00000007' + '04d2' + '00');
    expect(encodeAck(U1, 3, 500).toString('hex')).toBe('00000019' + '08' + U1_HEX + '00000003' + '000001f4');
    expect(encodeLat(U1, 7, 4200).toString('hex')).toBe('00000019' + '09' + U1_HEX + '00000007' + '00001068');
  });

  it('body -> mod server', () => {
    expect(encodeAuthOk().toString('hex')).toBe('00000002' + '81' + '01');
    expect(encodeState(U1, 3).toString('hex')).toBe('00000012' + '82' + U1_HEX + '03');
    expect(encodePlayStart(3, 1, [U1, U2]).toString('hex')).toBe('0000002a' + '83' + '00000003' + '3f800000' + '02' + U1_HEX + U2_HEX);
    expect(encodePlayStart(9, 0.5, []).toString('hex')).toBe('0000000a' + '83' + '00000009' + '3f000000' + '00');
    const pcm = Buffer.alloc(2400, 2);
    const audio = encodePlayAudio(3, 12, pcm);
    expect(audio.subarray(0, 13).toString('hex')).toBe('00000969' + '84' + '00000003' + '0000000c');
    expect(audio.length).toBe(4 + 1 + 8 + 2400);
    expect(encodePlayEnd(3).toString('hex')).toBe('00000005' + '85' + '00000003');
    expect(encodePlayFlush(3).toString('hex')).toBe('00000005' + '86' + '00000003');
    expect(encodeHeard(U1, false, 0, 'ね').toString('hex')).toBe('00000016' + '88' + U1_HEX + '00' + '00' + 'e381ad');
    expect(encodeHeard(U1, true, 0x10, '').toString('hex')).toBe('00000013' + '88' + U1_HEX + '01' + '10');
  });
});

describe('mod-voice frames: reading', () => {
  it('parses what the mod server sends', () => {
    const frames = new FrameDecoder().push(Buffer.concat([
      encodeHello(U1, 'Rai1241', 2, false), encodeStart(U1, 9, 1), encodeAudio(U1, 9, Buffer.alloc(640, 3)), encodeEnd(U1, 9, 321, 1),
      encodeAck(U1, 4, 250), encodeLat(U1, 9, 5000), encodeModeChange(U1, 0, true), encodeBye(U1),
    ]));
    expect(frames.map(f => f.kind)).toEqual([2, 5, 6, 7, 8, 9, 3, 4]);
    expect(parseHello(frames[0]!.body)).toEqual({ uuid: U1, name: 'Rai1241', mode: 2, micOk: false });
    expect(parseStart(frames[1]!.body)).toEqual({ uuid: U1, seq: 9, flags: 1 });
    expect(parseAudio(frames[2]!.body)).toMatchObject({ uuid: U1, seq: 9 });
    expect(parseAudio(frames[2]!.body)!.pcm.length).toBe(640);
    expect(parseEnd(frames[3]!.body)).toEqual({ uuid: U1, seq: 9, rms: 321, flags: 1 });
    expect(parseAck(frames[4]!.body)).toEqual({ uuid: U1, playId: 4, playedMs: 250 });
    expect(parseLat(frames[5]!.body)).toEqual({ uuid: U1, seq: 9, ms: 5000 });
    expect(parseMode(frames[6]!.body)).toEqual({ uuid: U1, mode: 0, micOk: true });
    expect(parseBye(frames[7]!.body)).toEqual({ uuid: U1 });
  });

  it('refuses what is malformed', () => {
    const hello = encodeHello(U1, 'Rai', 1, true).subarray(5);
    expect(parseHello(hello.subarray(0, hello.length - 1))).toBeNull(); // a byte short
    expect(parseHello(Buffer.concat([hello, Buffer.from([0])]))).toBeNull(); // a byte long
    const badMode = Buffer.from(hello);
    badMode[16 + 1 + 3] = 3;
    expect(parseHello(badMode)).toBeNull(); // mode 3 does not exist
    expect(parseHello(encodeHello(U1, '   ', 1, true).subarray(5))).toBeNull(); // no name
    expect(parseMode(Buffer.alloc(17))).toBeNull();
    expect(parseStart(Buffer.alloc(20))).toBeNull();
    expect(parseAudio(Buffer.alloc(20))).toBeNull(); // no audio
    expect(parseAudio(Buffer.alloc(21))).toBeNull(); // half a sample
    expect(parseEnd(Buffer.alloc(24))).toBeNull();
    expect(parseAck(Buffer.alloc(23))).toBeNull();
    expect(parseLat(Buffer.alloc(25))).toBeNull();
    expect(parseBye(Buffer.alloc(15))).toBeNull();
  });

  it('cuts frames out of a stream however the bytes arrive, and refuses a bad length', () => {
    const bytes = Buffer.concat([encodeHello(U1, 'Rai1241', 1, true), encodeStart(U1, 1, 0), encodeEnd(U1, 1, 10, 0)]);
    const decoder = new FrameDecoder();
    const kinds: number[] = [];
    for (let i = 0; i < bytes.length; i += 1) for (const frame of decoder.push(bytes.subarray(i, i + 1))) kinds.push(frame.kind); // one byte at a time
    expect(kinds).toEqual([2, 5, 7]);
    expect(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 0, 1]))).toThrow();
    const tooLong = Buffer.alloc(5);
    tooLong.writeUInt32BE(MOD_MAX_FRAME_BYTES + 1, 0);
    expect(() => new FrameDecoder().push(tooLong)).toThrow();
    expect(new FrameDecoder().push(encodeFrame(0x7f, Buffer.alloc(0)))).toEqual([{ kind: 0x7f, body: Buffer.alloc(0) }]);
  });

  it('UUIDs go both ways', () => {
    expect(uuidToBuffer(U2).toString('hex')).toBe(U2_HEX);
    expect(uuidToString(uuidToBuffer(U2))).toBe(U2);
    expect(() => uuidToBuffer('nope')).toThrow();
  });
});
