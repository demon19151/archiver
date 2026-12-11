// Byte contexts predict a binary prefix tree. Higher-order counts are smoothed
// with the lower-order prediction, so unseen contexts do not need a table in
// the archive. Hash collisions are deterministic in encoder and decoder.
function contextProcess(input, outputSize, decoding, smoothing, limit, budget = Infinity) {
  const size = 1 << 18;
  const zero = new Uint16Array(256 + 65536 + 2 * size);
  const one = new Uint16Array(zero.length);
  const output = decoding ? new Uint8Array(outputSize) : [];
  let history = 0, low = 0, high = 0xffffffff, code = 0, pending = 0;
  let position = 0, byte = 0, bits = 0;
  const indices = new Uint32Array(4);
  const put = bit => {
    byte = byte * 2 + bit;
    if (++bits === 8) { output.push(byte); byte = 0; bits = 0; }
  };
  const emit = bit => { put(bit); while (pending) { put(bit ^ 1); pending--; } };
  const get = () => {
    if (position >= input.length * 8) throw new Error('Truncated context stream');
    return (input[position >>> 3] >>> (7 - (position++ & 7))) & 1;
  };
  if (decoding) for (let i = 0; i < 32; i++) code = code * 2 + get();
  for (let at = 0; at < outputSize; at++) {
    let node = 1, value = 0;
    for (let shift = 7; shift >= 0; shift--) {
      indices[0] = node;
      indices[1] = 256 + ((history & 255) * 256 + node);
      indices[2] = 65792 + ((Math.imul(history & 65535, 0x1e35a7bd) ^ Math.imul(node, 0x9e3779b1)) >>> 0 & (size - 1));
      indices[3] = 65792 + size + ((Math.imul(history, 0x1e35a7bd) ^ Math.imul(node, 0x9e3779b1)) >>> 0 & (size - 1));
      let probability = Math.floor((zero[node] + 1) * 4096 / (zero[node] + one[node] + 2));
      const depth = Math.min(at, 3);
      for (let level = 1; level <= depth; level++) {
        const index = indices[level];
        probability = Math.floor((zero[index] * 4096 + probability * smoothing) / (zero[index] + one[index] + smoothing));
      }
      probability = Math.max(1, Math.min(4095, probability));
      const split = low + Math.floor((high - low + 1) * probability / 4096);
      const bit = decoding ? Number(code >= split) : (input[at] >>> shift) & 1;
      if (bit) low = split; else high = split - 1;
      for (let level = 0; level <= depth; level++) {
        const index = indices[level];
        if (bit) one[index]++; else zero[index]++;
        if (zero[index] + one[index] >= limit) {
          zero[index] = (zero[index] + 1) >>> 1;
          one[index] = (one[index] + 1) >>> 1;
        }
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
    if (decoding) output[at] = value;
    else if (output.length >= budget) return null;
    history = ((history << 8) | (decoding ? value : input[at])) & 0xffffff;
  }
  if (!decoding) {
    pending++; emit(low < 0x40000000 ? 0 : 1);
    if (bits) output.push(byte * 2 ** (8 - bits));
    output.push(0, 0, 0, 0);
  }
  return Buffer.from(output);
}

export function contextEncode(input, smoothing = 4, limit = 128, budget = Infinity) {
  return contextProcess(input, input.length, false, smoothing, limit, budget);
}

export function contextDecode(input, outputSize, smoothing = 4, limit = 128) {
  const output = contextProcess(input, outputSize, true, smoothing, limit);
  if (!contextEncode(output, smoothing, limit).equals(input)) throw new Error('Invalid context termination');
  return output;
}
