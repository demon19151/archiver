// Lossless integer PCM coding. Parse RIFF chunks instead of guessing audio from
// entropy; keep the original header, padding and suffix bytes verbatim.
export function wavLayout(input) {
  if (input.length < 44 || input.toString('ascii', 0, 4) !== 'RIFF' || input.toString('ascii', 8, 12) !== 'WAVE') return null;
  let format, data;
  for (let at = 12; at + 8 <= input.length;) {
    const size = input.readUInt32LE(at + 4), start = at + 8;
    if (size > input.length - start) return null;
    const kind = input.toString('ascii', at, at + 4);
    if (kind === 'fmt ' && size >= 16) {
      const encoding = input.readUInt16LE(start), channels = input.readUInt16LE(start + 2);
      const width = input.readUInt16LE(start + 14), alignment = input.readUInt16LE(start + 12);
      if (encoding !== 1 || channels < 1 || channels > 8 || ![8,16,24,32].includes(width) || alignment !== channels * width / 8) return null;
      format = { channels, width };
    }
    if (kind === 'data' && !data) data = { offset: start, length: size };
    at = start + size + (size & 1);
  }
  if (!format || !data || data.length < format.channels * format.width / 8) return null;
  return { ...format, ...data };
}

function signed(value, range) {
  value = ((value % range) + range) % range;
  return value >= range / 2 ? value - range : value;
}

const prediction = (order, p1, p2, p3) => order === 0 ? 0 : order === 1 ? p1 : order === 2 ? 2 * p1 - p2 : 3 * p1 - 3 * p2 + p3;

function blockPlan(samples, channels, width, decorrelate) {
  const range = 2 ** width;
  const values = Array.from({ length: channels }, () => new Float64Array(samples[0].length));
  for (let channel = 0; channel < channels; channel++) {
    for (let at = 0; at < values[channel].length; at++) values[channel][at] = decorrelate && channel === 1 ? signed(samples[1][at] - samples[0][at], range) : samples[channel][at];
  }
  const plans = [];
  let total = 1;
  for (const channel of values) {
    let best = { order: -1, cost: channel.length * width, values: channel };
    for (let order = 0; order <= 3; order++) {
      const residuals = new Float64Array(channel.length);
      let p1 = 0, p2 = 0, p3 = 0;
      for (let at = 0; at < channel.length; at++) {
        const value = channel[at], residual = signed(value - prediction(order, p1, p2, p3), range);
        residuals[at] = residual < 0 ? -2 * residual - 1 : 2 * residual;
        p3 = p2; p2 = p1; p1 = value;
      }
      // Evaluate Rice parameters exactly, including unary quotient bits. A raw
      // channel bounds both worst-case size and decoding work on noisy audio.
      for (let k = 0; k < width; k++) {
        const divisor = 2 ** k;
        let cost = channel.length * (k + 1);
        if (cost >= best.cost) break;
        for (const residual of residuals) {
          cost += Math.floor(residual / divisor);
          if (cost >= best.cost) break;
        }
        if (cost < best.cost) best = { order, k, cost, values: residuals };
      }
    }
    plans.push(best); total += 8 + best.cost;
  }
  return { decorrelate, plans, total };
}

export function pcmRiceEncode(input, layout = wavLayout(input)) {
  if (!layout) return null;
  const { channels, width, offset, length } = layout;
  const bytes = width / 8, frames = Math.floor(length / (bytes * channels));
  const end = offset + frames * bytes * channels;
  const coded = Buffer.alloc(Math.ceil(frames * bytes * channels * 1.02) + 128 + Math.ceil(frames / 1024) * (channels + 1));
  let bit = 0;
  const write = (value, count) => {
    while (count) {
      const offset = bit & 7, take = Math.min(8-offset,count), shift = count-take;
      coded[bit >>> 3] |= (Math.floor(value / 2 ** shift) % 2 ** take) << (8-offset-take);
      bit += take; count -= take;
    }
  };
  for (let frame = 0; frame < frames; frame += 1024) {
    const count = Math.min(1024, frames - frame);
    const samples = Array.from({ length: channels }, () => new Float64Array(count));
    for (let at = 0; at < count; at++) for (let channel = 0; channel < channels; channel++) {
      const position = offset + ((frame + at) * channels + channel) * bytes;
      samples[channel][at] = width === 8 ? input[position] - 128 : input.readIntLE(position, bytes);
    }
    let chosen = blockPlan(samples, channels, width, false);
    if (channels === 2) {
      const alternative = blockPlan(samples, channels, width, true);
      if (alternative.total < chosen.total) chosen = alternative;
    }
    write(Number(chosen.decorrelate), 1);
    for (const plan of chosen.plans) {
      write(plan.order < 0 ? 255 : plan.order * width + plan.k, 8);
      if (plan.order < 0) {
        for (const value of plan.values) write(value < 0 ? value + 2 ** width : value, width);
      } else {
        const divisor = 2 ** plan.k;
        for (const value of plan.values) {
          const quotient = Math.floor(value / divisor);
          // Zero unary digits are already clear in the allocated buffer.
          bit += quotient;
          write(1, 1); write(value % divisor, plan.k);
        }
      }
    }
  }
  return { prefix: input.subarray(0, offset), suffix: input.subarray(end), coded: coded.subarray(0, Math.ceil(bit / 8)), layout, frames };
}

export function pcmRiceDecode(coded, output, layout, frames) {
  const { channels, width, offset } = layout;
  const bytes = width / 8, range = 2 ** width;
  let bit = 0;
  const read = count => {
    if (bit + count > coded.length * 8) throw new Error('Truncated PCM stream');
    let value = 0;
    while (count) {
      const offset = bit & 7, take = Math.min(8-offset,count);
      value = value * 2 ** take + ((coded[bit >>> 3] >>> (8-offset-take)) & ((1 << take)-1));
      bit += take; count -= take;
    }
    return value;
  };
  for (let frame = 0; frame < frames; frame += 1024) {
    const count = Math.min(1024, frames - frame), decorrelate = read(1);
    if (decorrelate && channels !== 2) throw new Error('Invalid PCM channel transform');
    const samples = Array.from({ length: channels }, () => new Float64Array(count));
    for (let channel = 0; channel < channels; channel++) {
      const descriptor = read(8), order = Math.floor(descriptor / width), k = descriptor % width;
      if (descriptor !== 255 && order > 3) throw new Error('Invalid PCM predictor');
      let p1 = 0, p2 = 0, p3 = 0;
      for (let at = 0; at < count; at++) {
        let value;
        if (descriptor === 255) value = signed(read(width), range);
        else {
          let quotient = 0;
          while (!read(1)) {
            if (++quotient > count * width) throw new Error('Invalid PCM Rice quotient');
          }
          const mapped = quotient * 2 ** k + read(k);
          if (mapped >= range) throw new Error('Invalid PCM residual');
          const residual = mapped % 2 ? -(mapped + 1) / 2 : mapped / 2;
          value = signed(prediction(order, p1, p2, p3) + residual, range);
        }
        samples[channel][at] = value;
        p3 = p2; p2 = p1; p1 = value;
      }
    }
    for (let at = 0; at < count; at++) for (let channel = 0; channel < channels; channel++) {
      const position = offset + ((frame + at) * channels + channel) * bytes;
      const value = decorrelate && channel === 1 ? signed(samples[0][at] + samples[1][at], range) : samples[channel][at];
      if (width === 8) output[position] = value + 128;
      else output.writeIntLE(value, position, bytes);
    }
  }
  const padding = coded.length * 8 - bit;
  if (padding > 7 || read(padding)) throw new Error('Invalid PCM padding');
  return output;
}
