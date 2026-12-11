import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compress, decompress, ArchiveError, _testInternals as codec } from '../src/codec.js';
import { ppmEncode, ppmDecode } from '../src/ppm.js';
import { contextEncode, contextDecode } from '../src/context-model.js';

function varint(value) {
  const output = [];
  do { output.push((value & 127) | (value >= 128 ? 128 : 0)); value = Math.floor(value / 128); } while (value);
  return Buffer.from(output);
}

function archive(method, input, params, payload) {
  return Buffer.concat([
    Buffer.from([0xef, method]), varint(input.length),
    createHash('sha256').update(input).digest().subarray(0, 4),
    varint(params.length), params, payload
  ]);
}

test('grouped LZ restores all match-length boundaries and wide distances', () => {
  // A deterministic source with many distinct bytes, followed by copies across
  // every length range and a reference beyond the old 64 KiB window.
  let state = 123456789;
  const seed = Buffer.alloc(8192);
  for (let at = 0; at < seed.length; at++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    seed[at] = state & 255;
  }
  const parts = [seed];
  for (let length = 3; length <= 258; length++) parts.push(seed.subarray(0, length), Buffer.from([length & 255]));
  parts.push(Buffer.alloc(70000, 17), seed);
  const input = Buffer.concat(parts);
  for (const window of [65536, 262144]) {
    const lz = codec.lzssEncode(input, 64, window);
    const candidate = codec.groupedLzEncode(input, lz, window > 65536);
    const bytes = archive(26, input, candidate.params, candidate.payload);
    assert.deepEqual(decompress(bytes), input);
    assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
    assert.throws(() => decompress(Buffer.concat([bytes, Buffer.from([0])])), ArchiveError);
  }
});

test('grouped LZ fixed codes decode an independently specified match', () => {
  // Fixed canonical codes: A=0x71 (8 bits), length 3=0 (7 bits),
  // distance 1=0 (5 bits), followed by four zero padding bits.
  const input = Buffer.from('AAAA');
  const bytes = archive(26, input, Buffer.from([0]), Buffer.from([0x71, 0, 0]));
  assert.deepEqual(decompress(bytes), input);
  const badPadding = Buffer.from(bytes);
  badPadding[badPadding.length - 1] = 1;
  assert.throws(() => decompress(badPadding), ArchiveError);
  assert.throws(() => decompress(archive(26, input, Buffer.from([2, 255]), Buffer.from([0]))), ArchiveError);
});

test('short context methods preserve Unicode and reject truncation and trailing bytes', () => {
  const input = Buffer.from(Array.from({ length: 18 }, (_, id) =>
    `<row id="${id}" city="Москва">Привет, café ${id * 7} — 📦</row>\n`).join(''));
  for (const order of [2, 3]) {
    const data = ppmEncode(input, order);
    assert.deepEqual(ppmDecode(data, input.length, order), input);
    const bytes = archive(27, input, Buffer.from([order]), data);
    assert.deepEqual(decompress(bytes), input);
    assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
    assert.throws(() => decompress(Buffer.concat([bytes, Buffer.from([0])])), ArchiveError);
  }
  for (const [smoothing, limit] of [[1,128], [2,128], [4,128], [2,12], [4,16]]) {
    const data = contextEncode(input, smoothing, limit);
    assert.deepEqual(contextDecode(data, input.length, smoothing, limit), input);
    const bytes = archive(28, input, Buffer.from([smoothing, limit]), data);
    assert.deepEqual(decompress(bytes), input);
    assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
    assert.throws(() => decompress(Buffer.concat([bytes, Buffer.from([0])])), ArchiveError);
  }
  assert.deepEqual(decompress(compress(input)), input);
});

test('PDF transform competes with other methods and preserves ASCII85 boundaries', () => {
  const input = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /ASCII85Decode >>\nstream\n' +
    's8W-!'.repeat(800) + 'z' + '~>endstream\nendobj\n2 0 obj\n<< /Filter /ASCII85Decode >>\nstream\n' +
    '9jqo^BlbD-BleB1DJ+*+F(f,q~>endstream\nendobj\n%%EOF\n');
  const transformed = codec.pdfAscii85Transform(input);
  assert.ok(transformed);
  assert.deepEqual(codec.pdfAscii85Restore(transformed.transformed, transformed.map, input.length), input);
  const bytes = compress(input);
  assert.deepEqual(decompress(bytes), input);
  assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
});
