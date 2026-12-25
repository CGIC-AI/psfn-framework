import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Readable } from 'node:stream';
import { DAVESession } from '@discordjs/voice';
import davey from '@snazzah/davey';
import { fromPartial } from '@total-typescript/shoehorn';
import prism from 'prism-media';
import { describe, expect, it, vi } from 'vitest';
import type { VoiceTurnRuntimeContext } from './voice-types.js';
import { decodeOpusToPcmStream } from './voice-turn-runtime.js';

// The native DAVE module, @discordjs/voice and the opus codec as installed.
// voice.test.ts mocks them, so only this notices when an update breaks the fit.
// The test plays the voice server, which signs the proposal that adds a member.

const CHANNEL_ID = '100000000000000001';
const SPEAKER_ID = '100000000000000002';
const LISTENER_ID = '100000000000000003';
const FRAMES = 25;
const FRAME_BYTES = 960 * 2 * 2;

/** MLS (RFC 9420) variable-size vector. */
function vector(bytes: Buffer): Buffer {
  const length = bytes.length < 64
    ? Buffer.from([bytes.length])
    : Buffer.from([0x40 | (bytes.length >> 8), bytes.length & 0xff]);
  return Buffer.concat([length, bytes]);
}

function snowflake(id: string): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(id));
  return bytes;
}

function externalSender(publicKey: KeyObject): Buffer {
  // The uncompressed point is the last 65 bytes of the SPKI encoding.
  const point = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
  return Buffer.concat([vector(point), Buffer.from([0, 1]), vector(snowflake('1'))]);
}

/** Voice gateway opcode 27: append one Add proposal signed by the external sender. */
function addProposal(keyPackage: Buffer, privateKey: KeyObject): Buffer {
  const content = Buffer.concat([
    Buffer.from([0, 1, 0, 1]), // MLS 1.0, PublicMessage
    vector(snowflake(CHANNEL_ID)),
    Buffer.alloc(8), // epoch 0
    Buffer.from([2, 0, 0, 0, 0]), // external sender 0
    vector(Buffer.alloc(0)),
    Buffer.from([2, 0, 1]), // a proposal, to add
    keyPackage,
  ]);
  const signature = sign('sha256', Buffer.concat([
    vector(Buffer.from('MLS 1.0 FramedContentTBS')),
    vector(content),
  ]), privateKey);
  return Buffer.concat([Buffer.from([0]), vector(Buffer.concat([content, vector(signature)]))]);
}

/** Two sessions that went through the same group setup as in a Discord call. */
function establishCall(): { speaker: DAVESession; listener: DAVESession } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const speaker = new DAVESession(1, SPEAKER_ID, CHANNEL_ID, {});
  const listener = new DAVESession(1, LISTENER_ID, CHANNEL_ID, {});
  let keyPackage = Buffer.alloc(0);
  listener.on('keyPackage', (message: Buffer) => { keyPackage = message; });
  for (const session of [speaker, listener]) {
    session.reinit();
    session.setExternalSender(externalSender(publicKey));
  }

  // The voice server splits the answer into commit and welcome; here the native call shows both.
  const proposals = vi.spyOn(davey.DAVESession.prototype, 'processProposals');
  const answer = speaker.processProposals(addProposal(keyPackage, privateKey), new Set([SPEAKER_ID, LISTENER_ID]));
  const { commit, welcome } = proposals.mock.results[0]!.value as { commit: Buffer; welcome: Buffer };
  proposals.mockRestore();
  expect(answer).toEqual(Buffer.concat([commit, welcome]));

  const firstTransition = Buffer.from([0, 0]);
  expect(speaker.processCommit(Buffer.concat([firstTransition, commit]))).toEqual({ transitionId: 0, success: true });
  expect(listener.processWelcome(Buffer.concat([firstTransition, welcome]))).toEqual({ transitionId: 0, success: true });
  return { speaker, listener };
}

async function encodeTone(hz: number): Promise<Buffer[]> {
  const pcm = Buffer.alloc(FRAME_BYTES * FRAMES);
  for (let sample = 0; sample < pcm.length / 4; sample += 1) {
    const level = Math.round(9_000 * Math.sin((2 * Math.PI * hz * sample) / 48_000));
    pcm.writeInt16LE(level, sample * 4);
    pcm.writeInt16LE(level, sample * 4 + 2);
  }
  const encoder = new prism.opus.Encoder({ rate: 48_000, channels: 2, frameSize: 960 });
  const packets: Buffer[] = [];
  for await (const packet of Readable.from([pcm]).pipe(encoder)) packets.push(packet as Buffer);
  return packets;
}

function upwardCrossings(pcm: Buffer): number {
  let crossings = 0;
  for (let at = 4; at < pcm.length; at += 4) {
    if (pcm.readInt16LE(at - 4) < 0 && pcm.readInt16LE(at) >= 0) crossings += 1;
  }
  return crossings;
}

describe('Discord voice end-to-end encryption', () => {
  it('carries speech from one member to another', async () => {
    const { speaker, listener } = establishCall();
    expect(speaker.voicePrivacyCode).toMatch(/^\d{30}$/u);
    expect(listener.voicePrivacyCode).toBe(speaker.voicePrivacyCode);

    const spoken = await encodeTone(440);
    expect(spoken).toHaveLength(FRAMES);
    const sent = spoken.map(packet => speaker.encrypt(packet));
    for (const [index, packet] of sent.entries()) expect(packet.includes(spoken[index]!)).toBe(false);
    const received = sent.map(packet => listener.decrypt(packet, SPEAKER_ID));
    expect(received).toEqual(spoken);

    const heard: Buffer[] = [];
    const pcm = decodeOpusToPcmStream(
      fromPartial<VoiceTurnRuntimeContext>({}),
      Readable.from(received) as Parameters<typeof decodeOpusToPcmStream>[1],
    );
    for await (const chunk of pcm) heard.push(chunk as Buffer);
    const audio = Buffer.concat(heard);
    expect(audio).toHaveLength(FRAME_BYTES * FRAMES);
    // Half a second of 440 Hz.
    expect(Math.abs(upwardCrossings(audio) - 220)).toBeLessThan(5);
  });

  it('drops a packet that was changed on the way', async () => {
    const { speaker, listener } = establishCall();
    const packet = speaker.encrypt((await encodeTone(440))[0]!);
    packet[0]! ^= 0xff;
    expect(listener.decrypt(packet, SPEAKER_ID)).toBeNull();
  });
});
