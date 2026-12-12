import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compress,decompress,ArchiveError,_testInternals as codec } from '../src/codec.js';
import { lzRangeEncode,lzRangeDecode } from '../src/lz-range.js';
import { calibratedContextEncode,calibratedContextDecode } from '../src/context-mixer.js';
import { hexPack,hexUnpack } from '../src/hex-transform.js';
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
