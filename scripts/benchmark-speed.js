import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve, relative, posix } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { build } from 'esbuild';
import { compress, decompress } from '../src/codec.js';
import { generalityFixtures } from '../fixtures/generality.js';

const ref = process.argv[2] || '5ac01ed';
const revisionSource = path => execFileSync('git', ['show', `${ref}:${path}`], { encoding: 'utf8' });
const urls = new Map();
function revisionModule(path) {
  if (urls.has(path)) return urls.get(path);
  const source = revisionSource(path).replace(/from\s+(['"])(\.\/[^'"]+)\1/g, (_, quote, name) =>
    `from ${JSON.stringify(revisionModule(posix.join(posix.dirname(path), name)))}`);
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  urls.set(path, url);
  return url;
}

async function worker(previous) {
  const result = await build({
    entryPoints: ['src/browser/worker.js'], bundle: true, write: false,
    platform: 'browser', format: 'iife', minify: true,
    target: ['chrome100','firefox100','safari15'], inject: [resolve('src/browser/globals.js')],
    plugins: [{ name: 'revision-and-checksum', setup(builder) {
      builder.onResolve({ filter: /^node:crypto$/ }, () => ({ path: resolve('src/browser/crypto.js') }));
      if (previous) builder.onLoad({ filter: /[\\/]src[\\/].*\.js$/ }, args => ({
        contents: revisionSource(relative(process.cwd(),args.path).replaceAll('\\','/')),
        loader: 'js'
      }));
    } }]
  });
  let reply;
  const self = { postMessage: value => { reply = value; } };
  const context = createContext({ self, performance, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView });
  runInContext(result.outputFiles[0].text, context);
  return input => {
    self.onmessage({ data: { id: 1, operation: 'compress', buffer: Uint8Array.from(input).buffer } });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return { bytes: Buffer.from(reply.buffer), ms: reply.codecMs };
  };
}

const previous = await import(revisionModule('src/codec.js'));
const [oldWorker,newWorker] = await Promise.all([worker(true),worker(false)]);
const cases = generalityFixtures().filter(([name]) => ['short-prose','short-unicode','logs','mixed-regions'].includes(name));
for (const filename of process.argv.slice(3)) cases.push([filename,await readFile(filename)]);
const median = values => values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
console.log('Fixture\tBefore bytes\tAfter bytes\tNode before ms\tNode after ms\tWorker before ms\tWorker after ms');
for (const [name,input] of cases) {
  const times = [[],[],[],[]];
  let old, next;
  for (let iteration = 0; iteration < 7; iteration++) {
    for (const index of iteration & 1 ? [3,2,1,0] : [0,1,2,3]) {
      const start = performance.now();
      let measured;
      if (index < 2) {
        const bytes = index ? compress(input) : previous.compress(input);
        measured = { bytes, ms: performance.now() - start };
      } else measured = (index === 2 ? oldWorker : newWorker)(input);
      if (index === 0) old = measured.bytes;
      if (index === 1) next = measured.bytes;
      if (index === 3) assert.deepEqual(measured.bytes,next);
      if (iteration >= 2) times[index].push(measured.ms);
    }
  }
  assert.deepEqual(decompress(next),input);
  assert.deepEqual(decompress(old),input);
  console.log(`${name}\t${old.length}\t${next.length}\t${times.map(values=>median(values).toFixed(2)).join('\t')}`);
}
console.log('Medians of 5 measured calls after 2 warm-ups. Worker runs in a V8 VM with browser shims; these are not real-browser or network timings.');
