import { createHash, timingSafeEqual } from 'node:crypto';
import { ppmEncode, ppmDecode, ppmHighEncode, ppmHighDecode } from './ppm.js';
import { contextEncode, contextDecode } from './context-model.js';
import { mixedContextEncode, mixedContextDecode, calibratedContextEncode, calibratedContextDecode } from './context-mixer.js';
import { lzRangeEncode, lzRangeDecode } from './lz-range.js';
import { hexPack, hexUnpack } from './hex-transform.js';
import { splitHexLanes, joinHexLanes } from './hex-lanes.js';
import { splitDelimited, joinDelimited } from './delimited-lanes.js';
import { wavLayout, pcmRiceEncode, pcmRiceDecode } from './pcm-rice.js';

export const MAX_ORIGINAL_SIZE = 128 * 1024 * 1024;
const MAGIC = Buffer.from('SARC');
const VERSION = 4;
const V3_VERSION = 3;
const V2_VERSION = 2;
const LEGACY_VERSION = 1;
const EXTENDED_METHOD_MARKER = 0xef;
const HEADER_SIZE = 28;
const STORE_HEADER_SIZE = 18;
const V3_HEADER_SIZE = 14;
const LEGACY_HEADER_SIZE = 64;
const COMPACT_ONE_BYTE_MARKER = 0xfe;
const WINDOW_SIZE = 65536;
const TOKEN_WINDOW_SIZE = 256 * 1024;
const MAX_DISTANCE_SLOT = 18;
const MAX_MATCH = 258;
const CONTEXT_BLOCK_SIZE = 128 * 1024;
const RECORD_TRANSPOSE_MARKER = 0;
const RECORD_STRIDES = [...new Set([
  ...Array.from({ length: 63 }, (_, index) => 4 + index * 4),
  ...Array.from({ length: 16 }, (_, index) => 256 + (index + 1) * 16),
  256, 640, 768, 1024, 2048, 4096
])].sort((a, b) => a - b);

function recordStrideFromTransform(id) {
  if (!Number.isInteger(id) || id < 16 || id >= 16 + RECORD_STRIDES.length) return 0;
  return RECORD_STRIDES[id - 16];
}

export class ArchiveError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status = 400) {
  throw new ArchiveError(code, message, status);
}

function sha256(data) {
  return createHash('sha256').update(data).digest();
}

function hash3(data, i) {
  return (((data[i] * 251 + data[i + 1]) * 251 + data[i + 2]) & 0xffff);
}

// LZSS stream: a flag byte followed by up to eight tokens. A literal is one
// byte; a match is distance (uint16 LE, minus one) and length (uint8, minus 3).
function lzssEncode(input, searchLimit = 48, windowSize = WINDOW_SIZE) {
  if (windowSize < WINDOW_SIZE || (windowSize & (windowSize - 1)) !== 0) fail('invalid_archive', 'Некорректный размер окна LZSS');
  const wideDistance = windowSize > WINDOW_SIZE;
  const n = input.length;
  const head = new Int32Array(65536);
  head.fill(-1);
  const previous = new Int32Array(windowSize);
  previous.fill(-1);
  const result = new Uint8Array((wideDistance ? n * 2 : n) + Math.ceil(n / 8) + 16);
  let resultLength = 0;
  let position = 0;

  const insert = (at) => {
    if (at + 2 >= n) return;
    const h = hash3(input, at);
    const slot = at & (windowSize - 1);
    previous[slot] = head[h];
    head[h] = at;
  };


  while (position < n) {
    const flagPosition = resultLength++;
    let flags = 0;
    for (let bit = 0; bit < 8 && position < n; bit++) {
      let bestLength = 0;
      let bestDistance = 0;
      if (position + 2 < n) {
        const h = hash3(input, position);
        let candidate = head[h];
        let examined = 0;
        const limit = Math.min(MAX_MATCH, n - position);
        while (candidate >= 0 && position - candidate <= windowSize && examined < searchLimit) {
          const max = limit;
          let length = 0;
          if (input[candidate + bestLength] === input[position + bestLength]) {
            while (length < max && input[candidate + length] === input[position + length]) length++;
          }
          if (length >= 3 && length > bestLength) {
            bestLength = length;
            bestDistance = position - candidate;
            if (length === limit) break;
          }
          const older = previous[candidate & (windowSize - 1)];
          // A ring slot may already belong to a newer position. Stop rather
          // than following a stale forward link or cycling the chain.
          if (older >= candidate) break;
          candidate = older;
          examined++;
        }
      }

      const minimumMatch = wideDistance ? writeVarUint(bestDistance).length + 2 : 3;
      if (bestLength >= minimumMatch && position + 1 < n) {
        // Lazy matching: check if position+1 yields a longer match.
        const hNext = hash3(input, position + 1);
        let candidateNext = head[hNext];
        let examinedNext = 0;
        const limitNext = Math.min(MAX_MATCH, n - position - 1);
        let nextBestLength = 0;
        while (candidateNext >= 0 && position + 1 - candidateNext <= windowSize && examinedNext < Math.min(searchLimit, 32)) {
          const maxNext = limitNext;
          let lenNext = 0;
          if (input[candidateNext + nextBestLength] === input[position + 1 + nextBestLength]) {
            while (lenNext < maxNext && input[candidateNext + lenNext] === input[position + 1 + lenNext]) lenNext++;
          }
          if (lenNext >= 3 && lenNext > nextBestLength) {
            nextBestLength = lenNext;
            if (lenNext === limitNext) break;
          }
          const olderNext = previous[candidateNext & (windowSize - 1)];
          if (olderNext >= candidateNext) break;
          candidateNext = olderNext;
          examinedNext++;
        }
        if (nextBestLength > bestLength + 1) {
          flags |= 1 << bit;
          result[resultLength++] = input[position];
          insert(position);
          position++;
          continue;
        }
      }
      if (bestLength >= minimumMatch) {
        const encodedDistance = bestDistance - 1;
        if (wideDistance) {
          for (const byte of writeVarUint(bestDistance)) result[resultLength++] = byte;
        } else {
          result[resultLength++] = encodedDistance & 0xff;
          result[resultLength++] = encodedDistance >>> 8;
        }
        result[resultLength++] = bestLength - 3;
        for (let j = 0; j < bestLength; j++) insert(position + j);
        position += bestLength;
      } else {
        flags |= 1 << bit;
        result[resultLength++] = input[position];
        insert(position);
        position++;
      }
    }
    result[flagPosition] = flags;
  }
  return Buffer.from(result.subarray(0, resultLength));
}

function lzssDecode(stream, outputSize) {
  const output = Buffer.alloc(outputSize);
  let inputPosition = 0;
  let outputPosition = 0;
  while (outputPosition < outputSize) {
    if (inputPosition >= stream.length) fail('invalid_archive', 'Обрезан поток LZSS');
    const flags = stream[inputPosition++];
    if (outputSize - outputPosition > 8 && inputPosition >= stream.length) fail('invalid_archive', 'Обрезан поток LZSS');
    for (let bit = 0; bit < 8 && outputPosition < outputSize; bit++) {
      if (flags & (1 << bit)) {
        if (inputPosition >= stream.length) fail('invalid_archive', 'Обрезан литеральный токен');
        output[outputPosition++] = stream[inputPosition++];
      } else {
        if (inputPosition + 3 > stream.length) fail('invalid_archive', 'Обрезанный токен LZSS');
        const distance = stream[inputPosition] | (stream[inputPosition + 1] << 8);
        const length = stream[inputPosition + 2] + 3;
        inputPosition += 3;
        if (distance >= outputPosition || distance >= WINDOW_SIZE) {
          fail('invalid_archive', 'Некорректное расстояние LZSS');
        }
        if (outputPosition + length > outputSize) {
          fail('invalid_archive', 'Токен LZSS выходит за размер файла');
        }
        for (let j = 0; j < length; j++) {
          output[outputPosition] = output[outputPosition - distance - 1];
          outputPosition++;
        }
      }
    }
  }
  if (inputPosition !== stream.length) fail('invalid_archive', 'Лишние данные в потоке LZSS');
  return output;
}

function buildHuffman(input) {
  const frequencies = new Uint32Array(256);
  for (const byte of input) frequencies[byte]++;
  if (!input.length) return { lengths: new Uint8Array(256), data: Buffer.alloc(0), decodedSize: 0 };
  const table = huffmanCodesFromFrequencies(frequencies);
  if (!table) return null;
  const { lengths, codes } = table;

  let totalBits = 0;
  for (let symbol = 0; symbol < 256; symbol++) totalBits += frequencies[symbol] * lengths[symbol];
  const encoded = new Uint8Array(Math.ceil(totalBits / 8) + 1);
  let outPosition = 0;
  let pending = 0;
  let pendingBits = 0;
  for (const symbol of input) {
    let remaining = lengths[symbol];
    const symbolCode = codes[symbol];
    while (remaining) {
      const take = Math.min(8 - pendingBits, remaining);
      const shift = remaining - take;
      const part = (symbolCode >>> shift) & ((1 << take) - 1);
      pending = (pending << take) | part;
      pendingBits += take;
      remaining -= take;
      if (pendingBits === 8) {
        encoded[outPosition++] = pending;
        pending = 0;
        pendingBits = 0;
      }
    }
  }
  if (pendingBits) encoded[outPosition++] = pending * (2 ** (8 - pendingBits));
  return { lengths, data: Buffer.from(encoded.subarray(0, outPosition)), decodedSize: input.length };
}

function decodeHuffman(data, lengths, outputSize) {
  const counts = new Uint32Array(32);
  let maxLength = 0;
  for (const length of lengths) {
    if (length > 31) fail('invalid_archive', 'Недопустимая длина кода Хаффмана');
    if (length) {
      counts[length]++;
      maxLength = Math.max(maxLength, length);
    }
  }
  if (outputSize === 0) {
    if (data.length !== 0) fail('invalid_archive', 'Данные для пустого потока Хаффмана');
    return Buffer.alloc(0);
  }
  if (maxLength === 0) fail('invalid_archive', 'Пустая таблица Хаффмана');
  const firstCode = new Uint32Array(32);
  const nextCode = new Uint32Array(32);
  let code = 0;
  for (let length = 1; length <= maxLength; length++) {
    code = (code + counts[length - 1]) * 2;
    if (code + counts[length] > 2 ** length) fail('invalid_archive', 'Повреждена таблица Хаффмана');
    firstCode[length] = code;
    nextCode[length] = code;
  }
  const byLength = Array.from({ length: maxLength + 1 }, () => new Map());
  for (let symbol = 0; symbol < 256; symbol++) {
    const length = lengths[symbol];
    if (length) byLength[length].set(nextCode[length]++, symbol);
  }

  const output = Buffer.alloc(outputSize);
  let inputPosition = 0;
  let currentByte = 0;
  let bitsLeft = 0;
  const readBit = () => {
    if (!bitsLeft) {
      if (inputPosition >= data.length) fail('invalid_archive', 'Обрезан поток Хаффмана');
      currentByte = data[inputPosition++];
      bitsLeft = 8;
    }
    const bit = (currentByte & 0x80) ? 1 : 0;
    currentByte = (currentByte << 1) & 0xff;
    bitsLeft--;
    return bit;
  };
  for (let out = 0; out < outputSize; out++) {
    let value = 0;
    let found = false;
    for (let length = 1; length <= maxLength; length++) {
      value = value * 2 + readBit();
      const symbol = byLength[length].get(value);
      if (symbol !== undefined) {
        output[out] = symbol;
        found = true;
        break;
      }
    }
    if (!found) fail('invalid_archive', 'Некорректный код Хаффмана');
  }
  if (inputPosition < data.length) {
    // The only permissible remaining bits are zero padding in the last byte.
    if (bitsLeft && currentByte !== 0) fail('invalid_archive', 'Некорректное заполнение Хаффмана');
    if (inputPosition !== data.length - (bitsLeft ? 1 : 0)) fail('invalid_archive', 'Лишние данные Хаффмана');
  }
  return output;
}

function huffmanParams(huffman) {
  let symbolCount = 0;
  for (const length of huffman.lengths) if (length) symbolCount++;
  const params = Buffer.alloc(6 + symbolCount * 2);
  params.writeUInt32LE(huffman.decodedSize, 0);
  params.writeUInt16LE(symbolCount, 4);
  let position = 6;
  for (let symbol = 0; symbol < 256; symbol++) {
    if (huffman.lengths[symbol]) {
      params[position++] = symbol;
      params[position++] = huffman.lengths[symbol];
    }
  }
  return params;
}

// An additional representation of the SAME Huffman stream: separate symbols
// from code lengths, packing two lengths into one byte (only lengths <= 15).
function compactHuffmanParams(method, params) {
  const offset = method === 6 ? 1 : 0;
  const count = params.readUInt16LE(offset + 4);
  for (let i = 0; i < count; i++) if (params[offset + 7 + i * 2] > 15) return null;
  const compact = Buffer.alloc(1 + offset + 6 + count + Math.ceil(count / 2));
  compact[0] = method;
  if (offset) compact[1] = params[0];
  params.copy(compact, 1 + offset, offset, offset + 6);
  const symbolsStart = 7 + offset;
  const lengthsStart = symbolsStart + count;
  for (let i = 0; i < count; i++) {
    compact[symbolsStart + i] = params[offset + 6 + i * 2];
    compact[lengthsStart + (i >>> 1)] |= params[offset + 7 + i * 2] << (i % 2 ? 0 : 4);
  }
  return compact;
}

function expandCompactHeader(header) {
  const params = header.params;
  const method = params[0];
  if (![1, 2, 3, 6].includes(method)) fail('invalid_archive', 'Некорректный метод компактной таблицы');
  const offset = method === 6 ? 1 : 0;
  const count = params.readUInt16LE(5 + offset);
  const expanded = Buffer.alloc(offset + 6 + count * 2);
  if (offset) expanded[0] = params[1];
  params.copy(expanded, offset, 1 + offset, 7 + offset);
  const symbolsStart = 7 + offset;
  const lengthsStart = symbolsStart + count;
  for (let i = 0; i < count; i++) {
    expanded[offset + 6 + i * 2] = params[symbolsStart + i];
    expanded[offset + 7 + i * 2] = (params[lengthsStart + (i >>> 1)] >>> (i % 2 ? 0 : 4)) & 15;
  }
  if (count % 2 && (params[params.length - 1] & 15)) fail('invalid_archive', 'Некорректное заполнение таблицы');
  return { ...header, method, params: expanded };
}

function createArchive(method, original, params, payload, checksum) {
  // SARC v4 uses a method-specific one-byte signature. For stored data the
  // payload length is implicit; compressed methods carry an original-size
  // varint and a four-byte SHA-256 check before method parameters.
  if (method === 0) return Buffer.concat([Buffer.from([0xf0]), checksum.subarray(0, 4), payload]);
  if (method >= 16) {
    return Buffer.concat([
      Buffer.from([EXTENDED_METHOD_MARKER, ...writeVarUint(method), ...writeVarUint(original.length)]),
      checksum.subarray(0, 4), Buffer.from(writeVarUint(params.length)), params, payload
    ]);
  }
  const prefix = Buffer.from([0xf0 + method, ...writeVarUint(original.length)]);
  return Buffer.concat([prefix, checksum.subarray(0, 4), params, payload]);
}

// Modular word deltas preserve every bit, including headers and odd tails.
function wordDelta(input, stride, order, inverse = false) {
  const output = Buffer.from(input);
  for (let pass = 0; pass < order; pass++) {
    let previous = 0;
    for (let at = 0; at + stride <= output.length; at += stride) {
      const value = stride === 2 ? output.readUInt16LE(at) : output.readUInt32LE(at);
      const encoded = inverse ? (value + previous) >>> 0 : (value - previous) >>> 0;
      if (stride === 2) output.writeUInt16LE(encoded & 0xffff, at);
      else output.writeUInt32LE(encoded, at);
      previous = inverse ? encoded : value;
    }
  }
  return output;
}

function huffmanCodesFromFrequencies(frequencies) {
  const nodes = [];
  const queue = [];
  const less = (a, b) => nodes[a].frequency < nodes[b].frequency ||
    (nodes[a].frequency === nodes[b].frequency && a < b);
  const push = index => {
    let at = queue.length;
    queue.push(index);
    while (at) {
      const parent = (at - 1) >>> 1;
      if (!less(index, queue[parent])) break;
      queue[at] = queue[parent]; at = parent;
    }
    queue[at] = index;
  };
  const pop = () => {
    const root = queue[0], last = queue.pop();
    if (queue.length) {
      let at = 0;
      while (at * 2 + 1 < queue.length) {
        let child = at * 2 + 1;
        if (child + 1 < queue.length && less(queue[child + 1], queue[child])) child++;
        if (!less(queue[child], last)) break;
        queue[at] = queue[child]; at = child;
      }
      queue[at] = last;
    }
    return root;
  };
  for (let symbol = 0; symbol < frequencies.length; symbol++) {
    if (frequencies[symbol]) {
      nodes.push({ frequency: frequencies[symbol], symbol, left: -1, right: -1 });
      push(nodes.length - 1);
    }
  }
  if (!queue.length) return null;
  while (queue.length > 1) {
    const left = pop();
    const right = pop();
    nodes.push({ frequency: nodes[left].frequency + nodes[right].frequency, symbol: -1, left, right });
    push(nodes.length - 1);
  }

  const lengths = new Uint8Array(frequencies.length);
  const walk = (index, depth) => {
    const node = nodes[index];
    if (node.symbol >= 0) {
      lengths[node.symbol] = depth || 1;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(queue[0], 0);

  const counts = new Uint32Array(32);
  let maxLength = 0;
  for (const length of lengths) {
    if (length > 31) return null;
    if (length) {
      counts[length]++;
      maxLength = Math.max(maxLength, length);
    }
  }
  const codes = new Uint32Array(frequencies.length);
  const nextCode = new Uint32Array(32);
  let code = 0;
  for (let length = 1; length <= maxLength; length++) {
    code = (code + counts[length - 1]) * 2;
    if (code + counts[length] > 2 ** length) return null;
    nextCode[length] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length) codes[symbol] = nextCode[length]++;
  }
  return { lengths, codes, maxLength };
}

function walkLzssTokens(input, stream, visit, wideDistance = false) {
  let streamPosition = 0;
  let outputPosition = 0;
  while (outputPosition < input.length) {
    if (streamPosition >= stream.length) return false;
    const flags = stream[streamPosition++];
    for (let bit = 0; bit < 8 && outputPosition < input.length; bit++) {
      if (flags & (1 << bit)) {
        if (streamPosition >= stream.length) return false;
        visit(input[outputPosition], 0, 0);
        streamPosition++;
        outputPosition++;
      } else {
        let distance;
        let length;
        if (wideDistance) {
          const state = { position: streamPosition };
          try {
            distance = readVarUint(stream, state);
          } catch {
            return false;
          }
          streamPosition = state.position;
          if (streamPosition >= stream.length) return false;
          length = stream[streamPosition++] + 3;
        } else {
          if (streamPosition + 3 > stream.length) return false;
          distance = (stream[streamPosition] | (stream[streamPosition + 1] << 8)) + 1;
          length = stream[streamPosition + 2] + 3;
          streamPosition += 3;
        }
        if (distance > outputPosition || outputPosition + length > input.length) return false;
        visit(256 + length - 3, distance, length);
        outputPosition += length;
      }
    }
  }
  return streamPosition === stream.length;
}

// A DEFLATE-like token stream written from scratch: literals and match lengths
// have separate canonical Huffman codes, while distances use logarithmic
// slots plus low-order extra bits. The legacy LZSS format remains supported.
function lzTokenHuffmanEncode(input, lzStream, wideDistance = false) {
  const tokenFrequencies = new Uint32Array(512);
  const distanceFrequencies = new Uint32Array(MAX_DISTANCE_SLOT + 1);
  let extraBits = 0;
  let tokenCount = 0;
  const countToken = (symbol, distance, length) => {
    tokenFrequencies[symbol]++;
    tokenCount++;
    if (distance) {
      const slot = 31 - Math.clz32(distance);
      distanceFrequencies[slot]++;
      extraBits += slot;
    }
  };
  if (!walkLzssTokens(input, lzStream, countToken, wideDistance) || !tokenCount) return null;
  const tokenCodes = huffmanCodesFromFrequencies(tokenFrequencies);
  const distanceCodes = huffmanCodesFromFrequencies(distanceFrequencies);
  if (!tokenCodes || (distanceFrequencies.some(Boolean) && !distanceCodes)) return null;

  let totalBits = extraBits;
  for (let symbol = 0; symbol < tokenFrequencies.length; symbol++) {
    totalBits += tokenFrequencies[symbol] * tokenCodes.lengths[symbol];
  }
  for (let symbol = 0; symbol < distanceFrequencies.length; symbol++) {
    if (distanceFrequencies[symbol]) totalBits += distanceFrequencies[symbol] * distanceCodes.lengths[symbol];
  }
  const paramsBytes = 3 + tokenFrequencies.reduce((count, frequency) => count + (frequency ? 3 : 0), 0)
    + distanceFrequencies.reduce((count, frequency) => count + (frequency ? 2 : 0), 0);
  const estimatedPayloadSize = 1 + writeVarUint(paramsBytes).length + paramsBytes + Math.ceil(totalBits / 8);
  const estimatedArchiveSize = 1 + writeVarUint(input.length).length + 4 + estimatedPayloadSize;
  const staticBitsEstimate = tokenCount * 9 + distanceFrequencies.reduce((sum, count) => sum + count * 5, 0) + extraBits;
  const staticArchiveSize = 1 + writeVarUint(input.length).length + 4 + 1 + 1 + 2 + Math.ceil(staticBitsEstimate / 8);
  if (Math.min(estimatedArchiveSize, staticArchiveSize) >= input.length + 5) return null;
  const bitstream = Buffer.alloc(Math.ceil(totalBits / 8));
  let bitPosition = 0;
  const writeBits = (value, count) => {
    while (count) {
      const offset = bitPosition & 7;
      const take = Math.min(8 - offset, count);
      const shift = count - take;
      const part = (value >>> shift) & ((1 << take) - 1);
      bitstream[bitPosition >>> 3] |= part << (8 - offset - take);
      bitPosition += take;
      count -= take;
    }
  };
  const writeSymbol = (symbol, table) => writeBits(table.codes[symbol], table.lengths[symbol]);
  const encodeToken = (symbol, distance) => {
    writeSymbol(symbol, tokenCodes);
    if (distance) {
      const slot = 31 - Math.clz32(distance);
      writeSymbol(slot, distanceCodes);
      if (slot) writeBits(distance - 2 ** slot, slot);
    }
  };
  if (!walkLzssTokens(input, lzStream, encodeToken, wideDistance) || bitPosition !== totalBits) return null;

  const tokenCountUsed = tokenFrequencies.reduce((count, frequency) => count + (frequency ? 1 : 0), 0);
  const distanceCountUsed = distanceFrequencies.reduce((count, frequency) => count + (frequency ? 1 : 0), 0);
  const params = Buffer.alloc(3 + tokenCountUsed * 3 + distanceCountUsed * 2);
  params.writeUInt16LE(tokenCountUsed, 0);
  let position = 2;
  for (let symbol = 0; symbol < tokenFrequencies.length; symbol++) {
    if (!tokenFrequencies[symbol]) continue;
    params.writeUInt16LE(symbol, position);
    params[position + 2] = tokenCodes.lengths[symbol];
    position += 3;
  }
  params[position++] = distanceCountUsed;
  for (let symbol = 0; symbol < distanceFrequencies.length; symbol++) {
    if (!distanceFrequencies[symbol]) continue;
    params[position++] = symbol;
    params[position++] = distanceCodes.lengths[symbol];
  }

  // For small files the dynamic Huffman table can exceed the compression gain.
  // Offer a static variant: fixed-length codes, no params table.
  if (params.length > 64) {
    let staticBits = extraBits;
    for (let symbol = 0; symbol < tokenFrequencies.length; symbol++) {
      staticBits += tokenFrequencies[symbol] * 9;
    }
    for (let symbol = 0; symbol < distanceFrequencies.length; symbol++) {
      if (distanceFrequencies[symbol]) staticBits += distanceFrequencies[symbol] * 5;
    }
    const staticPayloadSize = Math.ceil(staticBits / 8);
    if (1 + 2 + staticPayloadSize < writeVarUint(params.length).length + params.length + bitstream.length) {
      const staticStream = Buffer.alloc(staticPayloadSize);
      let staticBitPos = 0;
      const writeStaticBits = (value, count) => {
        while (count) {
          const offset = staticBitPos & 7;
          const take = Math.min(8 - offset, count);
          const shift = count - take;
          const part = (value >>> shift) & ((1 << take) - 1);
          staticStream[staticBitPos >>> 3] |= part << (8 - offset - take);
          staticBitPos += take;
          count -= take;
        }
      };
      const encodeStatic = (symbol, distance) => {
        writeStaticBits(symbol, 9);
        if (distance) {
          const slot = 31 - Math.clz32(distance);
          writeStaticBits(slot, 5);
          if (slot) writeStaticBits(distance - 2 ** slot, slot);
        }
      };
      if (walkLzssTokens(input, lzStream, encodeStatic, wideDistance)) {
        const staticParams = Buffer.from([0xff, 0xff]);
        return { params: staticParams, payload: staticStream, static: true };
      }
    }
  }

  return { params, payload: bitstream };
}

function readLzTokenHuffmanParams(params) {
  if (params.length === 2 && params[0] === 0xff && params[1] === 0xff) {
    const tokenLengths = new Uint8Array(512).fill(9);
    const distanceLengths = new Uint8Array(MAX_DISTANCE_SLOT + 1).fill(5);
    return { tokenTable: canonicalDecodeTable(tokenLengths), distanceTable: canonicalDecodeTable(distanceLengths) };
  }
  if (params.length < 3) fail('invalid_archive', 'Обрезаны параметры токенного LZ');
  const tokenCount = params.readUInt16LE(0);
  if (!tokenCount || tokenCount > 512 || params.length < 3 + tokenCount * 3) fail('invalid_archive', 'Некорректная таблица токенов LZ');
  const tokenLengths = new Uint8Array(512);
  const tokenFrequencies = new Uint32Array(512);
  let position = 2;
  for (let i = 0; i < tokenCount; i++) {
    const symbol = params.readUInt16LE(position);
    const length = params[position + 2];
    if (symbol >= tokenLengths.length || !length || length > 31 || tokenLengths[symbol]) fail('invalid_archive', 'Некорректный код токена LZ');
    tokenLengths[symbol] = length;
    tokenFrequencies[symbol] = 1;
    position += 3;
  }
  const distanceCount = params[position++];
  if (distanceCount > MAX_DISTANCE_SLOT + 1 || params.length !== position + distanceCount * 2) fail('invalid_archive', 'Некорректная таблица расстояний LZ');
  const distanceLengths = new Uint8Array(MAX_DISTANCE_SLOT + 1);
  const distanceFrequencies = new Uint32Array(MAX_DISTANCE_SLOT + 1);
  for (let i = 0; i < distanceCount; i++) {
    const symbol = params[position++];
    const length = params[position++];
    if (symbol > MAX_DISTANCE_SLOT || !length || length > 31 || distanceLengths[symbol]) fail('invalid_archive', 'Некорректный код расстояния LZ');
    distanceLengths[symbol] = length;
    distanceFrequencies[symbol] = 1;
  }
  if (!distanceCount) fail('invalid_archive', 'Нет таблицы расстояний для LZ');
  const tokenTable = canonicalDecodeTable(tokenLengths);
  const distanceTable = distanceCount ? canonicalDecodeTable(distanceLengths) : null;
  return { tokenTable, distanceTable };
}

function canonicalDecodeTable(lengths) {
  const counts = new Uint32Array(32);
  let maxLength = 0;
  for (const length of lengths) {
    if (length) {
      counts[length]++;
      maxLength = Math.max(maxLength, length);
    }
  }
  if (!maxLength) fail('invalid_archive', 'Пустая таблица токенного LZ');
  const byLength = Array.from({ length: maxLength + 1 }, () => new Map());
  const nextCode = new Uint32Array(32);
  let code = 0;
  for (let length = 1; length <= maxLength; length++) {
    code = (code + counts[length - 1]) * 2;
    if (code + counts[length] > 2 ** length) fail('invalid_archive', 'Повреждена таблица токенного LZ');
    nextCode[length] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length) byLength[length].set(nextCode[length]++, symbol);
  }
  return { byLength, maxLength };
}

function lzTokenHuffmanDecode(payload, params, outputSize, maxDistance = WINDOW_SIZE) {
  const { tokenTable, distanceTable } = readLzTokenHuffmanParams(params);
  let bitPosition = 0;
  const totalBits = payload.length * 8;
  const readBits = count => {
    if (bitPosition + count > totalBits) fail('invalid_archive', 'Обрезан токенный поток LZ');
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = value * 2 + ((payload[bitPosition >>> 3] >>> (7 - (bitPosition & 7))) & 1);
      bitPosition++;
    }
    return value;
  };
  const readSymbol = table => {
    if (!table) fail('invalid_archive', 'Отсутствует таблица расстояний LZ');
    let code = 0;
    for (let length = 1; length <= table.maxLength; length++) {
      code = code * 2 + readBits(1);
      const symbol = table.byLength[length].get(code);
      if (symbol !== undefined) return symbol;
    }
    fail('invalid_archive', 'Некорректный код токенного LZ');
  };

  const output = Buffer.alloc(outputSize);
  let written = 0;
  while (written < outputSize) {
    const symbol = readSymbol(tokenTable);
    if (symbol < 256) {
      output[written++] = symbol;
      continue;
    }
    const length = symbol - 256 + 3;
    const slot = readSymbol(distanceTable);
    const distance = 2 ** slot + (slot ? readBits(slot) : 0);
    if (length > MAX_MATCH || distance > written || distance > maxDistance || written + length > outputSize) fail('invalid_archive', 'Некорректная ссылка токенного LZ');
    for (let i = 0; i < length; i++) {
      output[written] = output[written - distance];
      written++;
    }
  }
  const padding = totalBits - bitPosition;
  if (padding > 7 || (padding && readBits(padding) !== 0)) fail('invalid_archive', 'Некорректное заполнение токенного LZ');
  return output;
}

const LZ_LENGTH_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LZ_LENGTH_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const LZ_LENGTH_SLOT = Uint8Array.from({ length: 259 }, (_, length) => {
  let slot = 0;
  while (slot < 28 && length >= LZ_LENGTH_BASE[slot + 1]) slot++;
  return slot;
});

function codesFromLengths(lengths) {
  const table = canonicalDecodeTable(lengths);
  const counts = new Uint32Array(32), next = new Uint32Array(32);
  const codes = new Uint32Array(lengths.length);
  for (const length of lengths) if (length) counts[length]++;
  let code = 0;
  for (let length = 1; length <= table.maxLength; length++) {
    code = (code + counts[length - 1]) * 2;
    next[length] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) if (lengths[symbol]) codes[symbol] = next[lengths[symbol]]++;
  return { lengths, codes };
}

function groupedLzTables(params) {
  if (!params.length || params[0] > 3) fail('invalid_archive', 'Некорректные таблицы LZ');
  let tokens, distances;
  if (!(params[0] & 2)) {
    if (params.length !== 1) fail('invalid_archive', 'Лишние параметры LZ');
    tokens = Uint8Array.from({ length: 288 }, (_, s) => s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8);
    distances = new Uint8Array(32).fill(5);
  } else {
    const lengths = new Uint8Array(304);
    let written = 0;
    for (let at = 1; at < params.length; at++) {
      const length = params[at] >>> 4, count = (params[at] & 15) + 1;
      if (written + count > lengths.length) fail('invalid_archive', 'Некорректные длины LZ');
      lengths.fill(length, written, written + count);
      written += count;
    }
    if (written !== lengths.length) fail('invalid_archive', 'Обрезанные длины LZ');
    tokens = lengths.subarray(0, 285);
    distances = lengths.subarray(285);
  }
  return { tokens, distances };
}

function groupedLzEncode(input, stream, wide = false) {
  const tf = new Uint32Array(285), df = new Uint32Array(19);
  if (!walkLzssTokens(input, stream, (literal, distance, length) => {
    const slot = distance ? LZ_LENGTH_SLOT[length] : -1;
    const symbol = distance ? 256 + slot : literal;
    const ds = distance ? 31 - Math.clz32(distance) : 0;
    tf[symbol]++;
    if (distance) df[ds]++;
  }, wide)) return null;
  const fixedParams = Buffer.from([wide ? 1 : 0]);
  const fixed = groupedLzTables(fixedParams);
  const options = [{ params: fixedParams, tc: codesFromLengths(fixed.tokens), dc: codesFromLengths(fixed.distances) }];
  const tc = huffmanCodesFromFrequencies(tf), dc = huffmanCodesFromFrequencies(df);
  if (tc && tc.maxLength <= 15 && (!dc || dc.maxLength <= 15)) {
    const lengths = Uint8Array.from([...tc.lengths, ...(dc ? dc.lengths : new Uint8Array(19))]);
    const bytes = [2 | (wide ? 1 : 0)];
    for (let at = 0; at < lengths.length;) {
      let count = 1;
      while (count < 16 && at + count < lengths.length && lengths[at + count] === lengths[at]) count++;
      bytes.push((lengths[at] << 4) | (count - 1));
      at += count;
    }
    options.push({ params: Buffer.from(bytes), tc, dc });
  }
  let best;
  for (const option of options) {
    let totalBits = 0;
    for (let symbol = 0; symbol < tf.length; symbol++) {
      totalBits += tf[symbol] * option.tc.lengths[symbol];
      if (symbol >= 256) totalBits += tf[symbol] * LZ_LENGTH_EXTRA[symbol - 256];
    }
    for (let ds = 0; ds < df.length; ds++) if (df[ds]) totalBits += df[ds] * (option.dc.lengths[ds] + ds);
    const total = writeVarUint(option.params.length).length + option.params.length + Math.ceil(totalBits / 8);
    if (!best || total < best.total) best = { ...option, total, totalBits };
  }
  const payload = Buffer.alloc(Math.ceil(best.totalBits / 8));
  let position = 0;
  const write = (value, count) => {
    while (count) {
      const offset = position & 7, take = Math.min(8 - offset, count);
      payload[position >>> 3] |= ((value >>> (count - take)) & ((1 << take) - 1)) << (8 - offset - take);
      position += take; count -= take;
    }
  };
  walkLzssTokens(input, stream, (literal, distance, length) => {
    const slot = distance ? LZ_LENGTH_SLOT[length] : -1;
    const symbol = distance ? 256 + slot : literal;
    write(best.tc.codes[symbol], best.tc.lengths[symbol]);
    if (distance) {
      const ds = 31 - Math.clz32(distance);
      write(length - LZ_LENGTH_BASE[slot], LZ_LENGTH_EXTRA[slot]);
      write(best.dc.codes[ds], best.dc.lengths[ds]);
      write(distance - 2 ** ds, ds);
    }
  }, wide);
  return { params: best.params, payload };
}

// Shortest-path parsing prices matches in the final grouped-Huffman alphabet,
// rather than the intermediate byte-oriented LZSS representation. The graph
// includes short nearby matches even when a longer far-away match exists.
function costLzEncode(input, seedStream, wide = false) {
  const n = input.length, window = wide ? TOKEN_WINDOW_SIZE : WINDOW_SIZE;
  const tf = new Uint32Array(285).fill(1), df = new Uint32Array(19).fill(1);
  walkLzssTokens(input, seedStream, (literal, distance, length) => {
    tf[distance ? 256 + LZ_LENGTH_SLOT[length] : literal]++;
    if (distance) df[31 - Math.clz32(distance)]++;
  }, wide);
  const tc = huffmanCodesFromFrequencies(tf), dc = huffmanCodesFromFrequencies(df);
  if (!tc || !dc) return null;
  const head = new Int32Array(65536).fill(-1), previous = new Int32Array(window).fill(-1);
  const costs = new Float64Array(n + 1).fill(Infinity);
  const lengths = new Uint16Array(n + 1), distances = new Uint32Array(n + 1);
  costs[0] = 0;
  const lengthCost = Uint8Array.from({ length: 259 }, (_, length) => {
    const slot = LZ_LENGTH_SLOT[length];
    return tc.lengths[256 + slot] + LZ_LENGTH_EXTRA[slot];
  });
  const rangeEnd = new Uint16Array(259);
  for (let size = 258; size >= 3; size--) {
    rangeEnd[size] = size < 258 && LZ_LENGTH_SLOT[size] === LZ_LENGTH_SLOT[size + 1] ? rangeEnd[size + 1] : size;
  }
  for (let at = 0; at < n; at++) {
    const cost = costs[at];
    const literalCost = cost + tc.lengths[input[at]];
    if (literalCost < costs[at + 1]) {
      costs[at + 1] = literalCost; lengths[at + 1] = 1; distances[at + 1] = 0;
    }
    if (at + 2 >= n) continue;
    const hash = hash3(input, at);
    let candidate = head[hash], examined = 0, longest = 2;
    const max = Math.min(MAX_MATCH, n - at);
    while (candidate >= 0 && at - candidate <= window && examined++ < 64) {
      let length = 0;
      if (input[candidate + longest] === input[at + longest] && input[candidate] === input[at] && input[candidate + 1] === input[at + 1] && input[candidate + 2] === input[at + 2]) {
        while (length < max && input[candidate + length] === input[at + length]) length++;
      }
      if (length > longest) {
        const distance = at - candidate, slot = 31 - Math.clz32(distance);
        const matchCost = cost + dc.lengths[slot] + slot;
        for (let size = longest + 1; size <= length; size++) {
          // Keep all short lengths and range boundaries, plus the longest
          // match. This bounds parsing work on very repetitive megabyte files.
          if (size > 48) size = Math.min(length, rangeEnd[size]);
          const total = matchCost + lengthCost[size];
          if (total < costs[at + size]) {
            costs[at + size] = total; lengths[at + size] = size; distances[at + size] = distance;
          }
        }
        longest = length;
        if (length === max) break;
      }
      const older = previous[candidate & (window - 1)];
      if (older >= candidate) break;
      candidate = older;
    }
    previous[at & (window - 1)] = head[hash];
    head[hash] = at;
  }
  const path = [];
  for (let end = n; end > 0; end -= lengths[end]) {
    if (!lengths[end]) return null;
    path.push(end);
  }
  const output = Buffer.alloc(n * 2 + Math.ceil(n / 8) + 16);
  let written = 0, position = 0, flagPosition = 0, flags = 0, bit = 0;
  for (let index = path.length - 1; index >= 0; index--) {
    if (!bit) { flagPosition = written++; flags = 0; }
    const end = path[index], length = lengths[end], distance = distances[end];
    if (!distance) { flags |= 1 << bit; output[written++] = input[position]; }
    else {
      if (wide) for (const byte of writeVarUint(distance)) output[written++] = byte;
      else { output[written++] = (distance - 1) & 255; output[written++] = (distance - 1) >>> 8; }
      output[written++] = length - 3;
    }
    position += length;
    output[flagPosition] = flags;
    bit = (bit + 1) & 7;
  }
  return output.subarray(0, written);
}

function groupedLzDecode(payload, params, outputSize) {
  const lengths = groupedLzTables(params);
  const tokens = canonicalDecodeTable(lengths.tokens);
  const distances = lengths.distances.some(Boolean) ? canonicalDecodeTable(lengths.distances) : null;
  let position = 0;
  const read = count => {
    if (position + count > payload.length * 8) fail('invalid_archive', 'Обрезанный поток LZ');
    let value = 0;
    for (let bit = 0; bit < count; bit++, position++) value = value * 2 + ((payload[position >>> 3] >>> (7 - (position & 7))) & 1);
    return value;
  };
  const symbol = table => {
    if (!table) fail('invalid_archive', 'Отсутствует таблица LZ');
    let code = 0;
    for (let length = 1; length <= table.maxLength; length++) {
      code = code * 2 + read(1);
      const value = table.byLength[length].get(code);
      if (value !== undefined) return value;
    }
    fail('invalid_archive', 'Некорректный код LZ');
  };
  const output = Buffer.alloc(outputSize);
  let written = 0;
  while (written < outputSize) {
    const value = symbol(tokens);
    if (value < 256) { output[written++] = value; continue; }
    const slot = value - 256;
    if (slot > 28) fail('invalid_archive', 'Некорректная длина LZ');
    const length = LZ_LENGTH_BASE[slot] + read(LZ_LENGTH_EXTRA[slot]);
    const ds = symbol(distances);
    if (ds > 18) fail('invalid_archive', 'Некорректное расстояние LZ');
    const distance = 2 ** ds + read(ds);
    if (distance > written || distance > (params[0] & 1 ? TOKEN_WINDOW_SIZE : WINDOW_SIZE) || written + length > outputSize) fail('invalid_archive', 'Некорректная ссылка LZ');
    for (let i = 0; i < length; i++, written++) output[written] = output[written - distance];
  }
  const padding = payload.length * 8 - position;
  if (padding > 7 || read(padding)) fail('invalid_archive', 'Некорректное заполнение LZ');
  return output;
}

function numericTransform(input, id, inverse = false) {
  const recordStride = recordStrideFromTransform(id);
  if (![8, 9, 10, 11].includes(id) && !recordStride) fail('invalid_archive', 'Неизвестный числовой фильтр');
  if (recordStride) return inverse ? restoreDeltaStride(Buffer.from(input), recordStride) : deltaStride(input, recordStride);
  const stride = id <= 9 ? 2 : 4;
  const order = id % 2 === 0 ? 1 : 2;
  return inverse
    ? wordDelta(byteUnshuffle(input, stride, input.length), stride, order, true)
    : byteShuffle(wordDelta(input, stride, order), stride);
}

function chooseWordTransform(input) {
  if (input.length < 8192 || input.length > 2 * 1024 * 1024) return 0;
  const size = Math.min(8192, input.length);
  const starts = [0, Math.floor((input.length - size) / 2 / 4) * 4, Math.floor((input.length - size) / 4) * 4];
  let best = { id: 0, gain: 0.35 };
  for (const id of [8, 9, 10, 11]) {
    let gain = 0;
    for (const start of starts) {
      const sample = input.subarray(start, start + size);
      gain += entropy(sample) - entropy(numericTransform(sample, id));
    }
    gain /= starts.length;
    if (gain > best.gain) best = { id, gain };
  }
  return best.id;
}

function deltaEncode(input) {
  const output = Buffer.allocUnsafe(input.length);
  let previous = 0;
  for (let i = 0; i < input.length; i++) {
    const current = input[i];
    output[i] = (current - previous) & 0xff;
    previous = current;
  }
  return output;
}

function deltaStride(input, stride) {
  const output = Buffer.allocUnsafe(input.length);
  const initial = Math.min(stride, input.length);
  input.copy(output, 0, 0, initial);
  for (let i = stride; i < input.length; i++) output[i] = (input[i] - input[i - stride]) & 0xff;
  return output;
}

function restoreDeltaStride(output, stride) {
  for (let i = stride; i < output.length; i++) output[i] = (output[i] + output[i - stride]) & 0xff;
  return output;
}

function byteShuffle(input, stride) {
  const output = Buffer.allocUnsafe(input.length);
  let out = 0;
  for (let lane = 0; lane < stride; lane++) {
    for (let i = lane; i < input.length; i += stride) output[out++] = input[i];
  }
  return output;
}

function byteUnshuffle(input, stride, outputSize) {
  const output = Buffer.allocUnsafe(outputSize);
  let source = 0;
  for (let lane = 0; lane < stride; lane++) {
    for (let i = lane; i < outputSize; i += stride) output[i] = input[source++];
  }
  if (source !== input.length) fail('invalid_archive', 'Некорректный byte-shuffle поток');
  return output;
}

function deltaDecode(input) {
  const output = Buffer.from(input);
  let previous = 0;
  for (let i = 0; i < output.length; i++) {
    output[i] = (output[i] + previous) & 0xff;
    previous = output[i];
  }
  return output;
}

// Transform IDs are deliberately generic: no filename extension is needed.
// 1/2 are lane-wise delta filters, 5/6 are byte-shuffle followed by delta,
// and 7 compares adjacent fixed-size pages (useful for database-like data).
function applyTransform(input, id) {
  if (id === 1) return deltaStride(input, 2);
  if (id === 2) return deltaStride(input, 4);
  if (id === 5) return deltaEncode(byteShuffle(input, 2));
  if (id === 6) return deltaEncode(byteShuffle(input, 4));
  if (id === 7) return deltaStride(input, 4096);
  const recordStride = recordStrideFromTransform(id);
  if (recordStride) return deltaStride(input, recordStride);
  fail('invalid_archive', 'Неизвестное преобразование данных');
}

function reverseTransform(input, id) {
  if (id === 1) return restoreDeltaStride(Buffer.from(input), 2);
  if (id === 2) return restoreDeltaStride(Buffer.from(input), 4);
  if (id === 5) return byteUnshuffle(deltaDecode(input), 2, input.length);
  if (id === 6) return byteUnshuffle(deltaDecode(input), 4, input.length);
  if (id === 7) return restoreDeltaStride(Buffer.from(input), 4096);
  const recordStride = recordStrideFromTransform(id);
  if (recordStride) return restoreDeltaStride(Buffer.from(input), recordStride);
  fail('invalid_archive', 'Неизвестное преобразование данных');
}

function chooseTransform(input) {
  if (input.length < 8192 || input.length > 2 * 1024 * 1024) return 0;
  const sampleSize = Math.min(input.length, 16 * 1024);
  const sample = input.subarray(0, sampleSize);
  const originalEntropy = entropy(sample);
  let best = { id: 0, gain: 0 };
  const candidates = [1, 2, 5, 6, 7];
  for (const id of candidates) {
    const gain = originalEntropy - entropy(applyTransform(sample, id));
    if (gain > best.gain) best = { id, gain };
  }
  const minimumGain = input.length >= 8 * 1024 * 1024 ? 0.25 : 0.08;
  return best.gain >= minimumGain ? best.id : 0;
}

function chooseRecordStride(input) {
  if (input.length < 8 * 1024 || input.length > 2 * 1024 * 1024) return 0;
  const sampleSize = Math.min(input.length, 8192);
  const center = Math.floor((input.length - sampleSize) / 2);
  // A stride changes the delta histogram, not the unfiltered histogram. Cache
  // the latter per sample start instead of scanning it for every row period.
  const originalEntropies = new Map();
  let bestStride = 0;
  let bestGain = 0.35;
  const strideGains = new Map();
  for (const stride of RECORD_STRIDES) {
    if (stride > sampleSize / 2) continue;
    const alignedSamples = [
      input.subarray(0, sampleSize),
      input.subarray(Math.floor(center / stride) * stride, Math.floor(center / stride) * stride + sampleSize),
      input.subarray(Math.floor((input.length - sampleSize) / stride) * stride, Math.floor((input.length - sampleSize) / stride) * stride + sampleSize)
    ];
    const gains = alignedSamples.map(sample => {
      const start = sample.byteOffset;
      if (!originalEntropies.has(start)) originalEntropies.set(start, entropy(sample));
      const counts=new Uint32Array(256);
      const prefix=Math.min(stride,sample.length);
      for(let at=0;at<prefix;at++)counts[sample[at]]++;
      for(let at=prefix;at<sample.length;at++)counts[(sample[at]-sample[at-stride])&255]++;
      return originalEntropies.get(start) - entropyFromCounts(counts,sample.length);
    });
    gains.sort((a, b) => a - b);
    const stableGain = gains[0];
    strideGains.set(stride, stableGain);
    if (stableGain > bestGain) {
      bestGain = stableGain;
      bestStride = stride;
    }
  }
  if (!bestStride) return 0;
  // Prefer the smallest plausible row period when a larger multiple produces
  // a nearly equal score; the unscaled delta is usually more compact then.
  for (const stride of RECORD_STRIDES) {
    if (stride <= bestStride && strideGains.has(stride) && strideGains.get(stride) >= bestGain - 0.25) return stride;
  }
  return bestStride;
}

function writeVarUint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}

function readVarUint(buffer, state) {
  let value = 0;
  let shift = 0;
  while (true) {
    if (state.position >= buffer.length || shift > 28) fail('invalid_archive', 'Некорректный размер в архиве');
    const byte = buffer[state.position++];
    value += (byte & 127) * (2 ** shift);
    if (!(byte & 128)) return value;
    shift += 7;
  }
}

function rleEncode(input) {
  const probeSize = Math.min(4096, input.length);
  let probeRuns = 0;
  let probes = 0;
  for (const start of [0, Math.max(0, Math.floor(input.length / 2) - Math.floor(probeSize / 2)), Math.max(0, input.length - probeSize)]) {
    let previous = -1;
    for (let i = start; i < Math.min(input.length, start + probeSize); i++) {
      if (input[i] !== previous) probeRuns++;
      previous = input[i];
      probes++;
    }
  }
  if (input.length > 64 && probeRuns > probes * 0.98) return null;

  let encodedSize = 0;
  let position = 0;
  while (position < input.length) {
    const value = input[position];
    let end = position + 1;
    while (end < input.length && input[end] === value) end++;
    encodedSize += writeVarUint(end - position).length + 1;
    if (encodedSize >= input.length - 16) return null;
    position = end;
  }
  const output = Buffer.allocUnsafe(encodedSize);
  position = 0;
  let outPosition = 0;
  while (position < input.length) {
    const value = input[position];
    let end = position + 1;
    while (end < input.length && input[end] === value) end++;
    for (const byte of writeVarUint(end - position)) output[outPosition++] = byte;
    output[outPosition++] = value;
    position = end;
  }
  return output;
}

function rleDecode(payload, outputSize) {
  const output = Buffer.alloc(outputSize);
  let inputPosition = 0;
  let outputPosition = 0;
  while (inputPosition < payload.length) {
    let count = 0;
    let shift = 0;
    let byte;
    do {
      if (inputPosition >= payload.length || shift > 28) fail('invalid_archive', 'Некорректная длина RLE');
      byte = payload[inputPosition++];
      count += (byte & 127) * (2 ** shift);
      shift += 7;
    } while (byte & 128);
    if (!count || inputPosition >= payload.length || outputPosition + count > outputSize) {
      fail('invalid_archive', 'Некорректный диапазон RLE');
    }
    output.fill(payload[inputPosition++], outputPosition, outputPosition + count);
    outputPosition += count;
  }
  if (outputPosition !== outputSize) fail('invalid_archive', 'RLE не совпадает с размером файла');
  return output;
}

// Bit-packed LZSS for short inputs. Literals cost 9 bits; back-references use
// a 12-bit distance (1..4096) and an 8-bit length delta (3..258), so the token
// costs 21 bits instead of the regular stream's 24-bit reference plus flag.
function smallLzEncode(input) {
  const output = [];
  const positionsByKey = new Map();
  let pendingByte = 0;
  let pendingBits = 0;
  const writeBits = (value, count) => {
    for (let bit = count - 1; bit >= 0; bit--) {
      pendingByte = (pendingByte << 1) | ((value >>> bit) & 1);
      if (++pendingBits === 8) {
        output.push(pendingByte);
        pendingByte = 0;
        pendingBits = 0;
      }
    }
  };
  const keyAt = position => (input[position] << 16) | (input[position + 1] << 8) | input[position + 2];
  const insert = position => {
    if (position + 2 >= input.length) return;
    const key = keyAt(position);
    const positions = positionsByKey.get(key) || [];
    positions.push(position);
    positionsByKey.set(key, positions);
  };

  let position = 0;
  while (position < input.length) {
    let bestLength = 0;
    let bestDistance = 0;
    if (position + 2 < input.length) {
      const candidates = positionsByKey.get(keyAt(position)) || [];
      let examined = 0;
      for (let i = candidates.length - 1; i >= 0 && examined < 64; i--, examined++) {
        const candidate = candidates[i];
        const distance = position - candidate;
        if (distance > 4096) break;
        const limit = Math.min(258, input.length - position);
        let length = 3;
        while (length < limit && input[candidate + length] === input[position + length]) length++;
        if (length > bestLength) {
          bestLength = length;
          bestDistance = distance;
          if (length === limit) break;
        }
      }
    }

    if (bestLength >= 3) {
      writeBits(1, 1);
      writeBits(bestDistance - 1, 12);
      writeBits(bestLength - 3, 8);
      for (let i = 0; i < bestLength; i++) insert(position + i);
      position += bestLength;
    } else {
      writeBits(0, 1);
      writeBits(input[position], 8);
      insert(position++);
    }
  }
  if (pendingBits) output.push(pendingByte << (8 - pendingBits));
  return Buffer.from(output);
}

function smallLzDecode(payload, outputSize) {
  const output = Buffer.alloc(outputSize);
  const totalBits = payload.length * 8;
  let bitPosition = 0;
  const readBits = count => {
    if (bitPosition + count > totalBits) fail('invalid_archive', 'Обрезан короткий поток LZSS');
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = value * 2 + ((payload[bitPosition >>> 3] >>> (7 - (bitPosition & 7))) & 1);
      bitPosition++;
    }
    return value;
  };

  let written = 0;
  while (written < outputSize) {
    if (readBits(1) === 0) {
      output[written++] = readBits(8);
      continue;
    }
    const distance = readBits(12) + 1;
    const length = readBits(8) + 3;
    if (distance > written || written + length > outputSize) fail('invalid_archive', 'Некорректная ссылка короткого LZSS');
    for (let i = 0; i < length; i++) {
      output[written] = output[written - distance];
      written++;
    }
  }

  const paddingBits = totalBits - bitPosition;
  if (paddingBits > 7) fail('invalid_archive', 'Лишние данные короткого LZSS');
  if (paddingBits && readBits(paddingBits) !== 0) fail('invalid_archive', 'Некорректное заполнение короткого LZSS');
  return output;
}

function textWordMatches(input) {
  const text = input.toString('utf8');
  if (text.includes('\ufffd')) return [];
  const offsets = new Uint32Array(text.length + 1);
  let bytePosition = 0;
  for (let index = 0; index < text.length; index++) {
    offsets[index] = bytePosition;
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      offsets[index + 1] = bytePosition;
      bytePosition += 4;
      index++;
    } else if (code <= 0x7f) {
      bytePosition++;
    } else if (code <= 0x7ff) {
      bytePosition += 2;
    } else {
      bytePosition += 3;
    }
  }
  offsets[text.length] = bytePosition;
  const matches = [];
  const pattern = /[\p{L}][\p{L}\p{N}_-]*/gu;
  for (const match of text.matchAll(pattern)) {
    if (match[0].length < 3) continue;
    const start = match.index;
    const end = start + match[0].length;
    matches.push({ start: offsets[start], end: offsets[end], word: input.subarray(offsets[start], offsets[end]) });
  }
  return matches;
}

function looksLikeCsv(input) {
  const sample = input.subarray(0, Math.min(input.length, 16 * 1024)).toString('utf8');
  if (!sample || sample.includes('\ufffd')) return false;
  const lines = sample.split(/\r?\n/).filter(Boolean).slice(0, 64);
  if (lines.length < 8) return false;
  let delimited = 0;
  let expectedColumns = 0;
  let numericRows = 0;
  let delimiter = '';
  const delimiterCounts = [',', ';', '\t'].map(character => ({ character, count: lines.reduce((sum, line) => sum + (line.split(character).length - 1), 0) }));
  delimiterCounts.sort((a, b) => b.count - a.count);
  delimiter = delimiterCounts[0].count ? delimiterCounts[0].character : '';
  if (!delimiter) return false;
  for (const line of lines) {
    const columns = line.split(delimiter).length;
    if (columns >= 2) {
      if (!expectedColumns) expectedColumns = columns;
      if (columns === expectedColumns) {
        delimited++;
        if (line.split(delimiter).some(field => /^\s*-?\d+(?:\.\d+)?\s*$/.test(field))) numericRows++;
      }
    }
  }
  return expectedColumns >= 2 && delimited / lines.length >= 0.85 && numericRows / lines.length >= 0.4;
}

function detectCsvDelimiter(lines) {
  const candidates = [',', ';', '\t'];
  return candidates
    .map(character => ({ character, score: lines.reduce((sum, line) => sum + (line.split(character).length - 1), 0) }))
    .sort((a, b) => b.score - a.score)[0].character;
}

function csvColumnTransform(input) {
  const text = input.toString('utf8');
  if (text.includes('\ufffd')) return null;
  if (text.includes('"')) return null;
  const newline = text.includes('\r\n') ? 2 : 1;
  const trailingNewline = /(?:\r\n|\n)$/.test(text);
  const lines = text.split(/\r?\n/);
  if (lines.join(newline === 2 ? '\r\n' : '\n') !== text || text.includes('\0')) return null;
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 4) return null;
  const delimiter = detectCsvDelimiter(lines.slice(0, 64));
  const delimiterId = delimiter === ',' ? 0 : delimiter === ';' ? 1 : 2;
  const rows = lines.map(line => line.split(delimiter));
  const width = rows[0]?.length || 0;
  if (width < 2 || width > 64 || rows.some(row => row.length !== width || row.some(field => field.includes('\n')))) return null;
  const columns = Array.from({ length: width }, () => []);
  for (const row of rows) for (let column = 0; column < width; column++) {
    const value = row[column];
    const numeric = /^-?\d+(?:\.\d+)?$/.test(value);
    columns[column].push(Buffer.from(`${numeric ? 'n' : 's'}${value}\0`));
  }
  const parts = [Buffer.from(writeVarUint(width)), Buffer.from(writeVarUint(rows.length))];
  for (const column of columns) {
    const data = Buffer.concat(column);
    const encoded = contextBlocksEncode(data, 128 * 1024, true);
    parts.push(Buffer.from(writeVarUint(data.length)), Buffer.from(writeVarUint(encoded.length)), encoded);
  }
  return { payload: Buffer.concat(parts), params: Buffer.from([newline, trailingNewline ? 1 : 0, delimiterId]) };
}

function csvColumnInverse(payload, outputSize, params) {
  if ((params.length !== 2 && params.length !== 3) || ![1, 2].includes(params[0]) || params[1] > 1 || (params.length === 3 && params[2] > 2)) fail('invalid_archive', 'Некорректные параметры CSV');
  const state = { position: 0 };
  const width = readVarUint(payload, state);
  const rows = readVarUint(payload, state);
  if (!width || width > 64 || !rows || rows > outputSize) fail('invalid_archive', 'Некорректный CSV-поток');
  const columns = [];
  for (let column = 0; column < width; column++) {
    const length = readVarUint(payload, state);
    const encodedLength = readVarUint(payload, state);
    if (length > outputSize || encodedLength > payload.length - state.position) fail('invalid_archive', 'Обрезан CSV-столбец');
    columns.push(contextBlocksDecode(payload.subarray(state.position, state.position + encodedLength), length));
    state.position += encodedLength;
  }
  if (state.position !== payload.length) fail('invalid_archive', 'Лишние данные CSV');
  const fields = columns.map(column => {
    const result = [];
    let start = 0;
    while (start < column.length) {
      const end = column.indexOf(0, start);
      if (end < 1) fail('invalid_archive', 'Некорректное поле CSV');
      result.push(column.subarray(start + 1, end).toString('utf8'));
      start = end + 1;
    }
    if (result.length !== rows) fail('invalid_archive', 'Некорректное число строк CSV');
    return result;
  });
  const delimiter = params.length === 2 ? ',' : [',', ';', '\t'][params[2]];
  const newline = params[0] === 2 ? '\r\n' : '\n';
  const text = fields.length ? Array.from({ length: rows }, (_, row) => fields.map(column => column[row]).join(delimiter)).join(newline) : '';
  let restored = text;
  if (params[1]) restored += newline;
  const output = Buffer.from(restored);
  if (output.length !== outputSize) fail('invalid_archive', 'Размер CSV не совпадает');
  return output;
}

function csvTypedTransform(input) {
  const text = input.toString('utf8');
  if (text.includes('\ufffd') || text.includes('"')) return null;
  const newline = text.includes('\r\n') ? 2 : 1;
  const trailingNewline = /(?:\r\n|\n)$/.test(text);
  const lines = text.split(/\r?\n/);
  if (lines.join(newline === 2 ? '\r\n' : '\n') !== text) return null;
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 4) return null;
  const delimiter = detectCsvDelimiter(lines.slice(0, 64));
  const delimiterId = delimiter === ',' ? 0 : delimiter === ';' ? 1 : 2;
  const rows = lines.map(line => line.split(delimiter));
  const width = rows[0]?.length || 0;
  if (width < 2 || width > 64 || rows.some(row => row.length !== width)) return null;
  const parts = [Buffer.from(writeVarUint(width)), Buffer.from(writeVarUint(rows.length))];
  for (let column = 0; column < width; column++) {
    const values = rows.map(row => row[column]);
    // The archive varint is bounded to five bytes. Wider decimal integers and
    // negative zero stay in the string dictionary to preserve their spelling.
    const integers = values.every(value => /^-?(?:0|[1-9]\d*)$/.test(value) && value !== '-0' && Number.isSafeInteger(Number(value)) && Math.abs(Number(value)) <= 0x7fffffff);
    const booleans = values.every(value => value === 'true' || value === 'false');
    let type = integers ? 0 : booleans ? 1 : 2;
    let metadata = [];
    let raw;
    if (type === 0) {
      const bytes = [];
      let previous = 0;
      for (const value of values) {
        const current = Number(value);
        for (const part of writeVarUint(zigzagEncode(current - previous))) bytes.push(part);
        previous = current;
      }
      raw = Buffer.from(bytes);
    } else if (type === 1) {
      raw = Buffer.alloc(Math.ceil(values.length / 8));
      values.forEach((value, index) => { if (value === 'true') raw[index >>> 3] |= 1 << (index & 7); });
    } else {
      const dictionary = [];
      const indexes = new Map();
      const indexBytes = [];
      for (const value of values) {
        let index = indexes.get(value);
        if (index === undefined) {
          if (dictionary.length >= 65535) return null;
          index = dictionary.length;
          indexes.set(value, index);
          dictionary.push(Buffer.from(value));
        }
        indexBytes.push(...writeVarUint(index));
      }
      metadata.push(Buffer.from(writeVarUint(dictionary.length)));
      for (const value of dictionary) metadata.push(Buffer.from(writeVarUint(value.length)), value);
      raw = Buffer.from(indexBytes);
    }
    const coded = contextBlocksEncode(raw, 128 * 1024, true);
    parts.push(Buffer.from([type]), ...metadata, Buffer.from(writeVarUint(raw.length)), Buffer.from(writeVarUint(coded.length)), coded);
  }
  return { payload: Buffer.concat(parts), params: Buffer.from([newline, trailingNewline ? 1 : 0, delimiterId]) };
}

function csvTypedInverse(payload, outputSize, params) {
  if (params.length !== 3 || ![1, 2].includes(params[0]) || params[1] > 1 || params[2] > 2) fail('invalid_archive', 'Некорректные параметры типизированного CSV');
  const state = { position: 0 };
  const width = readVarUint(payload, state);
  const rows = readVarUint(payload, state);
  if (!width || width > 64 || !rows || rows > outputSize) fail('invalid_archive', 'Некорректная типизированная таблица CSV');
  const columns = [];
  for (let column = 0; column < width; column++) {
    const type = payload[state.position++];
    if (![0, 1, 2].includes(type)) fail('invalid_archive', 'Некорректный тип столбца CSV');
    let dictionary = [];
    if (type === 2) {
      const count = readVarUint(payload, state);
      if (!count || count > rows || count > 65535) fail('invalid_archive', 'Некорректный словарь столбца CSV');
      for (let index = 0; index < count; index++) {
        const length = readVarUint(payload, state);
        if (length > payload.length - state.position) fail('invalid_archive', 'Обрезан словарь столбца CSV');
        dictionary.push(payload.subarray(state.position, state.position + length).toString('utf8'));
        state.position += length;
      }
    }
    const rawLength = readVarUint(payload, state);
    const codedLength = readVarUint(payload, state);
    if (rawLength > MAX_ORIGINAL_SIZE || codedLength > payload.length - state.position) fail('invalid_archive', 'Обрезан столбец CSV');
    const raw = contextBlocksDecode(payload.subarray(state.position, state.position + codedLength), rawLength);
    state.position += codedLength;
    const values = [];
    if (type === 0) {
      const cursor = { position: 0 };
      let previous = 0;
      for (let index = 0; index < rows; index++) {
        previous += zigzagDecode(readVarUint(raw, cursor));
        values.push(String(previous));
      }
      if (cursor.position !== raw.length) fail('invalid_archive', 'Лишние числа в столбце CSV');
    } else if (type === 1) {
      if (raw.length !== Math.ceil(rows / 8)) fail('invalid_archive', 'Некорректный boolean-столбец CSV');
      for (let index = 0; index < rows; index++) values.push(raw[index >>> 3] & (1 << (index & 7)) ? 'true' : 'false');
    } else {
      const cursor = { position: 0 };
      for (let index = 0; index < rows; index++) {
        const dictionaryIndex = readVarUint(raw, cursor);
        if (dictionaryIndex >= dictionary.length) fail('invalid_archive', 'Некорректная ссылка CSV');
        values.push(dictionary[dictionaryIndex]);
      }
      if (cursor.position !== raw.length) fail('invalid_archive', 'Лишние строки в столбце CSV');
    }
    columns.push(values);
  }
  if (state.position !== payload.length) fail('invalid_archive', 'Лишние данные типизированного CSV');
  const delimiter = [',', ';', '\t'][params[2]];
  const newline = params[0] === 2 ? '\r\n' : '\n';
  let text = Array.from({ length: rows }, (_, row) => columns.map(column => column[row]).join(delimiter)).join(newline);
  if (params[1]) text += newline;
  const output = Buffer.from(text);
  if (output.length !== outputSize) fail('invalid_archive', 'Размер типизированного CSV не совпадает');
  return output;
}

function wordDictionary(input, matches = textWordMatches(input)) {
  const counts = new Map();
  for (const match of matches) {
    const key = match.word.toString('base64');
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { word: match.word, count: 1 });
  }

  return [...counts.values()]
    .filter(({ count }) => count >= 2)
    .map(({ word, count }) => ({
      word,
      count,
      gain: (word.length - 2) * count - word.length - writeVarUint(word.length).length
    }))
    .filter(entry => entry.gain > 0)
    .sort((a, b) => b.gain - a.gain || b.count - a.count || b.word.length - a.word.length)
    .slice(0, 255)
    .map(entry => entry.word);
}

function wordTokenStream(input, dictionary, matches) {
  const indexes = new Map(dictionary.map((word, index) => [word.toString('base64'), index]));
  const output = Buffer.allocUnsafe(input.length * 3 + 16);
  let written = 0, literalStart = 0;
  const varint = value => {
    while (value >= 128) { output[written++] = (value & 127) | 128; value = Math.floor(value / 128); }
    output[written++] = value;
  };
  const literal = end => {
    output[written++] = 0; varint(end - literalStart);
    input.copy(output, written, literalStart, end); written += end - literalStart;
  };
  for (const match of matches) {
    const index = indexes.get(match.word.toString('base64'));
    if (index === undefined) continue;
    literal(match.start); output[written++] = 1; varint(index); literalStart = match.end;
  }
  literal(input.length);
  return output.subarray(0, written);
}

function wordDictionaryEncode(input, searchLimit, analysis) {
  const matches = analysis?.matches ?? textWordMatches(input);
  const dictionary = analysis?.dictionary ?? wordDictionary(input, matches);
  if (!dictionary.length) return null;
  const tokenStream = wordTokenStream(input, dictionary, matches);

  const lz = lzssEncode(tokenStream, Math.max(searchLimit, 96));
  let type = 0;
  let params = Buffer.alloc(0);
  let data = lz;
  const huffman = buildHuffman(lz);
  if (huffman) {
    const full = huffmanParams(huffman);
    const compact = compactHuffmanParams(1, full);
    const choose = (candidateType, candidateParams) => {
      const candidate = 1 + writeVarUint(candidateParams.length).length + candidateParams.length + huffman.data.length;
      const current = 1 + writeVarUint(params.length).length + params.length + data.length;
      if (candidate < current) {
        type = candidateType;
        params = candidateParams;
        data = huffman.data;
      }
    };
    choose(1, full);
    if (compact && compact.length < full.length) choose(2, compact);
  }

  const header = [Buffer.from(writeVarUint(dictionary.length))];
  for (const word of dictionary) header.push(Buffer.from(writeVarUint(word.length)), word);
  header.push(Buffer.from(writeVarUint(tokenStream.length)), Buffer.from([type]), Buffer.from(writeVarUint(params.length)), params);
  return Buffer.concat([...header, data]);
}

function textTokenEncode(input, blockSize = 128 * 1024, analysis, budget = Infinity) {
  const matches = analysis?.matches ?? textWordMatches(input);
  const dictionary = analysis?.dictionary ?? wordDictionary(input, matches);
  if (!dictionary?.length) return null;
  const tokenStream = wordTokenStream(input, dictionary, matches);
  const header = [Buffer.from(writeVarUint(dictionary.length))];
  for (const word of dictionary) header.push(Buffer.from(writeVarUint(word.length)), word);
  const headerSize = header.reduce((total,part)=>total+part.length,0) + writeVarUint(tokenStream.length).length;
  // At least one byte is needed for the coded-length varint. Use a lower
  // bound here so no candidate capable of winning is stopped early.
  const coded = contextBlocksEncode(tokenStream, blockSize, true, budget-headerSize-1);
  if (!coded) return null;
  header.push(Buffer.from(writeVarUint(tokenStream.length)), Buffer.from(writeVarUint(coded.length)), coded);
  return Buffer.concat(header);
}

// Dictionary and byte tokens share one compressed stream, so the dictionary
// itself benefits from BWT. Frequent words need two bytes without separate
// literal-span headers around every occurrence.
function packedTextEncode(input, analysis, budget = Infinity) {
  const matches = analysis?.matches ?? textWordMatches(input);
  const dictionary = (analysis?.dictionary ?? wordDictionary(input, matches)).slice(0, 192);
  if (!dictionary.length) return null;
  const indexes = new Map(dictionary.map((word, index) => [word.toString('base64'), index]));
  const header = [Buffer.from(writeVarUint(dictionary.length))];
  for (const word of dictionary) header.push(Buffer.from(writeVarUint(word.length)), word);
  const tokens = Buffer.alloc(input.length * 2 + 16);
  let written = 0, position = 0;
  const literal = end => {
    while (position < end) {
      const byte = input[position++]; tokens[written++] = byte;
      if (byte === 255) tokens[written++] = 255;
    }
  };
  for (const match of matches) {
    const index = indexes.get(match.word.toString('base64'));
    if (index === undefined) continue;
    literal(match.start); tokens[written++] = 255; tokens[written++] = index; position = match.end;
  }
  literal(input.length);
  const raw = Buffer.concat([...header, tokens.subarray(0, written)]);
  const params = Buffer.from(writeVarUint(raw.length));
  const coded = contextBlocksEncode(raw, 512 * 1024, true, budget - params.length);
  return coded ? { params, payload: coded } : null;
}

function packedTextDecode(payload, params, outputSize) {
  const parameter = { position: 0 }, rawSize = readVarUint(params, parameter);
  if (parameter.position !== params.length || rawSize > outputSize * 2 + 65536) fail('invalid_archive', 'Некорректный размер словарного потока');
  const raw = contextBlocksDecode(payload, rawSize), state = { position: 0 };
  const count = readVarUint(raw, state);
  if (!count || count > 192) fail('invalid_archive', 'Некорректный словарь текста');
  const dictionary = [];
  for (let index = 0; index < count; index++) {
    const length = readVarUint(raw, state);
    if (length < 3 || length > raw.length - state.position) fail('invalid_archive', 'Обрезанный словарь текста');
    dictionary.push(raw.subarray(state.position, state.position + length)); state.position += length;
  }
  const output = Buffer.alloc(outputSize);
  let written = 0;
  while (state.position < raw.length) {
    const byte = raw[state.position++];
    if (byte !== 255) {
      if (written >= output.length) fail('invalid_archive', 'Лишние данные текста');
      output[written++] = byte;
    } else {
      if (state.position >= raw.length) fail('invalid_archive', 'Обрезанный маркер текста');
      const index = raw[state.position++];
      if (index === 255) {
        if (written >= output.length) fail('invalid_archive', 'Лишние данные текста');
        output[written++] = 255;
      } else {
        if (index >= dictionary.length || dictionary[index].length > output.length - written) fail('invalid_archive', 'Некорректная ссылка текста');
        dictionary[index].copy(output, written); written += dictionary[index].length;
      }
    }
  }
  if (written !== outputSize) fail('invalid_archive', 'Размер текста не совпадает');
  return output;
}

function phraseDictionaryEncode(input) {
  if (input.length < 128 || input.length > 256 * 1024) return null;
  const counts = new Map();
  const maxLength = Math.min(40, input.length);
  // Sort bounded suffixes once. Only repeated groups can enter the dictionary;
  // the former all-substrings Map allocated up to 38 strings per input byte.
  const suffixes = Array.from({ length: input.length - 2 }, (_, at) => at);
  suffixes.sort((a, b) => {
    const limit = Math.min(maxLength, input.length - Math.max(a, b));
    for (let offset = 0; offset < limit; offset++) {
      if (input[a + offset] !== input[b + offset]) return input[a + offset] - input[b + offset];
    }
    return Math.min(maxLength, input.length - a) - Math.min(maxLength, input.length - b) || a - b;
  });
  const common = new Uint8Array(suffixes.length);
  for (let i = 1; i < suffixes.length; i++) {
    const a = suffixes[i - 1], b = suffixes[i];
    const limit = Math.min(maxLength, input.length - Math.max(a, b));
    while (common[i] < limit && input[a + common[i]] === input[b + common[i]]) common[i]++;
  }
  const repeated = [];
  for (let length = 3; length <= maxLength; length++) {
    for (let first = 0; first < suffixes.length;) {
      let end = first + 1, position = suffixes[first];
      while (end < suffixes.length && common[end] >= length) { position = Math.min(position, suffixes[end]); end++; }
      const count = end - first;
      if (count >= 3) repeated.push({ phrase: input.subarray(position, position + length), count, position });
      first = end;
    }
  }
  // Preserve the old insertion order for ties, hence the same on-wire output.
  repeated.sort((a, b) => a.position - b.position || a.phrase.length - b.phrase.length);
  for (const entry of repeated) counts.set(entry.phrase.toString('base64'), entry);
  const dictionary = [...counts.values()]
    .map(({ phrase, count }) => ({
      phrase,
      count,
      gain: (phrase.length - 1) * count - phrase.length - writeVarUint(phrase.length).length - 2
    }))
    .filter(entry => entry.count >= 3 && entry.gain > 0)
    .sort((a, b) => b.gain - a.gain || b.phrase.length - a.phrase.length)
    .slice(0, 64)
    .map(entry => entry.phrase);
  if (!dictionary.length) return null;

  const byFirstByte = Array.from({ length: 256 }, () => []);
  dictionary.forEach((phrase, index) => byFirstByte[phrase[0]].push({ phrase, index }));
  for (const candidates of byFirstByte) {
    candidates.sort((a, b) => b.phrase.length - a.phrase.length || a.index - b.index);
  }

  const tokens = [];
  let position = 0;
  while (position < input.length) {
    let match = null;
    for (const candidate of byFirstByte[input[position]]) {
      if (candidate.phrase.length <= input.length - position && input.subarray(position, position + candidate.phrase.length).equals(candidate.phrase)) {
        match = candidate;
        break;
      }
    }
    if (!match) {
      if (input[position] === 0) tokens.push(Buffer.from([0, 255]));
      else tokens.push(input.subarray(position, position + 1));
      position++;
      continue;
    }
    tokens.push(Buffer.from([0, match.index]));
    position += match.phrase.length;
  }
  const tokenStream = Buffer.concat(tokens);
  const coded = contextBlocksEncode(tokenStream, 128 * 1024, true);
  const header = [Buffer.from(writeVarUint(dictionary.length))];
  for (const phrase of dictionary) header.push(Buffer.from(writeVarUint(phrase.length)), phrase);
  header.push(Buffer.from(writeVarUint(tokenStream.length)), Buffer.from(writeVarUint(coded.length)), coded);
  return Buffer.concat(header);
}

function phraseDictionaryDecode(payload, outputSize) {
  const state = { position: 0 };
  const count = readVarUint(payload, state);
  if (!count || count > 64) fail('invalid_archive', 'Некорректный размер словаря фраз');
  const dictionary = [];
  for (let index = 0; index < count; index++) {
    const length = readVarUint(payload, state);
    if (length < 3 || length > payload.length - state.position) fail('invalid_archive', 'Обрезана запись словаря фраз');
    dictionary.push(payload.subarray(state.position, state.position + length));
    state.position += length;
  }
  const tokenLength = readVarUint(payload, state);
  const codedLength = readVarUint(payload, state);
  if (tokenLength > 2 * outputSize + 1024) fail('invalid_archive', 'Слишком большой поток фраз');
  if (codedLength !== payload.length - state.position) fail('invalid_archive', 'Некорректный размер сжатого потока фраз');
  const tokens = contextBlocksDecode(payload.subarray(state.position), tokenLength);
  const outputParts = [];
  let position = 0;
  while (position < tokens.length) {
    const byte = tokens[position++];
    if (byte !== 0) {
      outputParts.push(tokens.subarray(position - 1, position));
    } else {
      if (position >= tokens.length) fail('invalid_archive', 'Обрезан маркер словаря фраз');
      const index = tokens[position++];
      if (index === 255) {
        outputParts.push(Buffer.from([0]));
        continue;
      }
      const phrase = dictionary[index];
      if (!phrase) fail('invalid_archive', 'Некорректная ссылка словаря фраз');
      outputParts.push(phrase);
    }
  }
  const output = Buffer.concat(outputParts);
  if (output.length !== outputSize) fail('invalid_archive', 'Размер фразового текста не совпадает');
  return output;
}

// ReportLab and similar PDF producers often wrap already-compressed streams
// in canonical ASCII85. Decode those wrappers before the general compressor;
// the exact canonical representation can be restored after decompression.
function ascii85Decode(input) {
  const output = [];
  const group = [];
  for (const byte of input) {
    if (byte <= 32) continue;
    if (byte === 122) { // z: four zero bytes
      if (group.length) return null;
      output.push(0, 0, 0, 0);
      continue;
    }
    if (byte < 33 || byte > 117) return null;
    group.push(byte - 33);
    if (group.length === 5) {
      let value = 0;
      for (const digit of group) value = value * 85 + digit;
      output.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      group.length = 0;
    }
  }
  if (group.length === 1) return null;
  if (group.length) {
    const count = group.length;
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    for (let i = 0; i < count - 1; i++) output.push((value >>> (24 - i * 8)) & 0xff);
  }
  return Buffer.from(output);
}

function ascii85Encode(input) {
  const output = [];
  for (let start = 0; start < input.length; start += 4) {
    const count = Math.min(4, input.length - start);
    let value = 0;
    for (let i = 0; i < 4; i++) value = value * 256 + (i < count ? input[start + i] : 0);
    if (count === 4 && value === 0) {
      output.push(122);
      continue;
    }
    const digits = Buffer.allocUnsafe(5);
    for (let i = 4; i >= 0; i--) {
      digits[i] = 33 + (value % 85);
      value = Math.floor(value / 85);
    }
    for (let i = 0; i < count + 1; i++) output.push(digits[i]);
  }
  return Buffer.from(output);
}

function pdfAscii85Transform(input) {
  if (input.length < 8 || input.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
  const text = input.toString('latin1');
  const streamPattern = /stream\r?\n/g;
  const records = [];
  const chunks = [];
  let cursor = 0;
  let match;
  while ((match = streamPattern.exec(text))) {
    const dataStart = match.index + match[0].length;
    const terminator = text.indexOf('~>', dataStart);
    if (terminator < 0) break;
    const objectStart = text.lastIndexOf('endobj', match.index);
    const dictionary = text.slice(objectStart < 0 ? 0 : objectStart + 6, match.index);
    if (!/\/ASCII85Decode\b/.test(dictionary)) continue;
    const raw = input.subarray(dataStart, terminator);
    const decoded = ascii85Decode(raw);
    if (!decoded || !ascii85Encode(decoded).equals(raw)) continue;
    chunks.push(input.subarray(cursor, dataStart), decoded);
    records.push({
      literalLength: dataStart - cursor,
      encodedLength: raw.length,
      decodedLength: decoded.length
    });
    cursor = terminator + 2;
    streamPattern.lastIndex = cursor;
  }
  if (!records.length) return null;
  chunks.push(input.subarray(cursor));
  const transformed = Buffer.concat(chunks);
  if (transformed.length >= input.length) return null;
  const mapParts = [Buffer.from([1]), Buffer.from(writeVarUint(records.length)), Buffer.from(writeVarUint(transformed.length))];
  for (const record of records) {
    mapParts.push(Buffer.from(writeVarUint(record.literalLength)));
    mapParts.push(Buffer.from(writeVarUint(record.encodedLength)));
    mapParts.push(Buffer.from(writeVarUint(record.decodedLength)));
  }
  const map = Buffer.concat(mapParts);
  return { transformed, map };
}

function pdfAscii85Restore(input, params, outputSize) {
  if (!params.length || params[0] !== 1) fail('invalid_archive', 'Некорректные параметры PDF ASCII85');
  const state = { position: 1 };
  const count = readVarUint(params, state);
  const transformedSize = readVarUint(params, state);
  if (!count || count > 65536 || transformedSize !== input.length) fail('invalid_archive', 'Некорректная карта PDF ASCII85');
  const output = Buffer.allocUnsafe(outputSize);
  let inputPosition = 0;
  let outputPosition = 0;
  for (let i = 0; i < count; i++) {
    const literalLength = readVarUint(params, state);
    const encodedLength = readVarUint(params, state);
    const decodedLength = readVarUint(params, state);
    if (inputPosition + literalLength + decodedLength > input.length || outputPosition + literalLength > output.length) fail('invalid_archive', 'Обрезанный PDF ASCII85 поток');
    input.copy(output, outputPosition, inputPosition, inputPosition + literalLength);
    inputPosition += literalLength;
    outputPosition += literalLength;
    const decoded = input.subarray(inputPosition, inputPosition + decodedLength);
    const encoded = ascii85Encode(decoded);
    if (encoded.length !== encodedLength || outputPosition + encoded.length + 2 > output.length) fail('invalid_archive', 'Некорректный PDF ASCII85 блок');
    encoded.copy(output, outputPosition);
    inputPosition += decodedLength;
    outputPosition += encoded.length;
    output[outputPosition++] = 126;
    output[outputPosition++] = 62;
  }
  if (state.position !== params.length || inputPosition > input.length || outputPosition + input.length - inputPosition !== output.length) {
    fail('invalid_archive', 'Некорректная карта PDF ASCII85');
  }
  input.copy(output, outputPosition, inputPosition);
  return output;
}

function adsTxtEncode(input) {
  const text = input.toString('utf8');
  if (text.includes('\ufffd')) return null;
  const trailingNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (trailingNewline) lines.pop();
  if (lines.length < 8) return null;
  const records = [];
  let adCount = 0;
  for (const line of lines) {
    if (!line) {
      records.push(Buffer.from([0]));
      continue;
    }
    if (line.startsWith('#')) {
      const bytes = Buffer.from(line);
      records.push(Buffer.concat([Buffer.from([1]), Buffer.from(writeVarUint(bytes.length)), bytes]));
      continue;
    }
    if (/^[A-Z][A-Z0-9_]*=/.test(line)) {
      const bytes = Buffer.from(line);
      records.push(Buffer.concat([Buffer.from([3]), Buffer.from(writeVarUint(bytes.length)), bytes]));
      continue;
    }
    const fields = line.split(',').map(field => field.trim());
    if (fields.length < 3 || fields.length > 4 || !/^[^,\s]+\.[^,\s]+$/.test(fields[0]) || !/^(DIRECT|RESELLER)$/.test(fields[2])) return null;
    // The decoder emits exactly comma-space separators. Noncanonical spacing,
    // CRLF and trailing spaces must use a general lossless method instead.
    if (fields.join(', ') !== line) return null;
    const encoded = [Buffer.from([2]), Buffer.from(writeVarUint(fields.length))];
    for (const field of fields) {
      const bytes = Buffer.from(field);
      encoded.push(Buffer.from(writeVarUint(bytes.length)), bytes);
    }
    records.push(Buffer.concat(encoded));
    adCount++;
  }
  if (adCount < 4) return null;
  const raw = Buffer.concat([Buffer.from(writeVarUint(lines.length)), Buffer.from([trailingNewline ? 1 : 0]), ...records]);
  const coded = contextBlocksEncode(raw, 128 * 1024, true);
  return Buffer.concat([Buffer.from(writeVarUint(raw.length)), Buffer.from(writeVarUint(coded.length)), coded]);
}

function adsTxtDecode(payload, outputSize) {
  const state = { position: 0 };
  const rawLength = readVarUint(payload, state);
  const codedLength = readVarUint(payload, state);
  if (codedLength !== payload.length - state.position) fail('invalid_archive', 'Некорректный размер ads.txt потока');
  const raw = contextBlocksDecode(payload.subarray(state.position), rawLength);
  const cursor = { position: 0 };
  const lineCount = readVarUint(raw, cursor);
  const trailingNewline = raw[cursor.position++];
  if (!lineCount || trailingNewline > 1) fail('invalid_archive', 'Некорректный заголовок ads.txt');
  const lines = [];
  for (let lineIndex = 0; lineIndex < lineCount; lineIndex++) {
    if (cursor.position >= raw.length) fail('invalid_archive', 'Обрезан ads.txt поток');
    const type = raw[cursor.position++];
    if (type === 0) {
      lines.push('');
    } else if (type === 1) {
      const length = readVarUint(raw, cursor);
      if (length > raw.length - cursor.position) fail('invalid_archive', 'Обрезан комментарий ads.txt');
      lines.push(raw.toString('utf8', cursor.position, cursor.position + length));
      cursor.position += length;
    } else if (type === 2) {
      const count = readVarUint(raw, cursor);
      if (count < 3 || count > 4) fail('invalid_archive', 'Некорректное число полей ads.txt');
      const fields = [];
      for (let fieldIndex = 0; fieldIndex < count; fieldIndex++) {
        const length = readVarUint(raw, cursor);
        if (length > raw.length - cursor.position) fail('invalid_archive', 'Обрезано поле ads.txt');
        fields.push(raw.toString('utf8', cursor.position, cursor.position + length));
        cursor.position += length;
      }
      lines.push(fields.join(', '));
    } else if (type === 3) {
      const length = readVarUint(raw, cursor);
      if (length > raw.length - cursor.position) fail('invalid_archive', 'Обрезана директива ads.txt');
      lines.push(raw.toString('utf8', cursor.position, cursor.position + length));
      cursor.position += length;
    } else {
      fail('invalid_archive', 'Неизвестный тип строки ads.txt');
    }
  }
  if (cursor.position !== raw.length) fail('invalid_archive', 'Лишние данные ads.txt');
  const output = Buffer.from(lines.join('\n') + (trailingNewline ? '\n' : ''));
  if (output.length !== outputSize) fail('invalid_archive', 'Размер ads.txt не совпадает');
  return output;
}

function textTokenDecode(payload, outputSize) {
  const state = { position: 0 };
  const count = readVarUint(payload, state);
  if (!count || count > 255) fail('invalid_archive', 'Некорректный текстовый словарь');
  const dictionary = [];
  for (let i = 0; i < count; i++) {
    const length = readVarUint(payload, state);
    if (length < 3 || length > payload.length - state.position) fail('invalid_archive', 'Некорректное слово в словаре');
    dictionary.push(payload.subarray(state.position, state.position + length));
    state.position += length;
  }
  const tokenSize = readVarUint(payload, state);
  const codedLength = readVarUint(payload, state);
  if (tokenSize > MAX_ORIGINAL_SIZE || codedLength > payload.length - state.position) fail('invalid_archive', 'Обрезан текстовый поток');
  const tokenStream = contextBlocksDecode(payload.subarray(state.position, state.position + codedLength), tokenSize);
  state.position += codedLength;
  if (state.position !== payload.length) fail('invalid_archive', 'Лишние данные текстового потока');
  const output = Buffer.alloc(outputSize);
  const tokenState = { position: 0 };
  let written = 0;
  while (tokenState.position < tokenStream.length) {
    const kind = tokenStream[tokenState.position++];
    if (kind === 0) {
      const length = readVarUint(tokenStream, tokenState);
      if (length > tokenStream.length - tokenState.position || length > outputSize - written) fail('invalid_archive', 'Обрезан литеральный текстовый блок');
      tokenStream.copy(output, written, tokenState.position, tokenState.position + length);
      tokenState.position += length;
      written += length;
    } else if (kind === 1) {
      const index = readVarUint(tokenStream, tokenState);
      if (index >= dictionary.length || dictionary[index].length > outputSize - written) fail('invalid_archive', 'Некорректная ссылка на слово');
      dictionary[index].copy(output, written);
      written += dictionary[index].length;
    } else {
      fail('invalid_archive', 'Неизвестный текстовый токен');
    }
  }
  if (written !== outputSize) fail('invalid_archive', 'Текстовый поток не совпадает с размером файла');
  return output;
}

function zigzagEncode(value) {
  return value < 0 ? -value * 2 - 1 : value * 2;
}

function zigzagDecode(value) {
  return value & 1 ? -Math.floor(value / 2) - 1 : value / 2;
}

function jsonTableEncode(input) {
  let value;
  try {
    value = JSON.parse(input.toString('utf8'));
  } catch {
    return null;
  }
  // The archive promises byte-exact restoration. The table decoder emits the
  // canonical JSON representation, so formatted or differently escaped input
  // must stay on the generic lossless path.
  if (!Buffer.from(JSON.stringify(value)).equals(input)) return null;
  if (!Array.isArray(value) || value.length < 8 || !value.every(row => row && typeof row === 'object' && !Array.isArray(row))) return null;
  const keys = Object.keys(value[0]);
  if (!keys.length || keys.length > 64 || keys.some(key => Buffer.from(key).toString('utf8') !== key) || value.some(row => {
    const current = Object.keys(row);
    return current.length !== keys.length || current.some((key,index) => key !== keys[index]);
  })) return null;
  const types = keys.map(key => {
    const column = value.map(row => row[key]);
    if (column.every(item => Number.isSafeInteger(item) && Math.abs(item) <= 0x7fffffff)) return 0;
    if (column.every(item => typeof item === 'boolean')) return 1;
    if (column.every(item => typeof item === 'string')) return 2;
    return -1;
  });
  if (types.includes(-1)) return null;
  const parts = [Buffer.from([1]), Buffer.from(writeVarUint(value.length)), Buffer.from(writeVarUint(keys.length))];
  for (const key of keys) {
    const bytes = Buffer.from(key);
    parts.push(Buffer.from(writeVarUint(bytes.length)), bytes);
  }
  for (let column = 0; column < keys.length; column++) {
    const type = types[column];
    let metadata = [];
    let raw;
    if (type === 0) {
      const values = value.map(row => row[keys[column]]);
      const bytes = [];
      let previous = 0;
      for (const current of values) {
        for (const part of writeVarUint(zigzagEncode(current - previous))) bytes.push(part);
        previous = current;
      }
      raw = Buffer.from(bytes);
    } else if (type === 1) {
      raw = Buffer.alloc(Math.ceil(value.length / 8));
      value.forEach((row, index) => { if (row[keys[column]]) raw[index >>> 3] |= 1 << (index & 7); });
    } else {
      const dictionary = [];
      const indexes = new Map();
      const indexStream = [];
      for (const row of value) {
        const text = row[keys[column]];
        if (Buffer.from(text).toString('utf8') !== text) return null;
        let index = indexes.get(text);
        if (index === undefined) {
          if (dictionary.length >= 65535) return null;
          index = dictionary.length;
          indexes.set(text, index);
          dictionary.push(Buffer.from(text));
        }
        indexStream.push(...writeVarUint(index));
      }
      metadata = [Buffer.from(writeVarUint(dictionary.length))];
      for (const word of dictionary) metadata.push(Buffer.from(writeVarUint(word.length)), word);
      raw = Buffer.from(indexStream);
    }
    const coded = contextBlocksEncode(raw, 128 * 1024, true);
    parts.push(Buffer.from([type]), ...metadata, Buffer.from(writeVarUint(raw.length)), Buffer.from(writeVarUint(coded.length)), coded);
  }
  return Buffer.concat(parts);
}

function jsonTableDecode(payload, outputSize) {
  const state = { position: 0 };
  if (payload[state.position++] !== 1) fail('invalid_archive', 'Неизвестная JSON-таблица');
  const rows = readVarUint(payload, state);
  const columnCount = readVarUint(payload, state);
  if (!rows || !columnCount || columnCount > 64 || rows > MAX_ORIGINAL_SIZE) fail('invalid_archive', 'Некорректная JSON-таблица');
  const keys = [];
  for (let column = 0; column < columnCount; column++) {
    const length = readVarUint(payload, state);
    if (length > payload.length - state.position) fail('invalid_archive', 'Обрезан ключ JSON');
    keys.push(payload.subarray(state.position, state.position + length).toString('utf8'));
    state.position += length;
  }
  const columns = [];
  for (let column = 0; column < columnCount; column++) {
    const type = payload[state.position++];
    if (![0, 1, 2].includes(type)) fail('invalid_archive', 'Некорректный тип поля JSON');
    let dictionary = [];
    if (type === 2) {
      const count = readVarUint(payload, state);
      if (!count || count > rows || count > 65535) fail('invalid_archive', 'Некорректный словарь JSON');
      for (let index = 0; index < count; index++) {
        const length = readVarUint(payload, state);
        if (length > payload.length - state.position) fail('invalid_archive', 'Обрезано значение JSON');
        dictionary.push(payload.subarray(state.position, state.position + length).toString('utf8'));
        state.position += length;
      }
    }
    const rawLength = readVarUint(payload, state);
    const codedLength = readVarUint(payload, state);
    if (rawLength > MAX_ORIGINAL_SIZE || codedLength > payload.length - state.position) fail('invalid_archive', 'Обрезан столбец JSON');
    const raw = contextBlocksDecode(payload.subarray(state.position, state.position + codedLength), rawLength);
    state.position += codedLength;
    const values = [];
    if (type === 0) {
      const cursor = { position: 0 };
      let previous = 0;
      for (let index = 0; index < rows; index++) {
        const delta = readVarUint(raw, cursor);
        previous += zigzagDecode(delta);
        values.push(previous);
      }
      if (cursor.position !== raw.length) fail('invalid_archive', 'Лишние числа JSON');
    } else if (type === 1) {
      if (raw.length !== Math.ceil(rows / 8)) fail('invalid_archive', 'Некорректные булевы значения JSON');
      for (let index = 0; index < rows; index++) values.push(Boolean(raw[index >>> 3] & (1 << (index & 7))));
    } else {
      const cursor = { position: 0 };
      for (let index = 0; index < rows; index++) {
        const dictionaryIndex = readVarUint(raw, cursor);
        if (dictionaryIndex >= dictionary.length) fail('invalid_archive', 'Некорректная ссылка JSON');
        values.push(dictionary[dictionaryIndex]);
      }
      if (cursor.position !== raw.length) fail('invalid_archive', 'Лишние строки JSON');
    }
    columns.push(values);
  }
  if (state.position !== payload.length) fail('invalid_archive', 'Лишние данные JSON');
  const value = Array.from({ length: rows }, (_, row) => Object.fromEntries(keys.map((key, column) => [key, columns[column][row]])));
  const output = Buffer.from(JSON.stringify(value));
  if (output.length !== outputSize) fail('invalid_archive', 'Размер JSON не совпадает');
  return output;
}

function wordDictionaryDecode(payload, outputSize) {
  const state = { position: 0 };
  const count = readVarUint(payload, state);
  if (!count || count > 255) fail('invalid_archive', 'Некорректный словарь текста');
  const dictionary = [];
  for (let i = 0; i < count; i++) {
    const length = readVarUint(payload, state);
    if (length < 3 || length > payload.length - state.position) fail('invalid_archive', 'Некорректное слово в словаре');
    dictionary.push(payload.subarray(state.position, state.position + length));
    state.position += length;
  }
  const tokenSize = readVarUint(payload, state);
  if (tokenSize > MAX_ORIGINAL_SIZE + Math.ceil(MAX_ORIGINAL_SIZE / 8) + 16 || state.position >= payload.length) {
    fail('invalid_archive', 'Некорректный размер словарного потока');
  }
  const type = payload[state.position++];
  const paramsLength = readVarUint(payload, state);
  if (paramsLength > payload.length - state.position) fail('invalid_archive', 'Обрезаны параметры словарного потока');
  let params = payload.subarray(state.position, state.position + paramsLength);
  state.position += paramsLength;
  let tokenStream;
  if (type === 0) {
    tokenStream = lzssDecode(payload.subarray(state.position), tokenSize);
  } else if (type === 1 || type === 2) {
    let header = { method: 1, params };
    if (type === 2) header = expandCompactHeader(header);
    const huffman = parseHuffman(header);
    const lzStream = decodeHuffman(payload.subarray(state.position), huffman.lengths, huffman.decodedSize);
    tokenStream = lzssDecode(lzStream, tokenSize);
  } else {
    fail('invalid_archive', 'Неизвестное кодирование словарного потока');
  }

  const output = Buffer.alloc(outputSize);
  const tokenState = { position: 0 };
  let written = 0;
  while (tokenState.position < tokenStream.length) {
    const kind = tokenStream[tokenState.position++];
    if (kind === 0) {
      const length = readVarUint(tokenStream, tokenState);
      if (length > tokenStream.length - tokenState.position || length > outputSize - written) fail('invalid_archive', 'Обрезан литеральный текстовый блок');
      tokenStream.copy(output, written, tokenState.position, tokenState.position + length);
      tokenState.position += length;
      written += length;
    } else if (kind === 1) {
      const index = readVarUint(tokenStream, tokenState);
      if (index >= dictionary.length || dictionary[index].length > outputSize - written) fail('invalid_archive', 'Некорректная ссылка на слово');
      dictionary[index].copy(output, written);
      written += dictionary[index].length;
    } else {
      fail('invalid_archive', 'Неизвестный токен словарного текста');
    }
  }
  if (written !== outputSize) fail('invalid_archive', 'Словарный поток не совпадает с размером файла');
  return output;
}

// Cyclic suffix sorting with counting-sort doubling. Workspace is bounded by
// one block, not the whole file; no platform compression library is used.
function bwtEncode(input) {
  const size = input.length;
  if (!size) return { primary: 0, data: Buffer.alloc(0) };
  const order = new Uint32Array(size);
  const shifted = new Uint32Array(size);
  let classes = new Uint32Array(size);
  let nextClasses = new Uint32Array(size);
  const counts = new Uint32Array(Math.max(256, size));
  for (const byte of input) counts[byte]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    const count = counts[i];
    counts[i] = sum;
    sum += count;
  }
  for (let i = 0; i < size; i++) order[counts[input[i]]++] = i;
  let classCount = 1;
  for (let i = 1; i < size; i++) {
    if (input[order[i]] !== input[order[i - 1]]) classCount++;
    classes[order[i]] = classCount - 1;
  }
  for (let width = 1; width < size && classCount < size; width *= 2) {
    counts.fill(0, 0, classCount);
    for (let i = 0; i < size; i++) {
      const start = order[i] - width;
      shifted[i] = start < 0 ? start + size : start;
      counts[classes[shifted[i]]]++;
    }
    sum = 0;
    for (let i = 0; i < classCount; i++) {
      const count = counts[i];
      counts[i] = sum;
      sum += count;
    }
    for (let i = 0; i < size; i++) {
      const start = shifted[i];
      order[counts[classes[start]]++] = start;
    }
    let nextCount = 1;
    nextClasses[order[0]] = 0;
    for (let i = 1; i < size; i++) {
      const current = order[i];
      const previous = order[i - 1];
      const currentEnd = current + width < size ? current + width : current + width - size;
      const previousEnd = previous + width < size ? previous + width : previous + width - size;
      if (classes[current] !== classes[previous] || classes[currentEnd] !== classes[previousEnd]) nextCount++;
      nextClasses[current] = nextCount - 1;
    }
    [classes, nextClasses] = [nextClasses, classes];
    classCount = nextCount;
  }
  const data = Buffer.allocUnsafe(size);
  let primary = 0;
  for (let i = 0; i < size; i++) {
    const start = order[i];
    if (start === 0) primary = i;
    data[i] = input[start === 0 ? size - 1 : start - 1];
  }
  return { primary, data };
}

function bwtDecode(data, primary) {
  if (!data.length || primary >= data.length) fail('invalid_archive', 'Некорректная позиция BWT');
  const counts = new Uint32Array(256);
  for (const byte of data) counts[byte]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    const count = counts[i];
    counts[i] = sum;
    sum += count;
  }
  const next = new Uint32Array(data.length);
  for (let i = 0; i < data.length; i++) next[counts[data[i]]++] = i;
  const output = Buffer.allocUnsafe(data.length);
  let row = primary;
  for (let i = 0; i < output.length; i++) {
    row = next[row];
    output[i] = data[row];
  }
  return output;
}

// Move-to-front ranks, with zero runs stored as 0 followed by a varint.
function mtfRunsEncode(input) {
  const alphabet = Uint8Array.from({ length: 256 }, (_, i) => i);
  const output = [];
  let zeros = 0;
  const flush = () => {
    if (zeros) output.push(0, ...writeVarUint(zeros));
    zeros = 0;
  };
  for (const byte of input) {
    let rank = 0;
    while (alphabet[rank] !== byte) rank++;
    if (!rank) {
      zeros++;
      continue;
    }
    flush();
    output.push(rank);
    for (let i = rank; i > 0; i--) alphabet[i] = alphabet[i - 1];
    alphabet[0] = byte;
  }
  flush();
  return Buffer.from(output);
}

function mtfRunsDecode(input, outputSize) {
  const alphabet = Uint8Array.from({ length: 256 }, (_, i) => i);
  const output = Buffer.allocUnsafe(outputSize);
  const state = { position: 0 };
  let written = 0;
  while (state.position < input.length) {
    const rank = input[state.position++];
    if (rank === 0) {
      const length = readVarUint(input, state);
      if (!length || length > outputSize - written) fail('invalid_archive', 'Некорректная серия MTF');
      output.fill(alphabet[0], written, written + length);
      written += length;
    } else {
      if (written >= outputSize) fail('invalid_archive', 'Лишние данные MTF');
      const byte = alphabet[rank];
      output[written++] = byte;
      for (let i = rank; i > 0; i--) alphabet[i] = alphabet[i - 1];
      alphabet[0] = byte;
    }
  }
  if (written !== outputSize) fail('invalid_archive', 'Обрезан поток MTF');
  return output;
}

// Bijective binary zero-run digits (0/1); nonzero MTF ranks are shifted by 1.
// Unlike byte-varint runs this keeps the run alphabet separate from literals.
function mtfBinaryEncode(input) {
  const alphabet = Uint8Array.from({ length: 256 }, (_, i) => i);
  const symbols = [];
  let zeros = 0;
  const flush = () => {
    while (zeros) {
      zeros--;
      symbols.push(zeros & 1);
      zeros = Math.floor(zeros / 2);
    }
  };
  for (const byte of input) {
    let rank = 0;
    while (alphabet[rank] !== byte) rank++;
    if (!rank) { zeros++; continue; }
    flush();
    symbols.push(rank + 1);
    for (let i = rank; i > 0; i--) alphabet[i] = alphabet[i - 1];
    alphabet[0] = byte;
  }
  flush();
  return Uint16Array.from(symbols);
}

function mtfBinaryDecode(symbols, outputSize) {
  const alphabet = Uint8Array.from({ length: 256 }, (_, i) => i);
  const output = Buffer.allocUnsafe(outputSize);
  let written = 0, zeros = 0, weight = 1;
  const flush = () => {
    if (zeros) output.fill(alphabet[0], written, written + zeros);
    written += zeros;
    zeros = 0; weight = 1;
  };
  for (const symbol of symbols) {
    if (symbol < 2) {
      zeros += (symbol + 1) * weight;
      if (zeros > outputSize - written) fail('invalid_archive', 'Слишком длинная бинарная серия MTF');
      weight *= 2;
    } else {
      flush();
      if (symbol > 256 || written >= outputSize) fail('invalid_archive', 'Некорректный бинарный ранг MTF');
      const rank = symbol - 1;
      const byte = alphabet[rank];
      output[written++] = byte;
      for (let i = rank; i > 0; i--) alphabet[i] = alphabet[i - 1];
      alphabet[0] = byte;
    }
  }
  flush();
  if (written !== outputSize) fail('invalid_archive', 'Обрезан бинарный поток MTF');
  return output;
}

function arithmeticContext(symbol, contextual) {
  return contextual ? Math.min(9, symbol < 2 ? symbol : 33 - Math.clz32(symbol)) : 0;
}

// Integer 32-bit arithmetic intervals, 12-bit adaptive binary probabilities.
// Products stay below 2^44 and are exact JavaScript integers. No platform codec.
function arithmeticEncode(symbols, width, contextual, budget = Infinity, compactRanks = false) {
  const probabilities = new Uint16Array(10 * 1024);
  probabilities.fill(2048);
  // Grow when necessary: a long underflow run can flush many pending bits at
  // once, so a fixed budget+padding allocation would not be a safe bound.
  let output = Buffer.alloc(Math.min(symbols.length+64,Number.isFinite(budget)?Math.max(0,budget)+64:Infinity));
  let written=0;
  const reserve=()=>{if(written+8>output.length){const grown=Buffer.alloc(output.length*2+64);output.copy(grown);output=grown;}};
  let low = 0, high = 0xffffffff, pending = 0, context = 0;
  let byte = 0, bits = 0;
  const put = bit => {
    byte = (byte << 1) | bit;
    if (++bits === 8) { reserve();output[written++]=byte; byte = 0; bits = 0; }
  };
  const emit = bit => { put(bit); while (pending) { put(bit ^ 1); pending--; } };
  for (const symbol of symbols) {
    let node = 1;
    const value = compactRanks ? (symbol < 4 ? symbol : 256 + symbol - 4) : symbol;
    const bitWidth = compactRanks && symbol < 4 ? 3 : width;
    for (let shift = bitWidth - 1; shift >= 0; shift--) {
      const index = context * 1024 + node;
      const probability = probabilities[index];
      const bit = (value >>> shift) & 1;
      const split = low + Math.floor((high - low + 1) * probability / 4096);
      if (bit) low = split; else high = split - 1;
      probabilities[index] = bit ? probability - (probability >>> 4) : probability + ((4096 - probability) >>> 4);
      for (;;) {
        if (high < 0x80000000) emit(0);
        else if (low >= 0x80000000) { emit(1); low -= 0x80000000; high -= 0x80000000; }
        else if (low >= 0x40000000 && high < 0xc0000000) { pending++; low -= 0x40000000; high -= 0x40000000; }
        else break;
        low *= 2; high = high * 2 + 1;
      }
      node = node * 2 + bit;
    }
    context = compactRanks ? Math.min(4,symbol) : arithmeticContext(symbol, contextual);
    if (written >= budget) return null;
  }
  pending++; emit(low < 0x40000000 ? 0 : 1);
  reserve();
  if (bits) output[written++]=byte << (8 - bits);
  // Explicit lookahead, never silently synthesize missing input bits.
  written+=4;
  return output.subarray(0,written);
}

function arithmeticDecode(data, count, width, contextual, compactRanks = false) {
  const probabilities = new Uint16Array(10 * 1024);
  probabilities.fill(2048);
  const output = new Uint16Array(count);
  let low = 0, high = 0xffffffff, code = 0, position = 0, context = 0;
  const get = () => {
    if (position >= data.length * 8) fail('invalid_archive', 'Обрезан арифметический поток');
    const bit = (data[position >>> 3] >>> (7 - (position & 7))) & 1;
    position++;
    return bit;
  };
  for (let i = 0; i < 32; i++) code = code * 2 + get();
  for (let i = 0; i < count; i++) {
    let node = 1, symbol = 0;
    for (let shift = width - 1; shift >= 0; shift--) {
      const index = context * 1024 + node;
      const probability = probabilities[index];
      const split = low + Math.floor((high - low + 1) * probability / 4096);
      const bit = code >= split ? 1 : 0;
      if (bit) low = split; else high = split - 1;
      probabilities[index] = bit ? probability - (probability >>> 4) : probability + ((4096 - probability) >>> 4);
      for (;;) {
        if (high < 0x80000000) { /* lower half */ }
        else if (low >= 0x80000000) { code -= 0x80000000; low -= 0x80000000; high -= 0x80000000; }
        else if (low >= 0x40000000 && high < 0xc0000000) { code -= 0x40000000; low -= 0x40000000; high -= 0x40000000; }
        else break;
        low *= 2; high = high * 2 + 1; code = code * 2 + get();
      }
      node = node * 2 + bit;
      symbol = symbol * 2 + bit;
      if(compactRanks && shift===width-3 && symbol<4)break;
    }
    if(compactRanks && node>=512)symbol=symbol-256+4;
    if (symbol > 256) fail('invalid_archive', 'Некорректный арифметический символ');
    output[i] = symbol;
    context = compactRanks ? Math.min(4,symbol) : arithmeticContext(symbol, contextual);
  }
  // Canonical termination also rejects trailing bytes and altered lookahead.
  if (!arithmeticEncode(output, width, contextual, Infinity, compactRanks).equals(data)) fail('invalid_archive', 'Некорректное завершение арифметического потока');
  return output;
}

function mtfStreams(input) {
  const alphabet = Uint8Array.from({ length: 256 }, (_, at) => at);
  const runs = [], binary = [];
  let zeros = 0;
  const flush = () => {
    if (!zeros) return;
    runs.push(0, ...writeVarUint(zeros));
    while (zeros) { zeros--; binary.push(zeros & 1); zeros = Math.floor(zeros / 2); }
  };
  for (const byte of input) {
    let rank = 0;
    while (alphabet[rank] !== byte) rank++;
    if (!rank) { zeros++; continue; }
    flush(); runs.push(rank); binary.push(rank + 1);
    for (let at = rank; at > 0; at--) alphabet[at] = alphabet[at - 1];
    alphabet[0] = byte;
  }
  flush();
  return { runs: Buffer.from(runs), binary: Uint16Array.from(binary) };
}

function contextBlocksEncode(input, blockSize = CONTEXT_BLOCK_SIZE, adaptive = false, budget = Infinity) {
  const count = Math.ceil(input.length / blockSize);
  const parts = [Buffer.from(writeVarUint(blockSize)), Buffer.from(writeVarUint(count))];
  let total = parts[0].length + parts[1].length;
  for (let start = 0; start < input.length; start += blockSize) {
    const block = input.subarray(start, Math.min(input.length, start + blockSize));
    const bwt = bwtEncode(block);
    const streams = adaptive ? mtfStreams(bwt.data) : null;
    const runs = streams ? streams.runs : mtfRunsEncode(bwt.data);
    const huffman = buildHuffman(runs);
    const raw = Buffer.concat([Buffer.from([0]), Buffer.from(writeVarUint(block.length)), block]);
    let chosen = raw;
    if (huffman) {
      const full = huffmanParams(huffman);
      const compact = compactHuffmanParams(2, full);
      const params = compact && compact.length < full.length ? compact : full;
      const mode = params === full ? 2 : 1;
      const compressed = Buffer.concat([
        Buffer.from([mode]), Buffer.from(writeVarUint(block.length)),
        Buffer.from(writeVarUint(bwt.primary)), Buffer.from(writeVarUint(params.length)), params,
        Buffer.from(writeVarUint(huffman.data.length)), huffman.data
      ]);
      if (compressed.length < raw.length) chosen = compressed;
    }
    if (adaptive) {
      const binary = streams.binary;
      const modes = [3, 4, 5, 6];
      for (const mode of modes) {
        const symbols = mode === 3 ? runs : binary;
        const headerBytes = 1 + writeVarUint(block.length).length + writeVarUint(bwt.primary).length + writeVarUint(symbols.length).length;
        const data = arithmeticEncode(symbols, mode === 3 ? 8 : 9, mode !== 5, Math.min(chosen.length,budget-total)-headerBytes-1, mode === 6);
        if (!data) continue;
        const compressed = Buffer.concat([
          Buffer.from([mode]), Buffer.from(writeVarUint(block.length)),
          Buffer.from(writeVarUint(bwt.primary)), Buffer.from(writeVarUint(symbols.length)),
          Buffer.from(writeVarUint(data.length)), data
        ]);
        if (compressed.length < chosen.length) chosen = compressed;
      }
    }
    total += chosen.length;
    if (total >= budget) return null;
    parts.push(chosen);
  }
  return Buffer.concat(parts);
}

function contextBlocksDecode(payload, outputSize) {
  const state = { position: 0 };
  const blockSize = readVarUint(payload, state);
  if (![16, 20, 24, 28, 32, 40, 64, 128, 256, 512].some(size => size * 1024 === blockSize)) fail('invalid_archive', 'Недопустимый размер блока BWT');
  const count = readVarUint(payload, state);
  if (count !== Math.ceil(outputSize / blockSize) || !count) fail('invalid_archive', 'Некорректное число блоков BWT');
  const output = Buffer.allocUnsafe(outputSize);
  let written = 0;
  for (let i = 0; i < count; i++) {
    if (state.position >= payload.length) fail('invalid_archive', 'Обрезан заголовок блока BWT');
    const mode = payload[state.position++];
    const length = readVarUint(payload, state);
    if (length !== Math.min(blockSize, outputSize - written)) fail('invalid_archive', 'Некорректный размер блока BWT');
    if (mode === 0) {
      if (length > payload.length - state.position) fail('invalid_archive', 'Обрезан блок хранения BWT');
      payload.copy(output, written, state.position, state.position + length);
      state.position += length;
    } else if (mode === 1 || mode === 2) {
      const primary = readVarUint(payload, state);
      const paramsLength = readVarUint(payload, state);
      if (primary >= length || paramsLength > 1024 || paramsLength > payload.length - state.position) fail('invalid_archive', 'Некорректный заголовок BWT');
      const params = payload.subarray(state.position, state.position + paramsLength);
      state.position += paramsLength;
      // Validate the compact header before expanding it: the generic helper
      // assumes that its caller already checked the size and symbol count.
      if (mode === 1) {
        if (params.length < 7 || params[0] !== 2) fail('invalid_archive', 'Некорректная таблица блока BWT');
        const symbols = params.readUInt16LE(5);
        if (!symbols || symbols > 256 || params.length !== 7 + symbols + Math.ceil(symbols / 2)) fail('invalid_archive', 'Обрезана таблица блока BWT');
      }
      const header = mode === 1 ? expandCompactHeader({ params }) : { params, method: 2 };
      const huffman = parseHuffman(header);
      if (!huffman.decodedSize || huffman.decodedSize > length * 2 + 8) fail('invalid_archive', 'Слишком большой поток MTF');
      const dataLength = readVarUint(payload, state);
      if (dataLength > payload.length - state.position) fail('invalid_archive', 'Обрезаны данные блока BWT');
      const runs = decodeHuffman(payload.subarray(state.position, state.position + dataLength), huffman.lengths, huffman.decodedSize);
      state.position += dataLength;
      bwtDecode(mtfRunsDecode(runs, length), primary).copy(output, written);
    } else if (mode >= 3 && mode <= 6) {
      const primary = readVarUint(payload, state);
      if(primary>=length)fail('invalid_archive','Некорректная позиция BWT');
      const symbols = readVarUint(payload, state);
      const dataLength = readVarUint(payload, state);
      if (dataLength < 5 || dataLength > payload.length - state.position) fail('invalid_archive', 'Некорректный арифметический блок BWT');
      const data = payload.subarray(state.position, state.position + dataLength);
      state.position += dataLength;
      if(!symbols||symbols>length*2+8)fail('invalid_archive','Некорректное число арифметических символов');
      const ranks = arithmeticDecode(data, symbols, mode === 3 ? 8 : 9, mode !== 5, mode === 6);
      const sorted = mode === 3 ? mtfRunsDecode(ranks, length) : mtfBinaryDecode(ranks, length);
      bwtDecode(sorted, primary).copy(output, written);
    } else {
      fail('invalid_archive', 'Неизвестный режим блока BWT');
    }
    written += length;
  }
  if (state.position !== payload.length) fail('invalid_archive', 'Лишние данные блоков BWT');
  return output;
}

function transposeBytes(input, stride, phase = 0) {
  if (!Number.isInteger(stride) || stride < 1 || stride > 4096 || !Number.isInteger(phase) || phase < 0 || phase >= stride) fail('invalid_archive', 'Некорректные параметры транспонирования');
  const prefix = Math.min(phase, input.length);
  const tail = (input.length - prefix) % stride;
  const rows = Math.floor((input.length - prefix) / stride);
  const output = Buffer.allocUnsafe(input.length);
  input.copy(output, 0, 0, prefix);
  let destination = prefix;
  for (let column = 0; column < stride; column++) {
    for (let row = 0; row < rows; row++) output[destination++] = input[prefix + row * stride + column];
  }
  input.copy(output, destination, input.length - tail);
  return output;
}

function chooseTransposeParameters(input, stride) {
  const sampleSize = Math.min(input.length, 8192);
  const phases = [];
  for (let phase = 0; phase < stride; phase++) {
    const counts = Array.from({ length: stride }, () => new Uint32Array(256));
    const totals = new Uint32Array(stride);
    for (let index = phase; index < sampleSize; index++) {
      const column = (index - phase) % stride;
      counts[column][input[index]]++;
      totals[column]++;
    }
    let sumEntropy = 0;
    for (let column = 0; column < stride; column++) sumEntropy += entropyFromCounts(counts[column], totals[column]);
    phases.push({ phase, score: sumEntropy / stride });
  }
  phases.sort((a, b) => a.score - b.score || a.phase - b.phase);
  return phases.slice(0, Math.min(1, phases.length)).map(({ phase }) => phase);
}

function bwtProbeLooksUseful(input, blockSize, adaptive = false) {
  if (input.length < 64 * 1024) return true;
  const sample = input.subarray(0, Math.min(input.length, 32 * 1024));
  const encoded = contextBlocksEncode(sample, Math.min(blockSize, 32 * 1024), adaptive);
  return encoded.length + 12 < sample.length * 0.92;
}

function untransposeBytes(input, stride, phase = 0) {
  if (!Number.isInteger(stride) || stride < 1 || stride > 4096 || !Number.isInteger(phase) || phase < 0 || phase >= stride) fail('invalid_archive', 'Некорректные параметры транспонирования');
  const prefix = Math.min(phase, input.length);
  const tail = (input.length - prefix) % stride;
  const rows = Math.floor((input.length - prefix) / stride);
  const output = Buffer.allocUnsafe(input.length);
  input.copy(output, 0, 0, prefix);
  let source = prefix;
  for (let column = 0; column < stride; column++) {
    for (let row = 0; row < rows; row++) output[prefix + row * stride + column] = input[source++];
  }
  input.copy(output, input.length - tail, source, source + tail);
  if (source + tail !== input.length) fail('invalid_archive', 'Некорректный транспонированный поток записей');
  return output;
}

// Mixed RLE: a varint stores length*2 + kind. Kind 0 is a literal span;
// kind 1 is a repeated byte. Random prefixes and isolated noise bytes don't
// cost two bytes per input byte. Never exceed the current winner's budget.
function mixedRleEncode(input, budget) {
  if (budget < 3) return null;
  const output = Buffer.allocUnsafe(Math.min(input.length, budget));
  let written = 0;
  let literalStart = 0;
  const emit = (start, length, run) => {
    const code = writeVarUint(length * 2 + (run ? 1 : 0));
    const size = code.length + (run ? 1 : length);
    if (written + size >= output.length) return false;
    for (const byte of code) output[written++] = byte;
    if (run) output[written++] = input[start];
    else {
      input.copy(output, written, start, start + length);
      written += length;
    }
    return true;
  };
  let position = 0;
  while (position < input.length) {
    let end = position + 1;
    while (end < input.length && input[end] === input[position]) end++;
    if (end - position >= 4) {
      if (position > literalStart && !emit(literalStart, position - literalStart, false)) return null;
      if (!emit(position, end - position, true)) return null;
      literalStart = end;
    }
    position = end;
  }
  if (literalStart < input.length && !emit(literalStart, input.length - literalStart, false)) return null;
  return Buffer.from(output.subarray(0, written));
}

function mixedRleDecode(payload, outputSize) {
  const output = Buffer.alloc(outputSize);
  const state = { position: 0 };
  let written = 0;
  while (state.position < payload.length) {
    const code = readVarUint(payload, state);
    const length = Math.floor(code / 2);
    if (!length || length > outputSize - written) fail('invalid_archive', 'Некорректная длина серии');
    if (code % 2) {
      if (state.position >= payload.length) fail('invalid_archive', 'Обрезана серия');
      output.fill(payload[state.position++], written, written + length);
    } else {
      if (length > payload.length - state.position) fail('invalid_archive', 'Обрезан литеральный участок');
      payload.copy(output, written, state.position, state.position + length);
      state.position += length;
    }
    written += length;
  }
  if (written !== outputSize) fail('invalid_archive', 'Размер серий не совпадает с размером файла');
  return output;
}

function hasLongRuns(input) {
  // Probe several regions before adding a full pass on large media files.
  if (input.length <= 64 * 1024) return true;
  const size = 4096;
  for (const start of [0, Math.floor(input.length / 2), Math.max(0, input.length - size)]) {
    const end = Math.min(input.length, start + size);
    for (let i = start + 3; i < end; i++) {
      if (input[i] === input[i - 1] && input[i] === input[i - 2] && input[i] === input[i - 3]) return true;
    }
  }
  return false;
}

function repeatedPeriod(input) {
  if (input.length < 2) return 0;
  // Find a candidate period in a bounded prefix instead of allocating a
  // prefix table proportional to a multi-megabyte file.
  const sampleSize = Math.min(input.length, 64 * 1024);
  const prefix = new Uint16Array(sampleSize);
  for (let i = 1; i < sampleSize; i++) {
    let j = prefix[i - 1];
    while (j > 0 && input[i] !== input[j]) j = prefix[j - 1];
    if (input[i] === input[j]) j++;
    prefix[i] = j;
  }
  const period = sampleSize - prefix[sampleSize - 1];
  if (period >= sampleSize || input.length % period !== 0) return 0;
  for (let i = sampleSize; i < input.length; i++) {
    if (input[i] !== input[i % period]) return 0;
  }
  return period;
}

function entropy(data) {
  const counts = new Uint32Array(256);
  for (const byte of data) counts[byte]++;
  return entropyFromCounts(counts, data.length);
}

function entropyFromCounts(counts, total) {
  let result = 0;
  for (const count of counts) {
    if (count) {
      const probability = count / total;
      result -= probability * Math.log2(probability);
    }
  }
  return result;
}

function looksLikeAsciiText(input) {
  const sample = input.subarray(0, Math.min(input.length, 32 * 1024));
  if (sample.length < 128) return false;
  let printable = 0;
  let letters = 0;
  for (const byte of sample) {
    if ((byte >= 32 && byte <= 126) || byte === 9 || byte === 10 || byte === 13) printable++;
    if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) letters++;
  }
  return printable / sample.length >= 0.96 && letters / sample.length >= 0.03;
}

function looksLikeText(input) {
  const sample = input.subarray(0, Math.min(input.length, 32 * 1024));
  if (sample.length < 128) return false;
  const text = sample.toString('utf8');
  // A sample can end halfway through a UTF-8 sequence. Ignore only that
  // trailing replacement; replacements in the middle indicate binary data.
  const validSample = text.endsWith('\ufffd') ? text.slice(0, -1) : text;
  if (validSample.includes('\ufffd')) return false;
  let printable = 0;
  let letters = 0;
  for (const character of text) {
    if (character === '\n' || character === '\r' || character === '\t' || !(/[\u0000-\u001f\u007f-\u009f]/u.test(character))) printable++;
    if (/\p{L}/u.test(character)) letters++;
  }
  return printable / text.length >= 0.96 && letters / text.length >= 0.12;
}

function looksIncompressible(input) {
  if (input.length < 8192) return false;
  // Sample several regions: multimedia containers often start with a simple
  // header while their payload is already compressed. Avoid expensive full
  // LZ/Huffman passes when most sampled payload regions have high entropy and
  // almost no repeated quadgrams. Never use filename extensions for this.
  const windowSize = Math.min(4096, input.length);
  const starts = [...new Set([
    0,
    Math.max(0, Math.floor(input.length / 4) - Math.floor(windowSize / 2)),
    Math.max(0, Math.floor(input.length / 2) - Math.floor(windowSize / 2)),
    Math.max(0, Math.floor((input.length * 3) / 4) - Math.floor(windowSize / 2)),
    Math.max(0, input.length - windowSize)
  ])];
  let incompressibleWindows = 0;
  for (const start of starts) {
    const sample = input.subarray(start, Math.min(input.length, start + windowSize));
    // Encoded media often lands around 7.5–7.8 bits/byte: it is already
    // compressed enough that a deep LZ search usually cannot repay its cost.
    if (sample.length < 1024 || entropy(sample) < 7.5) continue;
    const seen = new Set();
    let repeatedQuadgrams = 0;
    for (let i = 0; i + 3 < sample.length; i++) {
      const key = ((sample[i] * 0x1000000) + (sample[i + 1] << 16) + (sample[i + 2] << 8) + sample[i + 3]) >>> 0;
      if (seen.has(key)) {
        if (++repeatedQuadgrams > 4) break;
      } else {
        seen.add(key);
      }
    }
    if (repeatedQuadgrams <= 4) incompressibleWindows++;
  }
  return incompressibleWindows >= Math.min(3, starts.length);
}

function shouldTryDelta(input) {
  if (input.length < 4096) return false;
  const sample = input.subarray(0, Math.min(input.length, 32 * 1024));
  const delta = deltaEncode(sample);
  return entropy(delta) + 0.12 < entropy(sample);
}

function looksLikePCM(input) {
  // Detect 16-bit PCM audio: even length, low byte correlation, high value variance
  if (input.length < 1024 || input.length % 2 !== 0) return false;
  const sample = input.subarray(0, Math.min(16384, input.length));
  let sum = 0, sumSq = 0;
  for (let i = 0; i < sample.length; i += 2) {
    const val = sample.readInt16LE(i);
    sum += val;
    sumSq += val * val;
  }
  const count = sample.length / 2;
  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  // PCM has high variance and weak byte autocorrelation
  return variance > 1000 && entropy(sample) > 7.0;
}

function deltaPCM16(input) {
  // Delta encoding for 16-bit signed little-endian PCM
  const output = Buffer.allocUnsafe(input.length);
  let prev = 0;
  for (let i = 0; i < input.length; i += 2) {
    const val = input.readInt16LE(i);
    const delta = (val - prev) & 0xffff;
    output.writeUInt16LE(delta, i);
    prev = val;
  }
  return output;
}

function undeltaPCM16(input) {
  const output = Buffer.allocUnsafe(input.length);
  let prev = 0;
  for (let i = 0; i < input.length; i += 2) {
    const delta = input.readUInt16LE(i);
    const val = (delta + prev) & 0xffff;
    output.writeInt16LE(val < 32768 ? val : val - 65536, i);
    prev = val < 32768 ? val : val - 65536;
  }
  return output;
}

function predictPCM16(input, order, inverse = false) {
  const output = Buffer.allocUnsafe(input.length);
  let p1 = 0, p2 = 0, p3 = 0;
  for (let i = 0; i < input.length; i += 2) {
    if (inverse) {
      const residual = input.readUInt16LE(i);
      const prediction = order === 2 ? 2 * p1 - p2 : 3 * p1 - 3 * p2 + p3;
      const value = ((prediction + residual) & 0xffff) << 16 >> 16;
      output.writeInt16LE(value, i);
      p3 = p2;
      p2 = p1;
      p1 = value;
    } else {
      const value = input.readInt16LE(i);
      const prediction = order === 2 ? 2 * p1 - p2 : 3 * p1 - 3 * p2 + p3;
      output.writeUInt16LE((value - prediction) & 0xffff, i);
      p3 = p2;
      p2 = p1;
      p1 = value;
    }
  }
  return output;
}

export function compress(inputData) {
  return compressInternal(inputData, true);
}

function repeatedPrefix(input){
  if(input.length<8192||input.length>2*1024*1024)return null;
  const sampleSize=Math.min(input.length,8192),sample=input.subarray(0,sampleSize);
  const prefix=new Uint16Array(sampleSize);
  for(let i=1;i<sampleSize;i++){let j=prefix[i-1];while(j&&sample[i]!==sample[j])j=prefix[j-1];if(sample[i]===sample[j])j++;prefix[i]=j;}
  const period=sampleSize-prefix[sampleSize-1];
  if(period<32||period>2048||sampleSize<period*8)return null;
  for(let i=period;i<sampleSize;i++)if(sample[i]!==sample[i%period])return null;
  let end=sampleSize;
  while(end<input.length&&input[end]===input[end%period])end++;
  if(end-period<8192||end-period<period*8||end-period<4096)return null;
  return {period,end,removed:end-period};
}

function compressInternal(inputData, allowPdf, allowSegments = true, allowRepresentations = true) {
  const input = Buffer.isBuffer(inputData) ? inputData : Buffer.from(inputData);
  if (input.length > MAX_ORIGINAL_SIZE) fail('input_too_large', 'Файл превышает допустимый размер', 413);
  // The empty archive has a dedicated one-byte representation. Zero bytes
  // cannot be a valid archive: the decompressor would have no way to tell an
  // empty file from a missing/truncated request.
  if (input.length === 0) return Buffer.from([0]);
  // Compact one-byte records: 0x00 remains reserved for the empty file and
  // header bytes 0xf0..0xff use an escape record.
  if (input.length === 1) {
    return input[0] > 0 && input[0] < 0xf0
      ? Buffer.from([input[0]])
      : Buffer.from([COMPACT_ONE_BYTE_MARKER, input[0]]);
  }
  const checksum = sha256(input);
  let best = { method: 0, params: Buffer.alloc(0), payload: input, total: input.length + 5 };
  const pdfAscii85 = allowPdf && input.length <= 2 * 1024 * 1024 ? pdfAscii85Transform(input) : null;
  if (pdfAscii85) {
    const transformedArchive = compressInternal(pdfAscii85.transformed, false);
    // The wrapped archive below is decoded by method 25. Keep the original
    // checksum in the outer archive and store the inner SARC archive as its
    // payload, so the normal decoder still validates the restored PDF bytes.
    const params = Buffer.concat([
      Buffer.from(writeVarUint(pdfAscii85.map.length)),
      pdfAscii85.map,
      Buffer.from(writeVarUint(transformedArchive.length))
    ]);
    const total = 1 + writeVarUint(25).length + writeVarUint(input.length).length + 4 + writeVarUint(params.length).length + params.length + transformedArchive.length;
    if (total < input.length + 5) {
      best = { method: 25, params, payload: transformedArchive, total };
    }
  }

  const encodedSize = (method, params, payload) => {
    if (method === 0) return 5 + payload.length;
    if (method >= 16) {
      return 1 + writeVarUint(method).length + writeVarUint(input.length).length + 4 +
        writeVarUint(params.length).length + params.length + payload.length;
    }
    return 1 + writeVarUint(input.length).length + 4 + params.length + payload.length;
  };
  const audio = input.length <= 2 * 1024 * 1024 ? wavLayout(input) : null;
  if (audio) {
    const coded = pcmRiceEncode(input, audio);
    const params = Buffer.concat([
      Buffer.from([audio.channels, audio.width]), Buffer.from(writeVarUint(audio.offset)),
      Buffer.from(writeVarUint(coded.frames)), Buffer.from(writeVarUint(coded.suffix.length))
    ]);
    const payload = Buffer.concat([coded.prefix, coded.suffix, coded.coded]);
    const total = encodedSize(32, params, payload);
    if (total < best.total) best = { method: 32, params, payload, total };
  }
  const considerHuffman = (method, params, payload) => {
    const compact = compactHuffmanParams(method, params);
    if (compact && compact.length < params.length) {
      method = 11;
      params = compact;
    }
    const total = encodedSize(method, params, payload);
    if (total < best.total) best = { method, params, payload, total };
  };
  const considerTokenLz = (lzStream, wideDistance) => {
    if (input.length <= 2 * 1024 * 1024) {
      const grouped = groupedLzEncode(input, lzStream, wideDistance);
      if (grouped) {
        const total = encodedSize(26, grouped.params, grouped.payload);
        if (total < best.total) best = { method: 26, ...grouped, total };
      }
    }
    const tokenHuffman = lzTokenHuffmanEncode(input, lzStream, wideDistance);
    if (!tokenHuffman) return;
    const payload = Buffer.concat([
      Buffer.from([wideDistance ? 1 : 0]), Buffer.from(writeVarUint(tokenHuffman.params.length)),
      tokenHuffman.params, tokenHuffman.payload
    ]);
    const total = encodedSize(8, Buffer.alloc(0), payload);
    if (total < best.total) best = { method: 8, params: Buffer.alloc(0), payload, total };
  };
  const considerTransformedLz = (transformed, id, lzStream) => {
    if (input.length > 2 * 1024 * 1024) return;
    const candidate = groupedLzEncode(transformed, lzStream);
    if (!candidate) return;
    const params = Buffer.concat([Buffer.from(writeVarUint(id)), candidate.params]);
    const total = encodedSize(33, params, candidate.payload);
    if (total < best.total) best = { method: 33, params, payload: candidate.payload, total };
  };
  let cachedWideSeed, cachedWideParsed;
  const wideSeed = () => cachedWideSeed ??= lzssEncode(input,24,TOKEN_WINDOW_SIZE);
  const wideParsed = seed => {
    if(seed===cachedWideSeed)return cachedWideParsed ??= costLzEncode(input,seed,true);
    return costLzEncode(input,seed,true);
  };
  const considerRangeLz = seed => {
    if (audio || input.length<4096 || input.length>1024*1024 || best.total<input.length*0.2) return;
    const parsed=wideParsed(seed);
    for(const mode of [0,1]) {
      const params=Buffer.from([mode]);
      for(const stream of parsed?[seed,parsed]:[seed]) {
        const payload=lzRangeEncode(input,stream,mode,best.total-encodedSize(35,params,Buffer.alloc(0)));
        if(!payload)continue;
        const total=encodedSize(35,params,payload);
        if(total<best.total)best={method:35,params,payload,total};
      }
    }
  };

  const period = repeatedPeriod(input);
  if (period) {
    const params = Buffer.alloc(2);
    params.writeUInt16LE(period, 0);
    const payload = input.subarray(0, period);
    const total = encodedSize(5, params, payload);
    if (total < best.total) best = { method: 5, params, payload, total };
  }

  // If an exact repeat descriptor is already excellent, don't run multiple
  // linear encoders over the whole file just to shave a couple more bytes.
  if (best.total <= 32 || best.total < input.length * 0.05) {
    return createArchive(best.method, input, best.params, best.payload, checksum);
  }

  const wordTransformId = chooseWordTransform(input);
  const transformId = chooseTransform(input);
  const recordStride = chooseRecordStride(input);
  const incompressible = !wordTransformId && !transformId && !recordStride && looksIncompressible(input);
  if (incompressible) {
    // Entropy probes can miss a repeated region when the duplicated pages are
    // farther apart than the regular LZ window. Make one bounded wide-window
    // pass before falling back to store; do not run BWT or numeric transforms.
    if (input.length > WINDOW_SIZE && input.length <= 2 * 1024 * 1024 && best.method === 0) {
      const lz = lzssEncode(input, 12, TOKEN_WINDOW_SIZE);
      considerTokenLz(lz, true);
      if(best.method!==0)considerRangeLz(lz);
    }
    return createArchive(best.method, input, best.params, best.payload, checksum);
  }

  const rle = rleEncode(input);
  if (rle) {
    const rleTotal = encodedSize(4, Buffer.alloc(0), rle);
    if (rleTotal < best.total) best = { method: 4, params: Buffer.alloc(0), payload: rle, total: rleTotal };
  }

  if (input.length >= 4096 && looksLikeCsv(input)) {
    const csv = csvColumnTransform(input);
    if (csv) {
      const total = encodedSize(19, csv.params, csv.payload);
      if (total < best.total) best = { method: 19, params: csv.params, payload: csv.payload, total };
    }
    const typedCsv = csvTypedTransform(input);
    if (typedCsv) {
      const total = encodedSize(22, typedCsv.params, typedCsv.payload);
      if (total < best.total) best = { method: 22, params: typedCsv.params, payload: typedCsv.payload, total };
    }
    if ([19,22].includes(best.method) && best.total <= input.length * 0.75) {
      return createArchive(best.method, input, best.params, best.payload, checksum);
    }
  }
  if (input.length >= 4096 && input[0] === 91) {
    const jsonPayload = jsonTableEncode(input);
    if (jsonPayload) {
      const total = encodedSize(21, Buffer.alloc(0), jsonPayload);
      if (total < best.total) best = { method: 21, params: Buffer.alloc(0), payload: jsonPayload, total };
      if (best.method === 21 && best.total <= input.length * 0.3) {
        return createArchive(best.method, input, best.params, best.payload, checksum);
      }
    }
  }

  // Keep the hash-chain effort proportional to file size. Deep matching is
  // useful for small text; on multi-megabyte files it disproportionately costs
  // CPU while bringing only marginal compression gains.
  const textLike = looksLikeAsciiText(input);
  const naturalText = textLike || looksLikeText(input);
  const searchLimit = input.length < 4 * 1024 ? 128 : input.length < 16 * 1024 ? 64 : input.length < 128 * 1024 ? 12 : input.length < 1024 * 1024 ? 6 : 3;

  // Try 16-bit PCM delta for audio files
  if (looksLikePCM(input)) {
    const delta = deltaPCM16(input);
    const lz = lzssEncode(delta, searchLimit);
    const huffman = buildHuffman(lz);
    if (huffman) {
      const params = huffmanParams(huffman);
      considerHuffman(16, params, huffman.data);
    }
    // Smooth PCM signals benefit from a second- or third-order predictor.
    // Store the predictor order in the extended method header and let the
    // regular BWT machinery compete against the first-order candidate.
    if (input.length >= 256 * 1024) {
      for (const order of [2, 3]) {
        const predicted = predictPCM16(input, order);
        const params = Buffer.from([order]);
        const payload = contextBlocksEncode(predicted, 512 * 1024, true, best.total-encodedSize(18,params,Buffer.alloc(0)));
        if (!payload) continue;
        const total = encodedSize(18, params, payload);
        if (total < best.total) best = { method: 18, params, payload, total };
      }
    }
  }

  // Skip deep search variant for speed
  const searchLimits = [searchLimit];
  const tokenCandidateAllowed = input.length <= 16 * 1024 * 1024 && (!incompressible || input.length > WINDOW_SIZE);
  for (const limit of new Set(searchLimits)) {
    const lz = lzssEncode(input, limit);
    const rawLzTotal = encodedSize(9, Buffer.alloc(0), lz);
    if (rawLzTotal < best.total) best = { method: 9, params: Buffer.alloc(0), payload: lz, total: rawLzTotal };
    if (tokenCandidateAllowed) {
      // Skip wide-distance token variant for files > 128 KiB for speed
      const tokenOptions = [{ lz, wideDistance: false }];
      for (const option of tokenOptions) {
        considerTokenLz(option.lz, option.wideDistance);
      }
    }
    const lzHuffman = buildHuffman(lz);
    if (lzHuffman) {
      const params = huffmanParams(lzHuffman);
      considerHuffman(1, params, lzHuffman.data);
    }
  }
  const prefixRepeat=allowRepresentations?repeatedPrefix(input):null;
  if(prefixRepeat){
    const repetitions=Math.floor(prefixRepeat.end/prefixRepeat.period);
    const packed=Buffer.concat([input.subarray(0,prefixRepeat.period),input.subarray(repetitions*prefixRepeat.period)]);
    const inner=compressInternal(packed,false,false,false);
    const params=Buffer.from([prefixRepeat.period,repetitions,prefixRepeat.end%prefixRepeat.period,packed.length].flatMap(writeVarUint));
    const payload=inner,total=encodedSize(41,params,payload);
    if(total<best.total)best={method:41,params,payload,total};
  }

  // Documents and container files often repeat resources farther apart than
  // the regular 64 KiB LZ window. Let a bounded wide-window token candidate
  // compete with the current winner; the archive stores the distance mode
  // explicitly. The extra pass is capped at 2 MiB to keep larger inputs fast.
  if (input.length > 2 * WINDOW_SIZE && input.length <= 2 * 1024 * 1024) {
    const wideLz = Math.max(searchLimit,24)===24 ? wideSeed() : lzssEncode(input,Math.max(searchLimit,24),TOKEN_WINDOW_SIZE);
    considerTokenLz(wideLz, true);
  }

  const directHuffman = buildHuffman(input);
  if (directHuffman) {
    const params = huffmanParams(directHuffman);
    considerHuffman(2, params, directHuffman.data);
  }

  if (!transformId && shouldTryDelta(input)) {
    const delta = deltaEncode(input);
    const deltaLz = lzssEncode(delta, searchLimit);
    considerTransformedLz(delta, 0, deltaLz);
    const deltaHuffman = buildHuffman(deltaLz);
    if (deltaHuffman) {
      const params = huffmanParams(deltaHuffman);
      considerHuffman(3, params, deltaHuffman.data);
    }
  }

  if (transformId) {
    const transformed = applyTransform(input, transformId);
    const transformedLz = lzssEncode(transformed, searchLimit);
    considerTransformedLz(transformed, transformId, transformedLz);
    const transformedHuffman = buildHuffman(transformedLz);
    if (transformedHuffman) {
      const params = Buffer.concat([Buffer.from([transformId]), huffmanParams(transformedHuffman)]);
      considerHuffman(6, params, transformedHuffman.data);
    }
  }
  if (hasLongRuns(input)) {
    const headerSize = encodedSize(10, Buffer.alloc(0), Buffer.alloc(0));
    const mixed = mixedRleEncode(input, best.total - headerSize);
    if (mixed) {
      const total = headerSize + mixed.length;
      if (total < best.total) best = { method: 10, params: Buffer.alloc(0), payload: mixed, total };
    }
  }
  if (recordStride && input.length >= 8 * 1024 && input.length <= 2 * 1024 * 1024) {
    const stride = recordStride;
    const transformId = 16 + RECORD_STRIDES.indexOf(stride);
    const transformed = deltaStride(input, stride);
    const encoded = buildHuffman(transformed);
    if (encoded) {
      considerHuffman(6, Buffer.concat([Buffer.from([transformId]), huffmanParams(encoded)]), encoded.data);
    }
    const prefix = Buffer.from(writeVarUint(stride));
    const coded = contextBlocksEncode(transformed, 512 * 1024, false, best.total-encodedSize(7,Buffer.alloc(0),prefix));
    if (coded) {
      const payload = Buffer.concat([prefix,coded]);
      const total = encodedSize(7, Buffer.alloc(0), payload);
      if (total < best.total) best = { method: 7, params: Buffer.alloc(0), payload, total };
    }

    // A byte transpose groups similar record columns before BWT. The detector
    // chooses a phase from the sample, then the full archive still competes
    // against every existing method by total size.
    const transposeStride = stride >= 8 && stride <= 64 ? stride : 0;
    if (transposeStride) {
      const phases = chooseTransposeParameters(input, transposeStride);
      const transposeCandidates = [];
      for (const phase of phases) {
        const transposed = transposeBytes(input, transposeStride, phase);
        if (!bwtProbeLooksUseful(transposed, input.length >= 256 * 1024 ? 32 * 1024 : 16 * 1024, true)) continue;
        // Try only 2 block sizes: 24 KiB (balanced) and 40 KiB (high ratio)
        const blockSizes = input.length >= 256 * 1024 ? [40] : [24, 40];
        for (const blockSize of blockSizes) {
          const prefix = Buffer.concat([
            Buffer.from(writeVarUint(RECORD_TRANSPOSE_MARKER)),
            Buffer.from(writeVarUint(transposeStride)),
            Buffer.from(writeVarUint(phase))
          ]);
          const budget = Math.min(best.total,...transposeCandidates.map(candidate=>candidate.total));
          const coded = contextBlocksEncode(transposed, blockSize * 1024, true, budget-encodedSize(7,Buffer.alloc(0),prefix));
          if (!coded) continue;
          const payload = Buffer.concat([prefix,coded]);
          const total = encodedSize(7, Buffer.alloc(0), payload);
          transposeCandidates.push({ method: 7, params: Buffer.alloc(0), payload, total });
        }
      }
      transposeCandidates.sort((a, b) => a.total - b.total);
      if (transposeCandidates[0]?.total < best.total) best = transposeCandidates[0];
    }
  }
  if (input.length <= 4096) {
    const smallLz = smallLzEncode(input);
    const smallLzTotal = encodedSize(12, Buffer.alloc(0), smallLz);
    if (smallLzTotal < best.total) best = { method: 12, params: Buffer.alloc(0), payload: smallLz, total: smallLzTotal };
  }
  let textAnalysis;
  const analyzeText = () => {
    if (!textAnalysis) {
      const matches = textWordMatches(input);
      textAnalysis = { matches, dictionary: wordDictionary(input, matches) };
    }
    return textAnalysis;
  };
  if (textLike && input.length >= 16 * 1024 && input.length <= 256 * 1024) {
    const wordPayload = wordDictionaryEncode(input, searchLimit, analyzeText());
    if (wordPayload) {
      const wordTotal = encodedSize(14, Buffer.alloc(0), wordPayload);
      if (wordTotal < best.total) best = { method: 14, params: Buffer.alloc(0), payload: wordPayload, total: wordTotal };
    }
  }
  const structuredText = input[0] === 123 || input[0] === 91;
  if (naturalText && input.length >= 16 * 1024 && input.length <= 2 * 1024 * 1024) {
    const packed = packedTextEncode(input, analyzeText(), best.total - encodedSize(34,Buffer.alloc(0),Buffer.alloc(0)));
    if (packed) {
      const total = encodedSize(34, packed.params, packed.payload);
      if (total < best.total) best = { method: 34, ...packed, total };
    }
  }
  if (textLike && !structuredText && input.length >= 16 * 1024 && input.length <= 2 * 1024 * 1024) {
    const tokenBlockSize = input.length >= 128 * 1024 && input.length <= 512 * 1024 ? 256 * 1024 : 128 * 1024;
    const tokenPayload = textTokenEncode(input, tokenBlockSize, analyzeText(), best.total-encodedSize(20,Buffer.alloc(0),Buffer.alloc(0)));
    if (tokenPayload) {
      const total = encodedSize(20, Buffer.alloc(0), tokenPayload);
      if (total < best.total) best = { method: 20, params: Buffer.alloc(0), payload: tokenPayload, total };
    }
  }
  if (textLike && input.length >= 128 && input.length < 16 * 1024) {
    const phrasePayload = phraseDictionaryEncode(input);
    if (phrasePayload) {
      const total = encodedSize(23, Buffer.alloc(0), phrasePayload);
      if (total < best.total) best = { method: 23, params: Buffer.alloc(0), payload: phrasePayload, total };
    }
    const adsPayload = adsTxtEncode(input);
    if (adsPayload) {
      const total = encodedSize(24, Buffer.alloc(0), adsPayload);
      if (total < best.total) best = { method: 24, params: Buffer.alloc(0), payload: adsPayload, total };
    }
  }
  // A separate context-sorting candidate helps diverse prose and structured
  // binary that don't have long exact LZ matches. Keep all previous winners.
  if (input.length >= 64 && input.length <= 2 * 1024 * 1024) {
    // Larger blocks retain more long-range context in prose and structured
    // text. Binary data keeps the smaller block size for local adaptation.
    const smallBlockKiB = [20,24,28,32,40].find(size => input.length <= size * 1024) || 40;
    const contextBlockSize = naturalText ? 512 * 1024 : input.length < 64 * 1024 ? smallBlockKiB * 1024 : 128 * 1024;
    if (bwtProbeLooksUseful(input, contextBlockSize, true)) {
      const contextPayload = contextBlocksEncode(input, contextBlockSize, true, best.total-encodedSize(13,Buffer.alloc(0),Buffer.alloc(0)));
      if (contextPayload) {
        const total = encodedSize(13, Buffer.alloc(0), contextPayload);
        if (total < best.total) best = { method: 13, params: Buffer.alloc(0), payload: contextPayload, total };
      }
    }
  }
  if (wordTransformId) {
    const transformed = numericTransform(input, wordTransformId);
    // Try only 128 KiB for speed
    const prefix = Buffer.from([wordTransformId]);
    const coded = contextBlocksEncode(transformed, naturalText ? 512 * 1024 : 128 * 1024, false, best.total-encodedSize(15,Buffer.alloc(0),prefix));
    if (coded) {
      const payload = Buffer.concat([prefix,coded]);
      const total = encodedSize(15, Buffer.alloc(0), payload);
      if (total < best.total) best = { method: 15, params: Buffer.alloc(0), payload, total };
    }
  }
  if (input.length >= 64 && input.length <= 16 * 1024) {
    for (const order of [2, 3]) {
      const params = Buffer.from([order]);
      const payload = ppmEncode(input, order, best.total - encodedSize(27, params, Buffer.alloc(0)));
      if (!payload) continue;
      const total = encodedSize(27, params, payload);
      if (total < best.total) best = { method: 27, params, payload, total };
    }
    for (const [smoothing, limit] of [[1,128], [2,128], [4,128], [2,12], [4,16]]) {
      const params = Buffer.from([smoothing, limit]);
      const budget = best.total - encodedSize(28, params, Buffer.alloc(0));
      const payload = contextEncode(input, smoothing, limit, budget);
      if (!payload) continue;
      const total = encodedSize(28, params, payload);
      if (total < best.total) best = { method: 28, params, payload, total };
    }
  }
  // Keep earlier candidates: a stronger model is useful only when its entire
  // archive (including parameters) beats the existing winner.
  if (allowSegments && input.length >= 64 && input.length <= 32 * 1024) {
    const params = Buffer.alloc(0);
    const payload = mixedContextEncode(input, best.total - encodedSize(30, params, Buffer.alloc(0)));
    if (payload) {
      const total = encodedSize(30, params, payload);
      if (total < best.total) best = { method: 30, params, payload, total };
    }
    const calibrated=calibratedContextEncode(input,best.total-encodedSize(36,params,Buffer.alloc(0)));
    if(calibrated){
      const total=encodedSize(36,params,calibrated);
      if(total<best.total)best={method:36,params,payload:calibrated,total};
    }
    const packed=naturalText?hexPack(input):null;
    if(packed){
      const parameters=Buffer.from(writeVarUint(packed.length));
      const payload=calibratedContextEncode(packed,best.total-encodedSize(37,parameters,Buffer.alloc(0)));
      if(payload){
        const total=encodedSize(37,parameters,payload);
        if(total<best.total)best={method:37,params:parameters,payload,total};
      }
    }
  }
  if (naturalText && input.length > 16 * 1024 && input.length <= 1024 * 1024 && best.total > input.length * 0.12) {
    // Prefixes can favor a different context order than the complete document.
    // Retain both orders here; skip them only after a strong existing result.
    for (const order of [4,5]) {
      const params = Buffer.from([order]);
      const payload = ppmHighEncode(input, order, best.total - encodedSize(29, params, Buffer.alloc(0)));
      if (!payload) continue;
      const total = encodedSize(29, params, payload);
      if (total < best.total) best = { method: 29, params, payload, total };
    }
  }
  if (allowSegments && input.length >= 4096 && input.length <= 1024 * 1024 && [0,8,9,26].includes(best.method)) {
    for (const wide of input.length > WINDOW_SIZE ? [false,true] : [false]) {
      const seed = wide ? wideSeed() : lzssEncode(input,24,WINDOW_SIZE);
      const parsed = wide ? wideParsed(seed) : costLzEncode(input,seed,false);
      if (!parsed) continue;
      const candidate = groupedLzEncode(input, parsed, wide);
      if (!candidate) continue;
      const total = encodedSize(26, candidate.params, candidate.payload);
      if (total < best.total) best = { method: 26, ...candidate, total };
    }
  }
  if(allowSegments && input.length>=4096 && input.length<=1024*1024 && best.total>=input.length*0.2 && !audio){
    considerRangeLz(wideSeed());
  }
  // Mixed files may contain text, noise and padding in separate regions. Only
  // run local encoders when full-file windows actually differ in entropy.
  if (allowSegments && input.length >= 128 * 1024 && input.length <= 1024 * 1024) {
    let minEntropy = 8, maxEntropy = 0;
    for (let start = 0; start < input.length; start += 32 * 1024) {
      const value = entropy(input.subarray(start, Math.min(input.length, start + 8192)));
      minEntropy = Math.min(minEntropy, value); maxEntropy = Math.max(maxEntropy, value);
    }
    if (maxEntropy - minEntropy > 2) {
      const parts = [];
      let size = encodedSize(31,Buffer.alloc(0),Buffer.alloc(0));
      for (let start = 0; start < input.length; start += 32 * 1024) {
        const chunk = compressInternal(input.subarray(start, Math.min(input.length, start + 32 * 1024)), false, false);
        size += writeVarUint(chunk.length).length + chunk.length;
        if (size >= best.total) break;
        parts.push(Buffer.from(writeVarUint(chunk.length)), chunk);
      }
      if (size < best.total) {
        const params = Buffer.alloc(0), payload = Buffer.concat(parts);
        const total = encodedSize(31, params, payload);
        if (total < best.total) best = { method: 31, params, payload, total };
      }
    }
  }
  // Compare representations after the original candidate search: a smaller
  // intermediate result must not alter its early-exit or model-selection gates.
  if(allowRepresentations && input.length>=4096 && input.length<=2*1024*1024){
    const lanes=splitHexLanes(input);
    if(lanes){
      const streams=[lanes.text,lanes.binary,lanes.map].map(bytes=>compressInternal(bytes,false,false,false));
      const params=Buffer.from([lanes.count,...streams.map(x=>x.length)].flatMap(writeVarUint));
      const payload=Buffer.concat(streams),total=encodedSize(38,params,payload);
      if(total<best.total)best={method:38,params,payload,total};
    }
  }
  if(allowRepresentations && input.length>=4096 && input.length<=1024*1024 && looksLikeCsv(input)){
    const table=splitDelimited(input);
    if(table){
      const payload=compressInternal(table.raw,false,false,false);
      const params=Buffer.from([table.rows,table.width,table.raw.length].flatMap(writeVarUint));
      const total=encodedSize(39,params,payload);
      if(total<best.total)best={method:39,params,payload,total};
    }
  }
  return createArchive(best.method, input, best.params, best.payload, checksum);
}

function readLegacyHeader(archive) {
  if (archive.length < LEGACY_HEADER_SIZE) fail('invalid_archive', 'Архив короче заголовка');
  if (!archive.subarray(0, 4).equals(MAGIC)) fail('invalid_archive', 'Неверная сигнатура архива');
  const version = archive.readUInt16LE(4);
  if (version !== LEGACY_VERSION) fail('unsupported_version', `Неподдерживаемая версия архива: ${version}`);
  const method = archive[6];
  if (![0, 1, 2, 3].includes(method)) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  if (archive.readUInt32LE(60) !== LEGACY_HEADER_SIZE) fail('invalid_archive', 'Некорректный размер заголовка');
  const originalSizeBig = archive.readBigUInt64LE(8);
  const payloadSizeBig = archive.readBigUInt64LE(16);
  if (originalSizeBig > BigInt(MAX_ORIGINAL_SIZE)) fail('invalid_archive', 'Заявленный размер распаковки слишком велик');
  const paramsSize = archive.readUInt32LE(56);
  if (paramsSize > 4096) fail('invalid_archive', 'Слишком большая таблица параметров');
  const totalExpected = BigInt(LEGACY_HEADER_SIZE) + BigInt(paramsSize) + payloadSizeBig;
  if (totalExpected !== BigInt(archive.length)) fail('invalid_archive', 'Размер архива не совпадает с заголовком');
  return {
    legacy: true,
    method,
    originalSize: Number(originalSizeBig),
    payloadSize: Number(payloadSizeBig),
    params: archive.subarray(LEGACY_HEADER_SIZE, LEGACY_HEADER_SIZE + paramsSize),
    payload: archive.subarray(LEGACY_HEADER_SIZE + paramsSize),
    checksum: archive.subarray(24, 56)
  };
}

function readHeader(archive) {
  if (archive.length >= 1 && archive[0] === EXTENDED_METHOD_MARKER) {
    return readExtendedHeader(archive);
  }
  if (archive.length >= 1 && archive[0] >= 0xf0) {
    return readV3Header(archive);
  }
  if (archive.length < 6) fail('invalid_archive', 'Архив короче заголовка');
  if (!archive.subarray(0, 4).equals(MAGIC)) fail('invalid_archive', 'Неверная сигнатура архива');
  const version = archive[4];
  if (version === LEGACY_VERSION && archive[5] === 0) return readLegacyHeader(archive);
  if (version === V2_VERSION) return readV2Header(archive);
  if (version === V3_VERSION) return readOldV3Header(archive);
  if (version !== VERSION) fail('unsupported_version', `Неподдерживаемая версия архива: ${version}`);
  const method = archive[5];
  if (![0, 1, 2, 3, 4, 5].includes(method)) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  if (archive.length < V3_HEADER_SIZE) fail('invalid_archive', 'Архив короче заголовка v3');
  const originalSize = archive.readUInt32LE(6);
  if (originalSize > MAX_ORIGINAL_SIZE) fail('invalid_archive', 'Заявленный размер распаковки слишком велик');
  let paramsSize = method === 5 ? 2 : 0;
  if ([1, 2, 3].includes(method)) {
    if (archive.length < V3_HEADER_SIZE + 6) fail('invalid_archive', 'Обрезана таблица Хаффмана');
    const symbolCount = archive.readUInt16LE(V3_HEADER_SIZE + 4);
    if (symbolCount > 256) fail('invalid_archive', 'Некорректная таблица Хаффмана');
    paramsSize = 6 + symbolCount * 2;
  }
  if (archive.length < V3_HEADER_SIZE + paramsSize) fail('invalid_archive', 'Архив короче параметров');
  const params = archive.subarray(V3_HEADER_SIZE, V3_HEADER_SIZE + paramsSize);
  const payload = archive.subarray(V3_HEADER_SIZE + paramsSize);
  return {
    legacy: false,
    method,
    originalSize,
    payloadSize: payload.length,
    params,
    payload,
    checksum: archive.subarray(10, 14)
  };
}

function readExtendedHeader(archive) {
  const state = { position: 1 };
  const method = readVarUint(archive, state);
  if (method < 16 || method > 255) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  const originalSize = readVarUint(archive, state);
  if (originalSize > MAX_ORIGINAL_SIZE || state.position + 4 > archive.length) fail('invalid_archive', 'Некорректный расширенный заголовок');
  const checksum = archive.subarray(state.position, state.position + 4);
  state.position += 4;
  const paramsSize = readVarUint(archive, state);
  if (paramsSize > archive.length - state.position) fail('invalid_archive', 'Обрезаны параметры расширенного метода');
  const params = archive.subarray(state.position, state.position + paramsSize);
  state.position += paramsSize;
  return { legacy: false, v2: false, compact: false, extended: true, method, originalSize, params, payload: archive.subarray(state.position), checksum };
}

function readV3Header(archive) {
  if (archive.length < 5) fail('invalid_archive', 'Обрезан компактный заголовок');
  const method = archive[0] - 0xf0;
  if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(method)) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  if (method === 0) {
    const originalSize = archive.length - 5;
    return { legacy: false, v2: false, compact: true, method, originalSize, params: Buffer.alloc(0), payload: archive.subarray(5), checksum: archive.subarray(1, 5) };
  }
  const state = { position: 1 };
  const originalSize = readVarUint(archive, state);
  if (originalSize > MAX_ORIGINAL_SIZE) fail('invalid_archive', 'Заявленный размер распаковки слишком велик');
  if (state.position + 4 > archive.length) fail('invalid_archive', 'Обрезана контрольная сумма');
  const checksum = archive.subarray(state.position, state.position + 4);
  state.position += 4;
  let params = Buffer.alloc(0);
  if (method === 11) {
    if (state.position >= archive.length) fail('invalid_archive', 'Обрезана компактная таблица');
    const innerMethod = archive[state.position];
    if (![1, 2, 3, 6].includes(innerMethod)) fail('invalid_archive', 'Некорректный метод таблицы');
    const offset = innerMethod === 6 ? 1 : 0;
    if (state.position + 7 + offset > archive.length) fail('invalid_archive', 'Обрезана компактная таблица');
    const symbols = archive.readUInt16LE(state.position + 5 + offset);
    const size = 7 + offset + symbols + Math.ceil(symbols / 2);
    if (!symbols || symbols > 256 || size > archive.length - state.position) fail('invalid_archive', 'Некорректный размер таблицы');
    params = archive.subarray(state.position, state.position + size);
    state.position += size;
  } else if (method === 5) {
    if (state.position + 2 > archive.length) fail('invalid_archive', 'Обрезан период повторения');
    params = archive.subarray(state.position, state.position + 2);
    state.position += 2;
  } else if ([1, 2, 3, 6].includes(method)) {
    if (state.position + 6 > archive.length) fail('invalid_archive', 'Обрезана таблица Хаффмана');
    const parameterOffset = method === 6 ? 1 : 0;
    if (method === 6 && state.position + 1 > archive.length) fail('invalid_archive', 'Обрезан идентификатор преобразования');
    const symbolsPosition = state.position + parameterOffset + 4;
    if (symbolsPosition + 2 > archive.length) fail('invalid_archive', 'Обрезана таблица Хаффмана');
    const symbols = archive.readUInt16LE(symbolsPosition);
    if (symbols > 256) fail('invalid_archive', 'Некорректная таблица Хаффмана');
    const size = parameterOffset + 6 + symbols * 2;
    if (state.position + size > archive.length) fail('invalid_archive', 'Обрезана таблица Хаффмана');
    params = archive.subarray(state.position, state.position + size);
    state.position += size;
  }
  return { legacy: false, v2: false, compact: true, method, originalSize, params, payload: archive.subarray(state.position), checksum };
}

function readOldV3Header(archive) {
  const method = archive[5];
  if (![0, 1, 2, 3, 4, 5].includes(method)) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  if (archive.length < V3_HEADER_SIZE) fail('invalid_archive', 'Архив короче заголовка v3');
  const originalSize = archive.readUInt32LE(6);
  if (originalSize > MAX_ORIGINAL_SIZE) fail('invalid_archive', 'Заявленный размер распаковки слишком велик');
  let paramsSize = method === 5 ? 2 : 0;
  if ([1, 2, 3].includes(method)) {
    if (archive.length < V3_HEADER_SIZE + 6) fail('invalid_archive', 'Обрезана таблица Хаффмана');
    const symbolCount = archive.readUInt16LE(V3_HEADER_SIZE + 4);
    if (symbolCount > 256) fail('invalid_archive', 'Некорректная таблица Хаффмана');
    paramsSize = 6 + symbolCount * 2;
  }
  if (archive.length < V3_HEADER_SIZE + paramsSize) fail('invalid_archive', 'Архив короче параметров');
  return { legacy: false, v2: false, compact: false, method, originalSize, params: archive.subarray(V3_HEADER_SIZE, V3_HEADER_SIZE + paramsSize), payload: archive.subarray(V3_HEADER_SIZE + paramsSize), checksum: archive.subarray(10, 14) };
}

function readV2Header(archive) {
  const method = archive[5];
  if (![0, 1, 2, 3].includes(method)) fail('unsupported_method', `Неподдерживаемый метод: ${method}`);
  if (method === 0) {
    if (archive.length < STORE_HEADER_SIZE) fail('invalid_archive', 'Архив короче заголовка store');
    const originalSize = archive.readUInt32LE(6);
    if (archive.length - STORE_HEADER_SIZE !== originalSize) fail('invalid_archive', 'Размер store-архива не совпадает');
    return { legacy: false, v2: true, method, originalSize, payloadSize: originalSize, params: Buffer.alloc(0), payload: archive.subarray(STORE_HEADER_SIZE), checksum: archive.subarray(10, 18) };
  }
  if (archive.length < HEADER_SIZE || archive[7] !== HEADER_SIZE) fail('invalid_archive', 'Некорректный заголовок v2');
  const originalSize = archive.readUInt32LE(8);
  const payloadSize = archive.readUInt32LE(12);
  const paramsSize = archive.readUInt16LE(16);
  if (paramsSize > 4096 || HEADER_SIZE + paramsSize + payloadSize !== archive.length) fail('invalid_archive', 'Размер архива v2 не совпадает');
  return { legacy: false, v2: true, method, originalSize, payloadSize, params: archive.subarray(HEADER_SIZE, HEADER_SIZE + paramsSize), payload: archive.subarray(HEADER_SIZE + paramsSize), checksum: archive.subarray(20, 28) };
}

function parseHuffman(header) {
  if (header.method === 6 && !header.v2 && !header.legacy) {
    if (header.params.length < 1) fail('invalid_archive', 'Отсутствует идентификатор преобразования');
    const transformId = header.params[0];
    if (![1, 2, 5, 6, 7].includes(transformId) && !recordStrideFromTransform(transformId)) fail('invalid_archive', 'Неизвестное преобразование данных');
    return { ...parseHuffman({ ...header, method: 1, params: header.params.subarray(1) }), transformId };
  }
  if (header.legacy) {
    if (header.params.length !== 260) fail('invalid_archive', 'Некорректный размер таблицы Хаффмана');
    return { decodedSize: header.params.readUInt32LE(0), lengths: header.params.subarray(4) };
  }
  if (header.params.length < 6) fail('invalid_archive', 'Некорректная таблица Хаффмана');
  const decodedSize = header.params.readUInt32LE(0);
  const symbolCount = header.params.readUInt16LE(4);
  if (symbolCount > 256 || header.params.length !== 6 + symbolCount * 2) {
    fail('invalid_archive', 'Некорректный список символов Хаффмана');
  }
  const lengths = new Uint8Array(256);
  for (let i = 0, position = 6; i < symbolCount; i++, position += 2) {
    const symbol = header.params[position];
    const length = header.params[position + 1];
    if (length === 0 || lengths[symbol]) fail('invalid_archive', 'Повторный символ в таблице Хаффмана');
    lengths[symbol] = length;
  }
  if (decodedSize > MAX_ORIGINAL_SIZE + Math.ceil(MAX_ORIGINAL_SIZE / 8) + 16) {
    fail('invalid_archive', 'Слишком большой промежуточный поток');
  }
  return { decodedSize, lengths };
}

export function decompress(archiveData) {
  const archive = Buffer.isBuffer(archiveData) ? archiveData : Buffer.from(archiveData);
  if (archive.length === 1 && archive[0] === 0) return Buffer.alloc(0);
  if (archive.length === 1 && archive[0] > 0 && archive[0] < 0xf0) return Buffer.from([archive[0]]);
  if (archive.length === 2 && archive[0] === COMPACT_ONE_BYTE_MARKER) return Buffer.from([archive[1]]);
  let header = readHeader(archive);
  if (header.method === 11) header = expandCompactHeader(header);
  let output;
  if (header.method === 0) {
    if (header.params.length !== 0 || header.payload.length !== header.originalSize) {
      fail('invalid_archive', 'Некорректные параметры режима хранения');
    }
    output = Buffer.from(header.payload);
  } else if (header.method === 4) {
    output = rleDecode(header.payload, header.originalSize);
  } else if (header.method === 5) {
    if (header.params.length !== 2) fail('invalid_archive', 'Некорректный период повторяющегося блока');
    const period = header.params.readUInt16LE(0);
    if (!period || header.payload.length !== period) fail('invalid_archive', 'Некорректный повторяющийся блок');
    output = Buffer.alloc(header.originalSize);
    for (let position = 0; position < output.length; position++) output[position] = header.payload[position % period];
  } else if (header.method === 8) {
    if (header.payload.length < 2 || header.payload[0] > 1) fail('invalid_archive', 'Некорректный режим окна токенного LZ');
    const maxDistance = header.payload[0] ? TOKEN_WINDOW_SIZE : WINDOW_SIZE;
    const state = { position: 1 };
    const paramsLength = readVarUint(header.payload, state);
    if (!paramsLength || paramsLength > header.payload.length - state.position) fail('invalid_archive', 'Некорректный размер таблиц токенного LZ');
    const params = header.payload.subarray(state.position, state.position + paramsLength);
    state.position += paramsLength;
    output = lzTokenHuffmanDecode(header.payload.subarray(state.position), params, header.originalSize, maxDistance);
  } else if (header.method === 7) {
    const state = { position: 0 };
    const stride = readVarUint(header.payload, state);
    if (stride === RECORD_TRANSPOSE_MARKER) {
      const transposeStride = readVarUint(header.payload, state);
      const phase = readVarUint(header.payload, state);
      if (transposeStride < 2 || transposeStride > 4096 || phase >= transposeStride) fail('invalid_archive', 'Некорректные параметры транспонирования записей');
      output = untransposeBytes(contextBlocksDecode(header.payload.subarray(state.position), header.originalSize), transposeStride, phase);
    } else {
      if (!RECORD_STRIDES.includes(stride)) fail('invalid_archive', 'Некорректный шаг бинарных записей');
      output = restoreDeltaStride(contextBlocksDecode(header.payload.subarray(state.position), header.originalSize), stride);
    }
  } else if (header.method === 9) {
    output = lzssDecode(header.payload, header.originalSize);
  } else if (header.method === 10) {
    output = mixedRleDecode(header.payload, header.originalSize);
  } else if (header.method === 12) {
    output = smallLzDecode(header.payload, header.originalSize);
  } else if (header.method === 14) {
    output = wordDictionaryDecode(header.payload, header.originalSize);
  } else if (header.method === 13) {
    output = contextBlocksDecode(header.payload, header.originalSize);
  } else if (header.method === 15) {
    const id = header.payload[0];
    if (![8, 9, 10, 11].includes(id) && !recordStrideFromTransform(id)) fail('invalid_archive', 'Неизвестный числовой фильтр');
    output = numericTransform(contextBlocksDecode(header.payload.subarray(1), header.originalSize), id, true);
  } else if (header.method === 16) {
    const huffman = parseHuffman(header);
    const lzStream = decodeHuffman(header.payload, huffman.lengths, huffman.decodedSize);
    output = undeltaPCM16(lzssDecode(lzStream, header.originalSize));
  } else if (header.method === 18) {
    if (header.params.length !== 1 || ![2, 3].includes(header.params[0])) fail('invalid_archive', 'Некорректный порядок PCM-предиктора');
    output = predictPCM16(contextBlocksDecode(header.payload, header.originalSize), header.params[0], true);
  } else if (header.method === 19) {
    output = csvColumnInverse(header.payload, header.originalSize, header.params);
  } else if (header.method === 20) {
    output = textTokenDecode(header.payload, header.originalSize);
  } else if (header.method === 21) {
    output = jsonTableDecode(header.payload, header.originalSize);
  } else if (header.method === 22) {
    output = csvTypedInverse(header.payload, header.originalSize, header.params);
  } else if (header.method === 23) {
    output = phraseDictionaryDecode(header.payload, header.originalSize);
  } else if (header.method === 24) {
    output = adsTxtDecode(header.payload, header.originalSize);
  } else if (header.method === 26) {
    output = groupedLzDecode(header.payload, header.params, header.originalSize);
  } else if (header.method === 27) {
    if (header.params.length !== 1 || ![2, 3].includes(header.params[0]) || header.originalSize > 16 * 1024) fail('invalid_archive', 'Некорректные параметры PPM');
    try { output = ppmDecode(header.payload, header.originalSize, header.params[0]); }
    catch { fail('invalid_archive', 'Некорректный поток PPM'); }
  } else if (header.method === 28) {
    if (header.params.length !== 2 || ![1, 2, 4].includes(header.params[0]) || ![12,16,128].includes(header.params[1]) || header.originalSize > 16 * 1024) fail('invalid_archive', 'Некорректные параметры контекстной модели');
    try { output = contextDecode(header.payload, header.originalSize, header.params[0], header.params[1]); }
    catch { fail('invalid_archive', 'Некорректный контекстный поток'); }
  } else if (header.method === 29) {
    if (header.params.length !== 1 || ![4,5].includes(header.params[0]) || header.originalSize > 1024 * 1024) fail('invalid_archive', 'Некорректные параметры PPM');
    try { output = ppmHighDecode(header.payload, header.originalSize, header.params[0]); }
    catch { fail('invalid_archive', 'Некорректный поток PPM'); }
  } else if (header.method === 30) {
    if (header.params.length || header.originalSize > 32 * 1024) fail('invalid_archive', 'Некорректные параметры модели');
    try { output = mixedContextDecode(header.payload, header.originalSize); }
    catch { fail('invalid_archive', 'Некорректный контекстный поток'); }
  } else if (header.method === 31) {
    if (header.params.length || header.originalSize < 128 * 1024 || header.originalSize > 1024 * 1024) fail('invalid_archive', 'Некорректные параметры блочного архива');
    output = Buffer.alloc(header.originalSize);
    const state = { position: 0 };
    for (let start = 0; start < output.length; start += 32 * 1024) {
      const size = readVarUint(header.payload, state);
      if (!size || size > header.payload.length - state.position) fail('invalid_archive', 'Обрезанный блочный архив');
      const bytes = header.payload.subarray(state.position, state.position + size);
      state.position += size;
      const expected = Math.min(32 * 1024, output.length - start);
      if (size > 2) {
        const inner = readHeader(bytes);
        if ([25,31].includes(inner.method) || inner.originalSize !== expected) fail('invalid_archive', 'Некорректный вложенный блок');
      }
      const restored = decompress(bytes);
      if (restored.length !== expected) fail('invalid_archive', 'Некорректный размер вложенного блока');
      restored.copy(output, start);
    }
    if (state.position !== header.payload.length) fail('invalid_archive', 'Лишние данные блочного архива');
  } else if (header.method === 39) {
    if(header.originalSize>1024*1024)fail('invalid_archive','Слишком большая таблица');
    const state={position:0},rows=readVarUint(header.params,state),width=readVarUint(header.params,state),size=readVarUint(header.params,state);
    if(state.position!==header.params.length||size>header.originalSize*2||!header.payload.length)fail('invalid_archive','Некорректный размер таблицы');
    if(header.payload.length>2){const inner=readHeader(header.payload);if([25,31,38,39].includes(inner.method)||inner.originalSize!==size)fail('invalid_archive','Некорректная вложенная таблица');}
    try{output=joinDelimited(decompress(header.payload),rows,width,header.originalSize);}
    catch{fail('invalid_archive','Некорректный поток таблицы');}
  } else if(header.method===41){
    if(header.originalSize>2*1024*1024)fail('invalid_archive','Слишком большой поток повторяющегося префикса');
    const state={position:0},period=readVarUint(header.params,state),repetitions=readVarUint(header.params,state),remainder=readVarUint(header.params,state),packedSize=readVarUint(header.params,state);
    if(state.position!==header.params.length||period<32||period>2048||repetitions<8||period*repetitions>header.originalSize||remainder>=period||packedSize<period+remainder||repetitions*period+packedSize-period!==header.originalSize)fail('invalid_archive','Некорректные параметры повторяющегося префикса');
    if(header.payload.length>2){const nested=readHeader(header.payload);if([25,31,38,39,41].includes(nested.method)||nested.originalSize!==packedSize)fail('invalid_archive','Рекурсивный поток префикса');}
    const packed=decompress(header.payload);
    if(packed.length!==packedSize)fail('invalid_archive','Размер повторяющегося шаблона не совпадает');
    const pattern=packed.subarray(0,period);
    output=Buffer.allocUnsafe(header.originalSize);let written=0;
    for(let n=0;n<repetitions;n++){pattern.copy(output,written);written+=period;}
    packed.copy(output,written,period);
  } else if (header.method === 38) {
    if(header.originalSize>2*1024*1024)fail('invalid_archive','Слишком большой hex-поток');
    const state={position:0},count=readVarUint(header.params,state),streams=[];
    if(!count||count>header.originalSize/32)fail('invalid_archive','Некорректное число hex-полос');
    let position=0;
    for(let n=0;n<3;n++){
      const length=readVarUint(header.params,state);
      if(!length||length>header.payload.length-position)fail('invalid_archive','Обрезанные hex-полосы');
      const bytes=header.payload.subarray(position,position+length);
      if(bytes.length>2){const inner=readHeader(bytes);if([25,31,38,39].includes(inner.method)||inner.originalSize>header.originalSize*2)fail('invalid_archive','Некорректные вложенные hex-полосы');}
      streams.push(decompress(bytes));position+=length;
    }
    if(state.position!==header.params.length||position!==header.payload.length)fail('invalid_archive','Лишние hex-данные');
    try{output=joinHexLanes(streams[0],streams[1],streams[2],count,header.originalSize);}
    catch{fail('invalid_archive','Некорректная карта hex-полос');}
  } else if (header.method === 35) {
    if(header.originalSize>1024*1024||header.params.length!==1||header.params[0]>1)fail('invalid_archive','Некорректные параметры арифметического LZ');
    try{output=lzRangeDecode(header.payload,header.originalSize,header.params[0]);}
    catch{fail('invalid_archive','Некорректный поток арифметического LZ');}
  } else if (header.method === 36 || header.method === 37) {
    if(header.originalSize>32*1024)fail('invalid_archive','Слишком большой контекстный поток');
    try{
      if(header.method===36){
        if(header.params.length)throw new Error('Invalid parameters');
        output=calibratedContextDecode(header.payload,header.originalSize);
      }else{
        const state={position:0},size=readVarUint(header.params,state);
        if(state.position!==header.params.length||size>=header.originalSize)throw new Error('Invalid packed size');
        output=hexUnpack(calibratedContextDecode(header.payload,size),header.originalSize);
      }
    }catch{fail('invalid_archive','Некорректный калиброванный поток');}
  } else if (header.method === 34) {
    if (header.originalSize > 2 * 1024 * 1024) fail('invalid_archive', 'Слишком большой словарный текст');
    output = packedTextDecode(header.payload, header.params, header.originalSize);
  } else if (header.method === 32) {
    const state = { position: 2 }, channels = header.params[0], width = header.params[1];
    if (header.params.length < 5 || channels < 1 || channels > 8 || ![8,16,24,32].includes(width) || header.originalSize > 2 * 1024 * 1024) fail('invalid_archive', 'Некорректные параметры PCM');
    const offset = readVarUint(header.params, state), frames = readVarUint(header.params, state), suffix = readVarUint(header.params, state);
    const sampleBytes = frames * channels * width / 8;
    if (state.position !== header.params.length || !frames || offset + sampleBytes + suffix !== header.originalSize || offset + suffix >= header.payload.length) fail('invalid_archive', 'Некорректная карта PCM');
    output = Buffer.alloc(header.originalSize);
    header.payload.copy(output, 0, 0, offset);
    header.payload.copy(output, offset + sampleBytes, offset, offset + suffix);
    try { pcmRiceDecode(header.payload.subarray(offset + suffix), output, { channels, width, offset }, frames); }
    catch { fail('invalid_archive', 'Некорректный поток PCM'); }
  } else if (header.method === 33) {
    const state = { position: 0 }, id = readVarUint(header.params, state);
    if (state.position >= header.params.length || header.originalSize > 2 * 1024 * 1024) fail('invalid_archive', 'Некорректные параметры преобразования LZ');
    const transformed = groupedLzDecode(header.payload, header.params.subarray(state.position), header.originalSize);
    output = id === 0 ? deltaDecode(transformed) : reverseTransform(transformed, id);
  } else if (header.method === 25) {
    if (header.params.length < 2) fail('invalid_archive', 'Некорректные параметры PDF ASCII85');
    const state = { position: 0 };
    const mapLength = readVarUint(header.params, state);
    if (mapLength > header.params.length - state.position) fail('invalid_archive', 'Обрезанные параметры PDF ASCII85');
    const map = header.params.subarray(state.position, state.position + mapLength);
    state.position += mapLength;
    const archiveLength = readVarUint(header.params, state);
    if (archiveLength !== header.payload.length || state.position !== header.params.length) fail('invalid_archive', 'Некорректный вложенный PDF архив');
    const inner = readHeader(header.payload);
    if (inner.method === 25 || inner.originalSize >= header.originalSize) fail('invalid_archive', 'Некорректный вложенный PDF архив');
    const transformed = decompress(header.payload);
    output = pdfAscii85Restore(transformed, map, header.originalSize);
  } else if (header.method === 2) {
    const huffman = parseHuffman(header);
    if (huffman.decodedSize !== header.originalSize) fail('invalid_archive', 'Размер Хаффмана не совпадает с исходным');
    output = decodeHuffman(header.payload, huffman.lengths, huffman.decodedSize);
  } else {
    const huffman = parseHuffman(header);
    const lzStream = decodeHuffman(header.payload, huffman.lengths, huffman.decodedSize);
    output = lzssDecode(lzStream, header.originalSize);
    if (header.method === 3) {
      let previous = 0;
      for (let i = 0; i < output.length; i++) {
        output[i] = (output[i] + previous) & 0xff;
        previous = output[i];
      }
    } else if (header.method === 6) {
      output = reverseTransform(output, huffman.transformId);
    }
  }
  const actualChecksum = sha256(output).subarray(0, header.legacy ? 32 : header.v2 ? 8 : 4);
  if (!timingSafeEqual(actualChecksum, header.checksum)) fail('checksum_mismatch', 'Контрольная сумма распакованных данных не совпадает');
  return output;
}

export const formatInfo = {
  magic: 'SARC',
  version: VERSION,
  headerSize: 5,
  storeHeaderSize: 5,
  methods: {0:'store',1:'lzss+huffman',2:'huffman',3:'delta+lzss+huffman',4:'rle',5:'repeat',6:'transform+lzss+huffman',7:'record-context+bwt',8:'lz-token+huffman',9:'lzss',10:'mixed-rle',11:'compact-huffman',12:'small-lz',13:'bwt+mtf+huffman',14:'word-dictionary',15:'word-delta+bwt',16:'pcm16-delta+lzss+huffman',18:'pcm16-predictor+bwt',19:'csv-columns+bwt',20:'text-tokens+bwt',21:'json-table+bwt',22:'csv-typed-columns+bwt',23:'phrase-dictionary+bwt',24:'ads-txt+bwt',25:'pdf-ascii85+inner',26:'grouped-lz+huffman',27:'ppm',28:'byte-context',29:'ppm-high',30:'mixed-context',31:'segmented',32:'pcm-predictor+rice',33:'transform+grouped-lz',34:'packed-text+bwt',35:'lz+arithmetic',36:'calibrated-context',37:'hex+calibrated-context',38:'hex-lanes+inner',39:'delimited-lanes+inner',41:'periodic-prefix+inner'}
};

export const _testInternals = { packedTextEncode, csvColumnTransform, mtfStreams, costLzEncode, groupedLzEncode, groupedLzDecode, lzssEncode, lzssDecode, smallLzEncode, smallLzDecode, wordDictionaryEncode, textTokenEncode, phraseDictionaryEncode, adsTxtEncode, csvTypedTransform, bwtEncode, bwtDecode, mtfRunsEncode, mtfRunsDecode, mtfBinaryEncode, mtfBinaryDecode, arithmeticEncode, arithmeticDecode, contextBlocksEncode, contextBlocksDecode, numericTransform, transposeBytes, untransposeBytes, chooseTransposeParameters, buildHuffman, decodeHuffman, lzTokenHuffmanEncode, lzTokenHuffmanDecode, chooseRecordStride, pdfAscii85Transform, pdfAscii85Restore };
