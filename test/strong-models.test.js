import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compress,decompress,ArchiveError,_testInternals as codec } from '../src/codec.js';
import { lzRangeEncode,lzRangeDecode } from '../src/lz-range.js';
import { calibratedContextEncode,calibratedContextDecode } from '../src/context-mixer.js';
import { hexPack,hexUnpack } from '../src/hex-transform.js';
import { splitHexLanes,joinHexLanes } from '../src/hex-lanes.js';
import { splitDelimited,joinDelimited } from '../src/delimited-lanes.js';
import { representationFixtures } from '../fixtures/representations.js';
import { randomBytes } from '../fixtures/compression.js';
import { generalityFixtures } from '../fixtures/generality.js';

const varint=value=>{const out=[];do{out.push((value&127)|(value>=128?128:0));value=Math.floor(value/128);}while(value);return Buffer.from(out);};
const archive=(method,input,params,payload)=>Buffer.concat([Buffer.from([239,method]),varint(input.length),createHash('sha256').update(input).digest().subarray(0,4),varint(params.length),params,payload]);

test('arithmetic LZ restores literals, overlap, length slots and distant matches in both modes',()=>{
  const seed=randomBytes(10000,0x819237ab),parts=[seed];
  for(let length=3;length<=258;length++)parts.push(seed.subarray(0,length),Buffer.from([length&255]));
  parts.push(randomBytes(70000,723),seed,Buffer.alloc(2049,73));
  const input=Buffer.concat(parts),stream=codec.lzssEncode(input,32,262144);
  for(const mode of [0,1]){
    const data=lzRangeEncode(input,stream,mode);
    assert.deepEqual(lzRangeDecode(data,input.length,mode),input);
    assert.equal(lzRangeEncode(input,stream,mode,16),null);
    assert.deepEqual(lzRangeEncode(input,stream,mode,data.length+1),data);
    const bytes=archive(35,input,Buffer.from([mode]),data);
    assert.deepEqual(decompress(bytes),input);
    assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
    assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
    const broken=Buffer.from(bytes);broken[broken.length-1]^=1;
    assert.throws(()=>decompress(broken),ArchiveError);
    assert.throws(()=>decompress(archive(35,input,Buffer.from([2]),data)),ArchiveError);
  }
});

test('calibrated model preserves independent Unicode and arbitrary bytes with canonical termination',()=>{
  for(const input of [generalityFixtures(0x48123567)[1][1].subarray(0,24000),randomBytes(2049,491),Buffer.alloc(1027,0)]){
    const data=calibratedContextEncode(input),bytes=archive(36,input,Buffer.alloc(0),data);
    assert.deepEqual(calibratedContextDecode(data,input.length),input);
    assert.deepEqual(decompress(bytes),input);
    assert.equal(calibratedContextEncode(input,2),null);
    assert.deepEqual(calibratedContextEncode(input,data.length+1),data);
    assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
    assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
  }
});

test('hex transform preserves escape bytes, odd nibbles, case and long unencoded runs',()=>{
  const input=Buffer.concat([Buffer.from([255,0,255]),Buffer.from('id=0123456789abc; other=abcdef0123456789ABCDEF;\r\n'+'a'.repeat(255)),Buffer.from([255])]);
  const packed=hexPack(input);
  assert.ok(packed);assert.deepEqual(hexUnpack(packed,input.length),input);
  const data=calibratedContextEncode(packed),bytes=archive(37,input,varint(packed.length),data);
  assert.deepEqual(decompress(bytes),input);
  assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
  assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
  for(const bad of [Buffer.from([255]),Buffer.from([255,1,0]),Buffer.from([255,255]),Buffer.from([255,13,...Array(7).fill(255)])])assert.throws(()=>hexUnpack(bad,100));
  assert.equal(hexPack(Buffer.from('ABCDEF short a1234')),null);
});

test('new candidate selection round-trips independent generated records',()=>{
  for(let seed=1;seed<=8;seed++){
    const noise=randomBytes(80+seed*13,seed*731),input=Buffer.concat([noise,Buffer.from(`row=${seed} value=1234567890abcdef\r\n`.repeat(30+seed)),noise]);
    assert.deepEqual(decompress(compress(input)),input);
  }
});

test('periodic prefix plus nonperiodic tail restores exact bytes and rejects bad counts',()=>{
  const pattern=Buffer.from('repeatable short prefix with enough diverse symbols: \u0000\u0001/\r\n'),partial=pattern.subarray(0,11),tail=Buffer.from('tail has distinct punctuation and a checksum. '.repeat(18));
  const repetitions=900,input=Buffer.concat([...Array.from({length:repetitions},()=>pattern),partial,tail]);
  const packed=Buffer.concat([pattern,partial,tail]),inner=compress(packed),params=Buffer.concat([varint(pattern.length),varint(repetitions),varint(partial.length),varint(packed.length)]),bytes=archive(41,input,params,inner);
  assert.deepEqual(decompress(bytes),input);
  assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
  const badParams=Buffer.concat([varint(pattern.length),varint(repetitions+1),varint(partial.length),varint(packed.length)]);
  assert.throws(()=>decompress(archive(41,input,badParams,inner)),ArchiveError);
  assert.throws(()=>decompress(archive(41,input,Buffer.concat([varint(pattern.length),varint(0x7fffffff),varint(partial.length),varint(packed.length)]),inner)),ArchiveError);
});

test('a second deterministic repeated-prefix pattern is selected without filename rules',()=>{
  const pattern=Buffer.from('abcdefghijklmno-0123456789\r\n'),tail=Buffer.from('a non-periodic suffix with several distinct values '.repeat(24));
  const input=Buffer.concat([...Array.from({length:720},()=>pattern),pattern.subarray(0,7),tail]);
  const bytes=compress(input);
  assert.deepEqual(decompress(bytes),input);
  assert.ok(bytes.length<input.length/20);
});

test('hex lanes preserve arbitrary surrounding bytes, letter case, maps and partial runs',()=>{
  for(const [name,input] of representationFixtures()){
    const lanes=splitHexLanes(input);
    assert.ok(lanes,name);
    assert.deepEqual(joinHexLanes(lanes.text,lanes.binary,lanes.map,lanes.count,input.length),input);
    const streams=[lanes.text,lanes.binary,lanes.map].map(compress);
    const params=Buffer.from([lanes.count,...streams.map(s=>s.length)].flatMap(value=>[...varint(value)]));
    const bytes=archive(38,input,params,Buffer.concat(streams));
    assert.deepEqual(decompress(bytes),input);
    assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
    assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
    assert.throws(()=>joinHexLanes(lanes.text,lanes.binary,lanes.map.subarray(0,-1),lanes.count,input.length));
    assert.throws(()=>joinHexLanes(lanes.text,lanes.binary.subarray(0,-1),lanes.map,lanes.count,input.length));
    assert.deepEqual(decompress(compress(input)),input);
  }
  assert.equal(splitHexLanes(Buffer.from('ordinary short 1234abcd')),null);
});

test('hex lane wrapper rejects recursive and oversized nested records',()=>{
  const input=representationFixtures()[0][1],lanes=splitHexLanes(input),streams=[lanes.text,lanes.binary,lanes.map].map(compress);
  for(const method of [25,31,38]){
    const nested=archive(method,lanes.text,Buffer.alloc(0),Buffer.from([0]));
    const parts=[nested,...streams.slice(1)];
    const params=Buffer.from([lanes.count,...parts.map(s=>s.length)].flatMap(value=>[...varint(value)]));
    assert.throws(()=>decompress(archive(38,input,params,Buffer.concat(parts))),ArchiveError);
  }
});

test('compact MTF arithmetic prefixes restore every rank and reject noncanonical tails',()=>{
  const symbols=Uint16Array.from([0,1,2,3,4,5,15,31,63,127,255,256,...Array.from({length:3000},(_,i)=>i%7)]);
  const data=codec.arithmeticEncode(symbols,9,true,Infinity,true);
  assert.deepEqual(codec.arithmeticDecode(data,symbols.length,9,true,true),symbols);
  assert.throws(()=>codec.arithmeticDecode(data.subarray(0,-1),symbols.length,9,true,true),ArchiveError);
  assert.throws(()=>codec.arithmeticDecode(Buffer.concat([data,Buffer.from([0])]),symbols.length,9,true,true),ArchiveError);
  assert.equal(codec.arithmeticEncode(symbols,9,true,4,true),null);
  assert.deepEqual(codec.arithmeticEncode(symbols,9,true,data.length+1,true),data);
});

test('new representation candidate cannot prevent a stronger repeated-field archive',()=>{
  const input=Buffer.from('id,value,note\r\n1,00042,leading zeros\r\n2,'+'A'.repeat(10000)+',long field\r\n');
  const bytes=compress(input);
  assert.ok(bytes.length<300);
  assert.deepEqual(decompress(bytes),input);
});

test('byte-exact column lanes preserve quotes, escaped quotes, newlines and incomplete tails',()=>{
  for(const delimiter of [',',';','\t'])for(const newline of ['\n','\r\n']){
    const input=Buffer.from('id'+delimiter+'text'+delimiter+'value'+newline+Array.from({length:40},(_,i)=>`${i}${delimiter} "field ${i%3}${delimiter} with ""quotes""\nand newline"${delimiter}00${i}${i&1?'\r\n':newline}`).join('')+'"unfinished');
    const table=splitDelimited(input);
    assert.ok(table);
    assert.deepEqual(joinDelimited(table.raw,table.rows,table.width,input.length),input);
    const payload=compress(table.raw),params=Buffer.concat([varint(table.rows),varint(table.width),varint(table.raw.length)]);
    const bytes=archive(39,input,params,payload);
    assert.deepEqual(decompress(bytes),input);
    assert.throws(()=>decompress(bytes.subarray(0,-1)),ArchiveError);
    assert.throws(()=>decompress(Buffer.concat([bytes,Buffer.from([0])])),ArchiveError);
    assert.throws(()=>joinDelimited(table.raw.subarray(0,-1),table.rows,table.width,input.length));
    assert.deepEqual(decompress(compress(input)),input);
  }
  assert.equal(splitDelimited(Buffer.from('not a table')),null);
});
