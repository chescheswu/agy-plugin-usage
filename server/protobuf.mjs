// Zero-dependency Protobuf wire-format reader for AGY conversation SQLite blobs.

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

export const KNOWN_ENUM_NAMES = new Map([
  [1532, 'gemini-4-neon-high'],
  [1533, 'gemini-4-neon-medium'],
  [1535, 'gemini-4-neon'],
  [1526, 'gemini-4-hydrogen-medium'],
  [1530, 'gemini-4-hydrogen-tiered-high'],
  [1404, 'claude-sonnet-5-5-medium'],
]);

const GEMINI_ENUMS = new Set([1526, 1530, 1532, 1533, 1535]);
const CLAUDE_GPT_ENUMS = new Set([1404]);

/**
 * Decode an unsigned varint as BigInt so 64-bit sentinel values
 * (e.g. 18446744073709551615) never overflow JS safe integers.
 */
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return [result, pos];
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error('Malformed varint');
    }
  }
  throw new Error('Truncated varint');
}

function toSafeInt(bigVal) {
  if (bigVal < 0n || bigVal > BigInt(Number.MAX_SAFE_INTEGER)) {
    return 0;
  }
  return Number(bigVal);
}

/**
 * Iterate top-level protobuf fields in a Uint8Array.
 * Stops cleanly if encountering truncated/unexpected wire types.
 */
export function iterFields(buf) {
  const fields = [];
  if (!buf || buf.length === 0) return fields;
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    try {
      [tag, pos] = readVarint(buf, pos);
    } catch {
      break;
    }
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn <= 0) break;

    if (wt === 0) {
      try {
        const [val, nextPos] = readVarint(buf, pos);
        pos = nextPos;
        fields.push({ fn, wt, val });
      } catch {
        break;
      }
    } else if (wt === 1) {
      if (pos + 8 > buf.length) break;
      fields.push({ fn, wt, val: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wt === 2) {
      let lenBig;
      try {
        [lenBig, pos] = readVarint(buf, pos);
      } catch {
        break;
      }
      const len = toSafeInt(lenBig);
      if (pos + len > buf.length) break;
      fields.push({ fn, wt, val: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wt === 5) {
      if (pos + 4 > buf.length) break;
      fields.push({ fn, wt, val: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function parseDurationMs(buf) {
  let secs = 0;
  let nanos = 0;
  for (const { fn, wt, val } of iterFields(buf)) {
    if (fn === 1 && wt === 0) secs = toSafeInt(val);
    else if (fn === 2 && wt === 0) nanos = toSafeInt(val);
  }
  return secs * 1000 + Math.round(nanos / 1e6);
}

function parseTimestampMs(buf) {
  let secs = 0;
  let nanos = 0;
  for (const { fn, wt, val } of iterFields(buf)) {
    if (fn === 1 && wt === 0) secs = toSafeInt(val);
    else if (fn === 2 && wt === 0) nanos = toSafeInt(val);
  }
  if (secs <= 0) return 0;
  return secs * 1000 + Math.floor(nanos / 1e6);
}

export function parseGenMetadata(buf) {
  let turnId = '';
  let modelEnum = null;
  let modelNameF3 = '';
  let modelNameF19 = '';
  let uncached = 0;
  let cached = 0;
  let output = 0;
  let thinking = 0;
  let response = 0;
  let latencyMs = 0;

  for (const { fn, wt, val } of iterFields(buf)) {
    if (fn === 4 && wt === 2) {
      turnId = TEXT_DECODER.decode(val);
    } else if (fn === 3 && wt === 2) {
      for (const sf of iterFields(val)) {
        if (sf.fn === 1 && sf.wt === 0) modelEnum = toSafeInt(sf.val);
        else if (sf.fn === 28 && sf.wt === 2) modelNameF3 = TEXT_DECODER.decode(sf.val);
      }
    } else if (fn === 1 && wt === 2) {
      for (const sf of iterFields(val)) {
        if (sf.fn === 19 && sf.wt === 2) {
          modelNameF19 = TEXT_DECODER.decode(sf.val);
        } else if (sf.fn === 4 && sf.wt === 2) {
          for (const uf of iterFields(sf.val)) {
            if (uf.fn === 1 && uf.wt === 0 && modelEnum === null) modelEnum = toSafeInt(uf.val);
            else if (uf.fn === 2 && uf.wt === 0) uncached = toSafeInt(uf.val);
            else if (uf.fn === 3 && uf.wt === 0) output = toSafeInt(uf.val);
            else if (uf.fn === 5 && uf.wt === 0) cached = toSafeInt(uf.val);
            else if (uf.fn === 9 && uf.wt === 0) thinking = toSafeInt(uf.val);
            else if (uf.fn === 10 && uf.wt === 0) response = toSafeInt(uf.val);
          }
        } else if ((sf.fn === 11 || sf.fn === 12) && sf.wt === 2) {
          latencyMs += parseDurationMs(sf.val);
        }
      }
    }
  }

  return {
    turnId,
    modelEnum,
    modelNameF3,
    modelNameF19,
    uncached,
    cached,
    output,
    thinking,
    response,
    latencyMs,
  };
}

export function parseStepMetadata(buf) {
  let turnId = '';
  let timestampMs = 0;
  for (const { fn, wt, val } of iterFields(buf)) {
    if (fn === 1 && wt === 2) {
      timestampMs = parseTimestampMs(val);
    } else if (fn === 12 && wt === 2) {
      turnId = TEXT_DECODER.decode(val);
    }
  }
  return { turnId, timestampMs };
}

export function resolveModelName(modelNameF3, modelNameF19, modelEnum, dynamicEnumMap) {
  if (modelNameF3) return modelNameF3;
  if (modelEnum !== null) {
    const dyn = dynamicEnumMap?.get(modelEnum);
    if (dyn) return dyn;
    const known = KNOWN_ENUM_NAMES.get(modelEnum);
    if (known) return known;
  }
  if (modelNameF19) return modelNameF19;
  if (modelEnum !== null) return `model-${modelEnum}`;
  return 'unknown';
}

export function classifyPool(modelName, modelEnum) {
  const m = (modelName || '').toLowerCase();
  if (m.includes('gemini') || (modelEnum !== null && GEMINI_ENUMS.has(modelEnum))) {
    return 'gemini';
  }
  if (
    /(claude|gpt|\bo[134]\b|sonnet|opus|haiku)/i.test(m) ||
    (modelEnum !== null && CLAUDE_GPT_ENUMS.has(modelEnum))
  ) {
    return 'claude_gpt';
  }
  return 'other';
}
