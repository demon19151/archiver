import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { performance } from 'node:perf_hooks';
import { buildBrowser } from '../scripts/build-browser.js';
import { compress, decompress, _testInternals as codec } from '../src/codec.js';
import { compressionFixtures } from '../fixtures/compression.js';
import { generalityFixtures } from '../fixtures/generality.js';
import { makeWav } from '../fixtures/audio.js';
import { ppmHighEncode } from '../src/ppm.js';
import { mixedContextEncode, calibratedContextEncode } from '../src/context-mixer.js';
import { lzRangeEncode } from '../src/lz-range.js';
import { hexPack } from '../src/hex-transform.js';
import { splitHexLanes } from '../src/hex-lanes.js';
import { splitDelimited } from '../src/delimited-lanes.js';
import { representationFixtures } from '../fixtures/representations.js';
import { createHash } from 'node:crypto';

test('browser worker produces server-compatible archives, including large files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'opencode', 'browser-codec-'));
  try {
    const filename = join(directory, 'worker.js');
    await buildBrowser(filename);
    let reply;
    const self = { postMessage: value => { reply = value; } };
    const context = createContext({ self, performance, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView });
    runInContext(await readFile(filename, 'utf8'), context);
    const callWorker = (operation, input) => {
      reply = null;
      self.onmessage({ data: { id: 1, operation, buffer: Uint8Array.from(input).buffer } });
      assert.ok(reply, 'worker must return a result');
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return Buffer.from(reply.buffer);
    };

    const cases = [
      Buffer.alloc(0),
      Buffer.from([255]),
      Buffer.from('Привет! Hello! '.repeat(1000)),
      Buffer.from(JSON.stringify(Array.from({ length: 5000 }, (_, id) => ({ id, city: 'Москва', active: true })))),
      Buffer.concat([randomBytes(2048), Buffer.alloc(262144)]),
      Buffer.from('abcabcabcabc!'),
      Buffer.from(Array.from({ length: 18 }, (_, id) => `<row id="${id}" city="Москва">Привет café ${id * 7} 📦</row>\n`).join('')),
      Buffer.from('token Huffman compression has repeated phrases. '.repeat(500)),
      makeWav({width:24, frames:5000}),
      generalityFixtures().find(([name]) => name === 'binary-records-new')[1],
      generalityFixtures().find(([name]) => name === 'nested-json')[1],
      Buffer.concat([Buffer.from('long-distance repeated data. '.repeat(4096)), randomBytes(80 * 1024), Buffer.from('long-distance repeated data. '.repeat(4096))]),
      randomBytes(1024 * 1024),
      Buffer.concat([Buffer.from('II*\0'), Buffer.alloc(8 * 1024 * 1024, 37)])
    ];
    // Exercise new block methods and multi-block decoding in the bundled code,
    // not only the Node implementation.
    for (const [name, input] of compressionFixtures()) {
      if (['english-varied-240k', 'russian-numbered', 'csv-varied', 'json-varied', 'pcm16-signal'].includes(name)) cases.push(input);
    }
    for (const input of cases) {
      const browserArchive = callWorker('compress', input);
      assert.deepEqual(browserArchive, compress(input), 'browser and server archives must match');
      assert.deepEqual(decompress(browserArchive), input);
      assert.deepEqual(callWorker('decompress', compress(input)), input);
    }
    const unicode = generalityFixtures(0x98765432)[1][1].subarray(0,20000);
    const varint = value => {
      const bytes = [];
      do { bytes.push((value & 127) | (value >= 128 ? 128 : 0)); value = Math.floor(value / 128); } while (value);
      return Buffer.from(bytes);
    };
    for (const [method,params,payload] of [[29,Buffer.from([5]),ppmHighEncode(unicode,5)],[30,Buffer.alloc(0),mixedContextEncode(unicode)],[35,Buffer.from([1]),lzRangeEncode(unicode,codec.lzssEncode(unicode,32,262144),1)],[36,Buffer.alloc(0),calibratedContextEncode(unicode)]]) {
      const bytes = Buffer.concat([Buffer.from([0xef,method]),varint(unicode.length),createHash('sha256').update(unicode).digest().subarray(0,4),varint(params.length),params,payload]);
      assert.deepEqual(callWorker('decompress', bytes), unicode);
    }
    const hexInput=Buffer.from('identifier=0123456789abcdef0123456789abcdef; city=Москва\r\n'.repeat(100));
    const packed=hexPack(hexInput), params=varint(packed.length), payload=calibratedContextEncode(packed);
    const hexArchive=Buffer.concat([Buffer.from([0xef,37]),varint(hexInput.length),createHash('sha256').update(hexInput).digest().subarray(0,4),varint(params.length),params,payload]);
    assert.deepEqual(callWorker('decompress',hexArchive),hexInput);
    assert.deepEqual(callWorker('compress',hexInput),compress(hexInput));
    const laneInput=representationFixtures()[0][1],lanes=splitHexLanes(laneInput),streams=[lanes.text,lanes.binary,lanes.map].map(compress);
    const laneParams=Buffer.concat([varint(lanes.count),...streams.map(s=>varint(s.length))]);
    const laneArchive=Buffer.concat([Buffer.from([239,38]),varint(laneInput.length),createHash('sha256').update(laneInput).digest().subarray(0,4),varint(laneParams.length),laneParams,...streams]);
    assert.deepEqual(callWorker('decompress',laneArchive),laneInput);
    assert.deepEqual(callWorker('compress',laneInput),compress(laneInput));
    const blockInput=Buffer.from('prefix ranks and repeated symbols 0123456789 '.repeat(100));
    const sorted=codec.bwtEncode(blockInput),ranks=codec.mtfBinaryEncode(sorted.data),encoded=codec.arithmeticEncode(ranks,9,true,Infinity,true);
    const block=Buffer.concat([varint(16384),varint(1),Buffer.from([6]),varint(blockInput.length),varint(sorted.primary),varint(ranks.length),varint(encoded.length),encoded]);
    const blockArchive=Buffer.concat([Buffer.from([0xfd]),varint(blockInput.length),createHash('sha256').update(blockInput).digest().subarray(0,4),block]);
    assert.deepEqual(callWorker('decompress',blockArchive),blockInput);
    const tableInput=Buffer.from('id,text,value\r\n'+Array.from({length:30},(_,i)=>`${i},"hello, world ${i%3}",00${i}\r\n`).join('')+'"tail');
    const table=splitDelimited(tableInput),tablePayload=compress(table.raw),tableParams=Buffer.concat([varint(table.rows),varint(table.width),varint(table.raw.length)]);
    const tableArchive=Buffer.concat([Buffer.from([239,39]),varint(tableInput.length),createHash('sha256').update(tableInput).digest().subarray(0,4),varint(tableParams.length),tableParams,tablePayload]);
    assert.deepEqual(callWorker('decompress',tableArchive),tableInput);
    const prefix=Buffer.from('repeatable prefix with enough diverse chars: 0123456789 abcdef\r\n'),tail=Buffer.from('different tail; '.repeat(30)),repeatInput=Buffer.concat([prefix,...Array.from({length:500},()=>prefix),tail]),repeatArchive=compress(repeatInput);
    assert.equal(repeatArchive[1],41);
    assert.deepEqual(callWorker('decompress',repeatArchive),repeatInput);

    const corrupt = compress(Buffer.from('checksum verification'));
    corrupt[1] ^= 1;
    self.onmessage({ data: { id: 2, operation: 'decompress', buffer: Uint8Array.from(corrupt).buffer } });
    assert.equal(reply.error.code, 'checksum_mismatch');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
