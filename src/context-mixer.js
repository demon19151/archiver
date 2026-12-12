// Bounded-memory context prediction for arbitrary bytes. Tables learn from the
// input only; no external dictionary or platform compression is used.
function process(input, outputSize, decoding, budget = Infinity, calibrated = false, calibration = {}) {
  const blend=calibration.blend??1,rate=calibration.rate??16;
  const tableSize = 1 << 18;
  const counts = new Uint32Array(256 + 65536 + (calibrated ? 6 : 5) * tableSize);
  const sse = calibrated ? new Uint16Array(256 * 33) : null;
  if (sse) for (let i=0;i<sse.length;i++) sse[i]=Math.max(1,Math.min(4095,(i%33)*128));
  const matches = new Int32Array(1 << 18);
  matches.fill(-1);
  const result = decoding ? Buffer.alloc(outputSize) : [];
  const source = decoding ? result : input;
  let h1 = 0, h2 = 0, hash = 0, word = 0, normalized = 0;
  let match = -1, matchLength = 0;
  let low = 0, high = 0xffffffff, code = 0, pending = 0;
  let position = 0, byte = 0, bits = 0;
  const put = bit => {
    byte = byte * 2 + bit;
    if (++bits === 8) { result.push(byte); byte = 0; bits = 0; }
  };
  const emit = bit => { put(bit); while (pending) { put(bit ^ 1); pending--; } };
  const get = () => {
    if (position >= input.length * 8) throw new Error('Truncated mixed context stream');
    return (input[position >>> 3] >>> (7 - (position++ & 7))) & 1;
  };
  if (decoding) for (let bit = 0; bit < 32; bit++) code = code * 2 + get();
  const indices = new Uint32Array(calibrated ? 8 : 7);
  const keys = new Uint32Array(calibrated ? 6 : 5);
  const depths = [2, 3, 4, 6, 1, 1];
  for (let at = 0; at < outputSize; at++) {
    if (!decoding && result.length >= budget) return null;
    // A rolling hash locates an earlier suffix. Verify bytes before trusting
    // it, then keep following the match without a fixed match-length limit.
    const matchKey = hash & (matches.length - 1);
    if (match < 0 || match >= at) {
      const candidate = matches[matchKey];
      matchLength = 0;
      if (candidate >= 0 && candidate < at) {
        const max = Math.min(64, candidate, at);
        while (matchLength < max && source[candidate - matchLength - 1] === source[at - matchLength - 1]) matchLength++;
        if (matchLength >= 4) match = candidate;
      }
    }
    matches[matchKey] = at;
    keys[0] = Math.imul(h1 & 65535, 0x1e35a7bd);
    keys[1] = Math.imul(h1 & 0xffffff, 0x85ebca6b);
    keys[2] = Math.imul(h1, 0xc2b2ae35);
    keys[3] = Math.imul(h1, 0x27d4eb2d) ^ Math.imul(h2 & 65535, 0x165667b1);
    keys[4] = Math.imul(word, 0x9e3779b1);
    if (calibrated) keys[5] = Math.imul(normalized,0x165667b1);
    let node = 1, value = 0;
    for (let shift = 7; shift >= 0; shift--) {
      indices[0] = node;
      indices[1] = 256 + ((h1 & 255) * 256 + node);
      let c = counts[indices[0]], z = c >>> 16, o = c & 65535;
      let probability = Math.floor((z + 1) * 4096 / (z + o + 2));
      if (at) {
        c = counts[indices[1]]; z = c >>> 16; o = c & 65535;
        probability = Math.floor((z * 4096 + probability * 4) / (z + o + 4));
      }
      for (let level = 0; level < keys.length; level++) {
        const index = 65792 + level * tableSize + ((keys[level] ^ Math.imul(node, 0x9e3779b1)) >>> 0 & (tableSize - 1));
        indices[level + 2] = index;
        if (at < depths[level] || (level === 4 && !word)) continue;
        c = counts[index]; z = c >>> 16; o = c & 65535;
        const smoothing = level < 3 ? 4 : 8;
        probability = Math.floor((z * 4096 + probability * smoothing) / (z + o + smoothing));
      }
      if (match >= 0 && match < at && matchLength >= 4) {
        const predicted = source[match];
        if ((predicted >>> (shift + 1)) === (value >>> 0)) {
          const weight = Math.min(256, matchLength * matchLength);
          const p = ((predicted >>> shift) & 1) ? 1 : 4095;
          probability = Math.floor((probability * 16 + p * weight) / (16 + weight));
        }
      }
      probability = Math.max(1, Math.min(4095, probability));
      let si=0;
      if (sse) {
        const bin=Math.min(31,probability>>>7), fraction=probability-bin*128;
        si=node*33+bin;
        const adjusted=Math.floor((sse[si]*(128-fraction)+sse[si+1]*fraction)/128);
        probability=Math.max(1,Math.min(4095,Math.floor((probability*blend+adjusted)/(blend+1))));
      }
      const split = low + Math.floor((high - low + 1) * probability / 4096);
      const bit = decoding ? Number(code >= split) : (input[at] >>> shift) & 1;
      if (sse) {
        const target=bit?0:4095;
        sse[si]+=Math.floor((target-sse[si])/rate);
        sse[si+1]+=Math.floor((target-sse[si+1])/rate);
      }
      if (bit) low = split; else high = split - 1;
      for (let level = 0; level < indices.length; level++) {
        if (level === 1 && !at) continue;
        if (level >= 2 && (at < depths[level - 2] || (level === 6 && !word))) continue;
        const index = indices[level];
        c = counts[index]; z = c >>> 16; o = c & 65535;
        if (bit) o++; else z++;
        if (z + o >= 128) { z = (z + 1) >>> 1; o = (o + 1) >>> 1; }
        counts[index] = (z << 16) | o;
      }
      for (;;) {
        if (high < 0x80000000) { if (!decoding) emit(0); }
        else if (low >= 0x80000000) {
          if (decoding) code -= 0x80000000; else emit(1);
          low -= 0x80000000; high -= 0x80000000;
        } else if (low >= 0x40000000 && high < 0xc0000000) {
          if (decoding) code -= 0x40000000; else pending++;
          low -= 0x40000000; high -= 0x40000000;
        } else break;
        low *= 2; high = high * 2 + 1;
        if (decoding) code = code * 2 + get();
      }
      node = node * 2 + bit;
      value = value * 2 + bit;
    }
    if (decoding) result[at] = value;
    if (match >= 0 && match < at && source[match] === value) { match++; matchLength++; }
    else { match = -1; matchLength = 0; }
    h2 = ((h2 << 8) | (h1 >>> 24)) >>> 0;
    h1 = ((h1 << 8) | value) >>> 0;
    hash = (Math.imul(h1, 0x1e35a7bd) ^ Math.imul(h2 & 65535, 0x9e3779b1)) >>> 0;
    const letter = (value >= 65 && value <= 90) || (value >= 97 && value <= 122) || value >= 128;
    word = letter ? (Math.imul(word, 263) + value + 1) >>> 0 : 0;
    if (calibrated) normalized=((normalized<<8)|(value>=48&&value<=57?48:value>=65&&value<=90?value+32:value))>>>0;
  }
  if (!decoding) {
    pending++; emit(low < 0x40000000 ? 0 : 1);
    if (bits) result.push(byte * 2 ** (8 - bits));
    result.push(0, 0, 0, 0);
  }
  return Buffer.from(result);
}

export function mixedContextEncode(input, budget = Infinity) {
  return process(input, input.length, false, budget);
}

export function mixedContextDecode(input, outputSize) {
  const output = process(input, outputSize, true);
  if (!mixedContextEncode(output).equals(input)) throw new Error('Invalid mixed context termination');
  return output;
}

export function calibratedContextEncode(input, budget=Infinity, blend=1, rate=16) {
  return process(input,input.length,false,budget,true,{blend,rate});
}

export function calibratedContextDecode(input,outputSize,blend=1,rate=16) {
  const output=process(input,outputSize,true,Infinity,true,{blend,rate});
  if (!calibratedContextEncode(output,Infinity,blend,rate).equals(input)) throw new Error('Invalid calibrated context termination');
  return output;
}
