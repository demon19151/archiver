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

test('suffix-group phrase search preserves the historical dictionary while block coding evolves', () => {
  const cases = [
    [generalityFixtures().find(([name])=>name==='short-prose')[1], '9c9cd7ea3204e5b737c1ec13ea549d7901753760863565d7e8bceececa95a4b8'],
    [Buffer.from('abcabcabc abcabcabc abcx '.repeat(20)), '382c9a9e1e9e60fcbc8804ebe1ad33dac38fccb92826a27076f01e37f21d6978']
  ];
  for (const [input,expected] of cases) {
    const payload = codec.phraseDictionaryEncode(input);
    let position=0;
    const read=()=>{let value=0,shift=0,byte;do{byte=payload[position++];value+=(byte&127)*2**shift;shift+=7;}while(byte&128);return value;};
    const count=read();
    for(let i=0;i<count;i++){const length=read();position+=length;}
    // Hashes taken from 6478b51. The new BWT mode may change the compressed
    // token suffix, but the phrase search must keep the same dictionary.
    assert.equal(createHash('sha256').update(payload.subarray(0,position)).digest('hex'),expected);
    assert.deepEqual(decompress(archive(23,input,Buffer.alloc(0),payload)),input);
  }
});

test('combined MTF streams preserve both original encodings on runs and all byte values', () => {
  for (const input of [Buffer.alloc(9000),randomBytes(12000),Buffer.concat([Buffer.from(Array.from({length:256},(_,i)=>i)),Buffer.alloc(2000,255)])]) {
    const streams = codec.mtfStreams(input);
    assert.deepEqual(streams.runs,codec.mtfRunsEncode(input));
    assert.deepEqual(streams.binary,codec.mtfBinaryEncode(input));
  }
});

test('packed text restores Unicode, literal markers and rejects invalid dictionaries', () => {
  const input = Buffer.from('café Москва orange orange orange yellow yellow yellow 📦\r\n'.repeat(400));
  const candidate = codec.packedTextEncode(input);
  const bytes = archive(34,input,candidate.params,candidate.payload);
  assert.deepEqual(decompress(bytes),input);
  assert.throws(() => decompress(bytes.subarray(0,-1)),ArchiveError);
  assert.throws(() => decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
  for (const raw of [Buffer.from([0]),Buffer.from([1,3,97,98,99,255,192]),Buffer.from([1,3,97,98,99,255]),Buffer.from([1,3,97,98,99,255,255])]) {
    assert.throws(() => decompress(archive(34,input,varint(raw.length),codec.contextBlocksEncode(raw,524288,true))),ArchiveError);
  }
});

test('CSV candidates preserve line endings, NULs, large integers and negative zero', () => {
  for (const endings of ['\n','\r\n','mixed']) {
    const rows = ['number,label', ...Array.from({length:80},(_,i)=>`${['-0','9007199254740991','-9007199254740991','00001'][i%4]},item-${i%3}`)];
    const input = Buffer.from(rows.map((row,i)=>row+(endings==='mixed'?(i&1?'\n':'\r\n'):endings)).join(''));
    for (const [method,fn] of [[19,codec.csvColumnTransform],[22,codec.csvTypedTransform]]) {
      const candidate = fn(input);
      if (endings==='mixed') assert.equal(candidate,null);
      else assert.deepEqual(decompress(archive(method,input,candidate.params,candidate.payload)),input);
    }
    assert.deepEqual(decompress(compress(input)),input);
  }
  const input = Buffer.from('a,b\nhello\0there,42\nworld,43\nhello,44\n');
  assert.equal(codec.csvColumnTransform(input),null);
  const typed = codec.csvTypedTransform(input);
  assert.deepEqual(decompress(archive(22,input,typed.params,typed.payload)),input);
});

test('PPM and mixed model budgets only reject streams that cannot win', () => {
  const input = randomBytes(4096,0x6123abcd);
  for (const encode of [x=>ppmEncode(x,3),x=>ppmHighEncode(x,5),mixedContextEncode]) {
    const data = encode(input);
    assert.ok(data.length>100);
  }
  for (const encode of [(x,b)=>ppmEncode(x,3,b),(x,b)=>ppmHighEncode(x,5,b),mixedContextEncode]) {
    const full = encode(input,Infinity);
    assert.equal(encode(input,100),null);
    assert.deepEqual(encode(input,full.length+1),full);
  }
});

test('array-based PPM keeps the historical arithmetic bitstreams', () => {
  const input = generalityFixtures()[1][1].subarray(0,20000);
  const expected = ['c57a3bfdea2a489de6108e0bef89618c1a6cb2f0fee84838842877528fc0acff','e3e82726b3b730fc5c3ac3984875d3fd0f9a27369f7de0997001076e7c89080b','1a320bff9c5ef384b7287030e63afa212b35472acded29692be682a48d466ed3','2df58246a95c3dd75ed6376cf4c2e28c7bf14a673642764a9c9e0a188ec8d8f8'];
  for (let order=2;order<=5;order++) {
    const bytes = order<4?ppmEncode(input,order):ppmHighEncode(input,order);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),expected[order-2]);
  }
});

test('JSON tables preserve escaped surrogates and distinct keys containing NUL', () => {
  const rows = [
    Array.from({length:400},(_,id)=>({id,text:'\ud800'})),
    Array.from({length:400},(_,id)=>({'\ud800':id,text:'value'})),
    Array.from({length:400},(_,id)=>id&1?{'a':id,'b\0c':'x'}:{'a\0b':id,'c':'x'})
  ];
  for (const value of rows) {
    const input = Buffer.from(JSON.stringify(value));
    assert.deepEqual(decompress(compress(input)),input);
  }
});

test('BWT budget stops losing multi-block candidates and keeps winning bytes', () => {
  const input = Buffer.concat([randomBytes(18000),Buffer.alloc(20000,17),randomBytes(12000,7123)]);
  const full = codec.contextBlocksEncode(input,16384,true);
  assert.equal(codec.contextBlocksEncode(input,16384,true,100),null);
  assert.deepEqual(codec.contextBlocksEncode(input,16384,true,full.length+1),full);
});

test('transformed grouped LZ validates filters, residuals and trailing bytes', () => {
  const input = Buffer.from(Array.from({length:10007},(_,i)=>(i*13+(i>>>7))&255));
  for (const id of [0,1]) {
    const stride = id===0?1:2, transformed = Buffer.from(input);
    for (let at=stride;at<input.length;at++) transformed[at] = (input[at]-input[at-stride])&255;
    const coded = codec.groupedLzEncode(transformed,codec.lzssEncode(transformed,32));
    const bytes = archive(33,input,Buffer.concat([varint(id),coded.params]),coded.payload);
    assert.deepEqual(decompress(bytes),input);
    assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
    assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
    assert.throws(()=>decompress(archive(33,input,Buffer.concat([varint(255),coded.params]),coded.payload)),ArchiveError);
  }
});

test('faster LZ search and range traversal keep historical parses at length boundaries', () => {
  const input = Buffer.from(Array.from({length:26000},(_,i)=>i%509<258?97:((i*13)>>>3)&255));
  const hashes = [
    ['37c864bcba68b92609cffa46c01efc7f6510af63a8d50aab22fa9916fbf14252','642cbf5092bae4e9fc41e5c9c95c4e69fbda055c866825266ad808bef4141ab8'],
    ['717370946dc256c84a1c24dca5a180c24a68beea9201c691a260ee5fa717fecb','73eeb2f1e0b487c08e1dffa99715c2fcad49da6c9a5e4368a6a17b4a6e7917e5']
  ];
  for (const wide of [false,true]) {
    const lz = codec.lzssEncode(input,32,wide?262144:65536);
    const parsed = codec.costLzEncode(input,lz,wide);
    for (const [index,stream] of [lz,parsed].entries()) assert.equal(createHash('sha256').update(stream).digest('hex'),hashes[Number(wide)][index]);
    const coded = codec.groupedLzEncode(input,parsed,wide);
    assert.deepEqual(decompress(archive(26,input,coded.params,coded.payload)),input);
  }
});

test('text token budget includes the dictionary and keeps winning streams unchanged', () => {
  const input = generalityFixtures()[0][1];
  const full = codec.textTokenEncode(input,16384);
  assert.equal(codec.textTokenEncode(input,16384,undefined,100),null);
  assert.deepEqual(codec.textTokenEncode(input,16384,undefined,full.length+1),full);
  assert.deepEqual(decompress(archive(20,input,Buffer.alloc(0),full)),input);
});
