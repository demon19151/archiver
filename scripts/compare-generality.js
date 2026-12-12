import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { compress, decompress } from '../src/codec.js';
import { generalityFixtures } from '../fixtures/generality.js';
import { audioFixtures } from '../fixtures/audio.js';
import { representationFixtures } from '../fixtures/representations.js';

const ref = process.argv[2] || '3a5507d';
const urls = new Map();
function revisionModule(path) {
  if (urls.has(path)) return urls.get(path);
  const source = execFileSync('git', ['show', `${ref}:${path}`], { encoding: 'utf8' })
    .replace(/from\s+(['"])(\.\/[^'"]+)\1/g, (_, quote, relative) =>
      `from ${JSON.stringify(revisionModule(posix.join(posix.dirname(path), relative)))}`);
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  urls.set(path, url);
  return url;
}
const previous = await import(revisionModule('src/codec.js'));
const fixtures = [...generalityFixtures(), ...generalityFixtures(0x1a2b3c4d).map(([name, bytes]) => [`holdout-${name}`, bytes])];
for (const path of process.argv.slice(3)) {
  if (path === '--audio') fixtures.push(...audioFixtures().map(([name,bytes])=>[`wav-${name}`,bytes]));
  else if(path === '--representations') fixtures.push(...representationFixtures(),...representationFixtures(0x7a491523).map(([name,bytes])=>[`holdout-${name}`,bytes]));
  else fixtures.push([path, await readFile(path)]);
}
let beforeBytes = 0, afterBytes = 0, improved = 0, beforeTime = 0, afterTime = 0;
console.log('Fixture\tInput\tBefore\tAfter\tBefore ms\tAfter ms');
for (const [name, input] of fixtures) {
  const start = performance.now(), before = previous.compress(input), middle = performance.now();
  const after = compress(input), end = performance.now();
  assert.deepEqual(decompress(after), input, name);
  assert.deepEqual(decompress(before), input, `backward compatibility: ${name}`);
  assert.ok(after.length <= before.length, `size regression: ${name}`);
  beforeBytes += before.length; afterBytes += after.length;
  beforeTime += middle - start; afterTime += end - middle;
  if (after.length < before.length) improved++;
  console.log(`${name}\t${input.length}\t${before.length}\t${after.length}\t${(middle-start).toFixed(1)}\t${(end-middle).toFixed(1)}`);
}
console.log(`TOTAL\t${fixtures.length} files\t${beforeBytes}\t${afterBytes}\t${beforeTime.toFixed(1)}\t${afterTime.toFixed(1)}`);
console.log(`Improved ${improved}, unchanged ${fixtures.length-improved}; ${beforeBytes-afterBytes} bytes saved. This is not a tournament score.`);
