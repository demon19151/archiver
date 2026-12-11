import test from 'node:test';
import assert from 'node:assert/strict';
import { wavLayout, pcmRiceEncode, pcmRiceDecode } from '../src/pcm-rice.js';
import { makeWav } from '../fixtures/audio.js';
import { compress, decompress, ArchiveError } from '../src/codec.js';

test('PCM Rice restores every width, channel count, block boundary and noisy fallback', () => {
  for (const width of [8,16,24,32]) for (const channels of [1,2,3,8]) for (const noise of [false,true]) {
    const input = makeWav({ width, channels, noise, frames: 1031 });
    const encoded = pcmRiceEncode(input), output = Buffer.alloc(input.length);
    encoded.prefix.copy(output); encoded.suffix.copy(output,input.length-encoded.suffix.length);
    assert.deepEqual(pcmRiceDecode(encoded.coded,output,encoded.layout,encoded.frames),input,`${width}/${channels}/${noise}`);
    assert.throws(() => pcmRiceDecode(encoded.coded.subarray(0,-1),Buffer.alloc(input.length),encoded.layout,encoded.frames));
    assert.throws(() => pcmRiceDecode(Buffer.concat([encoded.coded,Buffer.from([0])]),Buffer.alloc(input.length),encoded.layout,encoded.frames));
  }
});

test('WAV chunks, partial final frames and extreme samples stay byte exact', () => {
  for (const width of [8,16,24,32]) {
    const input = makeWav({width,channels:2,frames:33});
    for (let at=56;at<input.length-6;at++) input[at] = at & 1 ? 255 : 0;
    input.writeUInt32LE(input.readUInt32LE(52)-1,52);
    const encoded = pcmRiceEncode(input), output = Buffer.alloc(input.length);
    encoded.prefix.copy(output); encoded.suffix.copy(output,input.length-encoded.suffix.length);
    assert.deepEqual(pcmRiceDecode(encoded.coded,output,encoded.layout,encoded.frames),input);
  }
  assert.equal(wavLayout(Buffer.alloc(100)),null);
  const invalid = makeWav(); invalid.writeUInt32LE(0xffffffff,52);
  assert.equal(wavLayout(invalid),null);
});

test('PCM method participates in full archive selection and validates corruption', () => {
  const input = makeWav({width:24});
  const bytes = compress(input);
  assert.equal(bytes[0],0xef); assert.equal(bytes[1],32);
  assert.ok(bytes.length < 60000);
  assert.deepEqual(decompress(bytes),input);
  assert.throws(() => decompress(bytes.subarray(0,-1)),ArchiveError);
  assert.throws(() => decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
  const broken = Buffer.from(bytes); broken[broken.length-1] ^= 128;
  assert.throws(() => decompress(broken),ArchiveError);
});
