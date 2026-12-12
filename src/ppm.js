// Finite-context prediction with escape/exclusion, written without a platform
// compression API. Both directions use integer 32-bit arithmetic intervals.
function processPpm(input, outputSize, order, decoding, modern = false, budget = Infinity) {
  if (!(modern ? [4, 5] : [1, 2, 3]).includes(order)) throw new Error('Invalid PPM order');
  const models = Array.from({ length: order + 1 }, () => new Map());
  const keys = new Float64Array(order + 1);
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
    if (!decoding && output.length >= budget) return null;
    excluded.fill(0);
    let symbol = decoding ? -1 : input[at];
    let found = false, foundLevel = 0;
    let hasExclusions = false;
    let excludedCount=0,excludedBefore=0;
    const depth = Math.min(order, at);
    if(depth>=1)keys[1]=history&255;
    if(depth>=2)keys[2]=history&65535;
    if(depth>=3)keys[3]=history&0xffffff;
    if(depth>=4)keys[4]=history>>>0;
    if(depth>=5)keys[5]=history;
    for (let level = depth; level >= 0; level--) {
      const key = keys[level];
      const model = models[level].get(key);
      if (!model) continue;
      const { symbols, frequencies } = model;
      if(!hasExclusions){
        const total=modern?model.total*2-symbols.length:model.total,escape=symbols.length;
        const scaled=decoding?target(total+escape):-1;
        let cumulative=0;
        for(let index=0;index<symbols.length;index++){
          const weight=modern?frequencies[index]*2-1:frequencies[index];
          if(decoding?scaled<cumulative+weight:symbols[index]===symbol){
            interval(cumulative,weight,total+escape);symbol=symbols[index];found=true;foundLevel=level;break;
          }
          cumulative+=weight;
        }
        if(found)break;
        interval(total,escape,total+escape);
        for(const value of symbols){excluded[value]=1;excludedCount++;if(!decoding&&value<symbol)excludedBefore++;}
        hasExclusions=true;continue;
      }
      let total = 0, escape = 0, hit = -1, hitStart = 0, hitWeight = 0;
      for (let index = 0; index < symbols.length; index++) {
        const value=symbols[index];
        if (!excluded[value]) {
          const weight=modern ? frequencies[index]*2-1 : frequencies[index];
          if(!decoding && value===symbol){hit=index;hitStart=total;hitWeight=weight;}
          total+=weight;escape++;
        }
      }
      if (!escape) continue;
      if(!decoding){
        if(hit>=0){interval(hitStart,hitWeight,total+escape);found=true;foundLevel=level;break;}
        interval(total,escape,total+escape);
        for(const value of symbols)if(!excluded[value]){excluded[value]=1;excludedCount++;if(value<symbol)excludedBefore++;}
        continue;
      }
      const scaled = decoding ? target(total + escape) : -1;
      let cumulative = 0;
      for (let index = 0; index < symbols.length; index++) {
        const value = symbols[index], frequency = frequencies[index];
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
      for (const value of symbols) if(!excluded[value]){excluded[value]=1;excludedCount++;}
    }
    if (!found) {
      const total=256-excludedCount;
      let rank=decoding?0:symbol-excludedBefore;
      if (!total) throw new Error('Invalid PPM escape');
      if(!decoding){
        if(excluded[symbol])throw new Error('Invalid PPM escape symbol');
        interval(rank,1,total);found=true;
      }
      const scaled = decoding ? target(total) : -1;
      for (let value = 0; decoding && value < 256; value++) {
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
      const key = keys[level];
      let model = models[level].get(key);
      if (!model) {
        if (modern && models[level].size >= 65536) continue;
        model = { symbols: [], frequencies: [], total: 0 }; models[level].set(key, model);
      }
      const { symbols, frequencies } = model;
      let index = symbols.indexOf(symbol);
      if (index < 0) { index = symbols.length; symbols.push(symbol); frequencies.push(0); }
      frequencies[index]++;
      model.total++;
      // Bound counters while keeping rare symbols available for exclusion.
      if (frequencies[index] >= 1024) {
        model.total=0;
        for (let index = 0; index < frequencies.length; index++) {
          frequencies[index] = (frequencies[index] + 1) >>> 1;
          model.total+=frequencies[index];
        }
      }
    }
    history = (modern ? history>>>0 : history&65535) * 256 + symbol;
  }
  if (!decoding) {
    pending++; emit(low < 0x40000000 ? 0 : 1);
    if (bits) output.push(byte * 2 ** (8 - bits));
    output.push(0, 0, 0, 0);
  }
  return Buffer.from(output);
}

export function ppmEncode(input, order = 3, budget = Infinity) {
  return processPpm(input, input.length, order, false, false, budget);
}

export function ppmDecode(input, outputSize, order = 3) {
  const output = processPpm(input, outputSize, order, true);
  if (!ppmEncode(output, order).equals(input)) throw new Error('Invalid PPM termination');
  return output;
}

export function ppmHighEncode(input, order = 5, budget = Infinity) {
  return processPpm(input, input.length, order, false, true, budget);
}

export function ppmHighDecode(input, outputSize, order = 5) {
  const output = processPpm(input, outputSize, order, true, true);
  if (!ppmHighEncode(output, order).equals(input)) throw new Error('Invalid high-order PPM termination');
  return output;
}
