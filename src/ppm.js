// Finite-context prediction with escape/exclusion, written without a platform
// compression API. Both directions use integer 32-bit arithmetic intervals.
function processPpm(input, outputSize, order, decoding, modern = false) {
  if (!(modern ? [4, 5] : [1, 2, 3]).includes(order)) throw new Error('Invalid PPM order');
  const models = Array.from({ length: order + 1 }, () => new Map());
  const excluded = new Uint8Array(256);
  const output = decoding ? new Uint8Array(outputSize) : [];
  let low = 0, high = 0xffffffff, code = 0, pending = 0;
  let bitPosition = 0, byte = 0, bits = 0, history = 0;
  const put = bit => {
    byte = byte * 2 + bit;
    if (++bits === 8) { output.push(byte); byte = 0; bits = 0; }
  };
  const emit = bit => { put(bit); while (pending) { put(bit ^ 1); pending--; } };
  const get = () => {
    if (bitPosition >= input.length * 8) throw new Error('Truncated PPM stream');
    return (input[bitPosition >>> 3] >>> (7 - (bitPosition++ & 7))) & 1;
  };
  if (decoding) for (let bit = 0; bit < 32; bit++) code = code * 2 + get();
  const target = total => Math.floor(((code - low + 1) * total - 1) / (high - low + 1));
  const interval = (start, frequency, total) => {
    const range = high - low + 1;
    high = low + Math.floor(range * (start + frequency) / total) - 1;
    low += Math.floor(range * start / total);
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
  };
  for (let at = 0; at < outputSize; at++) {
    excluded.fill(0);
    let symbol = decoding ? -1 : input[at];
    let found = false, foundLevel = 0;
    const depth = Math.min(order, at);
    for (let level = depth; level >= 0; level--) {
      const key = level ? history % (2 ** (level * 8)) : 0;
      const model = models[level].get(key);
      if (!model) continue;
      let total = 0, escape = 0;
      for (const [value, frequency] of model) {
        if (!excluded[value]) { total += modern ? frequency * 2 - 1 : frequency; escape++; }
      }
      if (!escape) continue;
      const scaled = decoding ? target(total + escape) : -1;
      let cumulative = 0;
      for (const [value, frequency] of model) {
        if (excluded[value]) continue;
        const weight = modern ? frequency * 2 - 1 : frequency;
        if (decoding ? scaled < cumulative + weight : value === symbol) {
          interval(cumulative, weight, total + escape);
          symbol = value;
          found = true;
          foundLevel = level;
          break;
        }
        cumulative += weight;
      }
      if (found) break;
      interval(total, escape, total + escape);
      for (const value of model.keys()) excluded[value] = 1;
    }
    if (!found) {
      let total = 0, rank = 0;
      for (let value = 0; value < 256; value++) if (!excluded[value]) total++;
      if (!total) throw new Error('Invalid PPM escape');
      const scaled = decoding ? target(total) : -1;
      for (let value = 0; value < 256; value++) {
        if (excluded[value]) continue;
        if (decoding ? rank === scaled : value === symbol) {
          interval(rank, 1, total);
          symbol = value;
          found = true;
          break;
        }
        rank++;
      }
      if (!found) throw new Error('Invalid PPM symbol');
    }
    if (decoding) output[at] = symbol;
    // Update exclusion avoids inflating low-order frequencies with events that
    // were already predicted by a longer context. Cap newly created contexts
    // instead of resetting learned statistics on long documents.
    for (let level = modern ? foundLevel : 0; level <= depth; level++) {
      const key = level ? history % (2 ** (level * 8)) : 0;
      let model = models[level].get(key);
      if (!model) {
        if (modern && models[level].size >= 65536) continue;
        model = new Map(); models[level].set(key, model);
      }
      model.set(symbol, (model.get(symbol) || 0) + 1);
      // Bound counters while keeping rare symbols available for exclusion.
      if (model.get(symbol) >= 1024) {
        for (const [value, frequency] of model) model.set(value, (frequency + 1) >>> 1);
      }
    }
    history = (history % (modern ? 2 ** 32 : 65536)) * 256 + symbol;
  }
  if (!decoding) {
    pending++; emit(low < 0x40000000 ? 0 : 1);
    if (bits) output.push(byte * 2 ** (8 - bits));
    output.push(0, 0, 0, 0);
  }
  return Buffer.from(output);
}

export function ppmEncode(input, order = 3) {
  return processPpm(input, input.length, order, false);
}

export function ppmDecode(input, outputSize, order = 3) {
  const output = processPpm(input, outputSize, order, true);
  if (!ppmEncode(output, order).equals(input)) throw new Error('Invalid PPM termination');
  return output;
}

export function ppmHighEncode(input, order = 5) {
  return processPpm(input, input.length, order, false, true);
}

export function ppmHighDecode(input, outputSize, order = 5) {
  const output = processPpm(input, outputSize, order, true, true);
  if (!ppmHighEncode(output, order).equals(input)) throw new Error('Invalid high-order PPM termination');
  return output;
}
