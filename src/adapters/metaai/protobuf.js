// A minimal protobuf reader and writer: only what the Meta AI gateway protocol needs.
// (Ported from the Meta AI proxy.) Field numbers come from captured traffic, not from a schema.

const VARINT_CONTINUE_BIT = 0x80;
const VARINT_PAYLOAD_MASK = 0x7f;
const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_FIXED32 = 5;
const WIRE_TYPE_MASK = 7n;
const FIXED32_BYTES = 4;
const FIXED64_BYTES = 8;

export function encodeVarint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | VARINT_CONTINUE_BIT);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

const encodeTag = (field, wireType) => encodeVarint((field << 3) | wireType);

export const fieldVarint = (field, value) => Buffer.concat([encodeTag(field, WIRE_VARINT), encodeVarint(value)]);

export function fieldBytes(field, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return Buffer.concat([encodeTag(field, WIRE_LENGTH_DELIMITED), encodeVarint(body.length), body]);
}

export function fieldFloat(field, value) {
  const body = Buffer.alloc(FIXED32_BYTES);
  body.writeFloatLE(value);
  return Buffer.concat([encodeTag(field, WIRE_FIXED32), body]);
}

function readVarint(buffer, startPos) {
  let result = 0n;
  let shift = 0n;
  let pos = startPos;
  for (;;) {
    if (pos >= buffer.length) throw new Error('truncated varint');
    const byte = buffer[pos];
    pos += 1;
    result |= BigInt(byte & VARINT_PAYLOAD_MASK) << shift;
    if ((byte & VARINT_CONTINUE_BIT) === 0) return [result, pos];
    shift += 7n;
  }
}

/** Reads every top-level field of a message as { field, wireType, value }. Throws on malformed input. */
export function readFields(buffer) {
  const fields = [];
  let pos = 0;
  while (pos < buffer.length) {
    let key;
    [key, pos] = readVarint(buffer, pos);
    const field = Number(key >> 3n);
    const wireType = Number(key & WIRE_TYPE_MASK);
    if (wireType === WIRE_VARINT) {
      let value;
      [value, pos] = readVarint(buffer, pos);
      fields.push({ field, wireType, value });
    } else if (wireType === WIRE_LENGTH_DELIMITED) {
      let length;
      [length, pos] = readVarint(buffer, pos);
      const end = pos + Number(length);
      if (end > buffer.length) throw new Error('truncated length-delimited field');
      fields.push({ field, wireType, value: buffer.subarray(pos, end) });
      pos = end;
    } else if (wireType === WIRE_FIXED32 || wireType === WIRE_FIXED64) {
      const size = wireType === WIRE_FIXED32 ? FIXED32_BYTES : FIXED64_BYTES;
      if (pos + size > buffer.length) throw new Error('truncated fixed-width field');
      fields.push({ field, wireType, value: buffer.subarray(pos, pos + size) });
      pos += size;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

export const firstField = (fields, number, wireType) =>
  fields.find((candidate) => candidate.field === number && (wireType === undefined || candidate.wireType === wireType));
