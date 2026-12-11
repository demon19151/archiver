import { randomBytes } from './compression.js';

export function makeWav({ width = 16, channels = 2, frames = 16000, noise = false, seed = 719 } = {}) {
  const bytes = width / 8, pcm = Buffer.alloc(frames * channels * bytes);
  const random = randomBytes(pcm.length, seed);
  const amplitude = (2 ** (width - 1) - 1) * 0.7;
  for (let at = 0; at < frames; at++) for (let channel = 0; channel < channels; channel++) {
    const position = (at * channels + channel) * bytes;
    if (noise) { random.copy(pcm, position, position, position + bytes); continue; }
    const value = Math.round(amplitude * (0.65 * Math.sin(at / 31) + 0.25 * Math.sin(at / 11) + 0.03 * channel * Math.sin(at / 17)));
    if (width === 8) pcm[position] = value + 128;
    else pcm.writeIntLE(value, position, bytes);
  }
  const header = Buffer.alloc(56);
  header.write('RIFF',0); header.writeUInt32LE(header.length + pcm.length + 6 - 8,4); header.write('WAVE',8);
  header.write('JUNK',12); header.writeUInt32LE(3,16); header.set([7,19,31,0],20);
  header.write('fmt ',24); header.writeUInt32LE(16,28); header.writeUInt16LE(1,32);
  header.writeUInt16LE(channels,34); header.writeUInt32LE(32000,36); header.writeUInt32LE(32000*channels*bytes,40);
  header.writeUInt16LE(channels*bytes,44); header.writeUInt16LE(width,46); header.write('data',48); header.writeUInt32LE(pcm.length,52);
  return Buffer.concat([header,pcm,Buffer.from([84,65,73,76,0,255])]);
}

export function audioFixtures() {
  return [
    ['mono8',makeWav({width:8,channels:1})],
    ['stereo16',makeWav()],
    ['stereo24',makeWav({width:24})],
    ['mono32',makeWav({width:32,channels:1})],
    ['noisy16',makeWav({noise:true})]
  ];
}
