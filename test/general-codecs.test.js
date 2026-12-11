import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compress, decompress, ArchiveError, _testInternals as codec } from '../src/codec.js';
import { ppmEncode, ppmDecode } from '../src/ppm.js';
import { contextEncode, contextDecode } from '../src/context-model.js';
import { ppmHighEncode, ppmHighDecode } from '../src/ppm.js';
import { mixedContextEncode, mixedContextDecode } from '../src/context-mixer.js';
import { randomBytes } from '../fixtures/compression.js';
import { generalityFixtures } from '../fixtures/generality.js';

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

test('higher-order PPM and mixed prediction handle multilingual text, overlap and corruption', () => {
  const input = Buffer.concat([
    generalityFixtures(0x23418765)[1][1].subarray(0, 12000),
    Buffer.alloc(3000, 97), randomBytes(500, 0x921572ab)
  ]);
  for (const order of [4,5]) {
    const data = ppmHighEncode(input, order);
    assert.deepEqual(ppmHighDecode(data, input.length, order), input);
    const bytes = archive(29, input, Buffer.from([order]), data);
    assert.deepEqual(decompress(bytes), input);
    assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
    assert.throws(() => decompress(Buffer.concat([bytes, Buffer.from([0])])), ArchiveError);
  }
  const data = mixedContextEncode(input), bytes = archive(30, input, Buffer.alloc(0), data);
  assert.deepEqual(mixedContextDecode(data, input.length), input);
  assert.deepEqual(decompress(bytes), input);
  assert.throws(() => decompress(bytes.subarray(0, -1)), ArchiveError);
  const broken = Buffer.from(bytes); broken[broken.length - 1] ^= 1;
  assert.throws(() => decompress(broken), ArchiveError);
});

test('cost-based LZ parsing preserves nearby, distant and overlapping references', () => {
  const seed = randomBytes(17000, 0x7612358a);
  const input = Buffer.concat([seed, Buffer.from('abracadabra '.repeat(300)), randomBytes(70000), seed, Buffer.alloc(2000, 42)]);
  for (const wide of [false,true]) {
    const greedy = codec.lzssEncode(input, 24, wide ? 262144 : 65536);
    const stream = codec.costLzEncode(input, greedy, wide);
    const candidate = codec.groupedLzEncode(input, stream, wide);
    assert.deepEqual(decompress(archive(26, input, candidate.params, candidate.payload)), input);
  }
});

test('nonstandard binary lengths always use a decodable BWT block size', () => {
  for (const length of [21017, 25031, 29009, 33013, 39019, 52003]) {
    const input = Buffer.alloc(length);
    for (let at = 0; at < length; at++) input[at] = (at * 17 + Math.floor(at / 197)) & 255;
    assert.deepEqual(decompress(compress(input)), input, `binary length ${length}`);
  }
});

test('segmented archives restore mixed regions and reject recursive or trailing records', () => {
  const input = Buffer.concat([randomBytes(32768), Buffer.alloc(32768), randomBytes(32768,321), Buffer.alloc(32768,19)]);
  const parts = [];
  for (let at = 0; at < input.length; at += 32768) {
    const chunk = compress(input.subarray(at, at + 32768));
    parts.push(varint(chunk.length), chunk);
  }
  const bytes = archive(31, input, Buffer.alloc(0), Buffer.concat(parts));
  assert.deepEqual(decompress(bytes), input);
  assert.throws(() => decompress(bytes.subarray(0,-1)), ArchiveError);
  assert.throws(() => decompress(Buffer.concat([bytes,Buffer.from([0])])), ArchiveError);
  for (const value of [0,127,255]) {
    const extended = Buffer.concat([input,Buffer.from([value])]);
    const tail = compress(Buffer.from([value]));
    assert.deepEqual(decompress(archive(31,extended,Buffer.alloc(0),Buffer.concat([...parts,varint(tail.length),tail]))),extended);
  }
});

test('ads-style records preserve noncanonical spacing, CRLF and trailing whitespace', () => {
  const rows = Array.from({ length: 14 }, (_, n) => `exchange-${n % 3}.example, publisher-${n}, DIRECT, account-${n % 4}`);
  for (const text of [rows.join('\n')+'\n', rows.join('\r\n')+'\r\n', rows.map(x=>x.replaceAll(', ', ',')).join('\n'), rows.map(x=>x+'  ').join('\n')]) {
    const input = Buffer.from(text);
    assert.deepEqual(decompress(compress(input)),input);
    const encoded = codec.adsTxtEncode(input);
    if (text.includes('\r') || text.includes('  ') || !text.includes(', ')) assert.equal(encoded,null);
  }
});

test('context candidate byte budget stops losing encodes without changing successful streams', () => {
  const input = randomBytes(3000,0x987123ab);
  const data = contextEncode(input,2,128);
  assert.equal(contextEncode(input,2,128,8),null);
  assert.deepEqual(contextEncode(input,2,128,data.length+1),data);
});

test('suffix-group phrase search preserves the previous dictionary and bitstream', () => {
  const cases = [
    [generalityFixtures().find(([name])=>name==='short-prose')[1], '02d622517a6176165686f93b4ccd6de5e39a078ab4f05dd45c7d4e1961252f7c'],
    [Buffer.from('abcabcabc abcabcabc abcx '.repeat(20)), '6a1050253b6c3a354a6ea44a1e44c68bbab78002981fb3909bb19702bc275f8e']
  ];
  for (const [input,expected] of cases) {
    const payload = codec.phraseDictionaryEncode(input);
    assert.equal(createHash('sha256').update(payload).digest('hex'),expected);
    assert.deepEqual(decompress(archive(23,input,Buffer.alloc(0),payload)),input);
  }
});
