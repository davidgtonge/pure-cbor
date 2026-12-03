import { writable } from './binary.js';
import { argumentSize, writeArgument, writeUint32, Info, MajorBits } from './header.js';
import { fail } from './error.js';

// bigint <-> CBOR: within the 64-bit argument range as major type 0/1
// integers (the same wire form as numbers); beyond it as RFC 8949 bignums,
// tag 2 (positive) or tag 3 (negative), whose content is the big-endian
// magnitude as a byte string.

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const TWO_POW_64 = 1n << 64n;
const MASK_32 = 0xffffffffn;
const POSITIVE_BIGNUM_HEADER = MajorBits.Tag | 2;
const NEGATIVE_BIGNUM_HEADER = MajorBits.Tag | 3;

/** CBOR's argument for a bigint: n for n >= 0, -1 - n for negatives. */
const argumentOf = (value: bigint): bigint => (value < 0n ? -1n - value : value);

// A bignum's bytes and a bigint meet in hex text, which BigInt() parses and
// toString(16) writes natively, both in linear time. Hex is converted to and
// from bytes a digit at a time through tables: building it with a call per
// byte (toString, padStart, parseInt) cost about 190 ns a byte, so a 4 MiB
// bignum took 0.8 s to decode.

/** ASCII codes of the hex digits, by value. */
const HEX_CODES = Uint8Array.from('0123456789abcdef', digit => digit.charCodeAt(0));
/** The two hex digits of each byte value, for short bignums. */
const HEX_PAIRS = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
/** Past this many bytes, hex text is built as ASCII bytes and decoded at once. */
const SHORT_BIGNUM = 64;
const asciiDecoder = new TextDecoder();

/** Bytes as lowercase hex text, two digits each. */
function hexOf(bytes: Uint8Array): string {
  if (bytes.length <= SHORT_BIGNUM) {
    let hex = '';
    for (let index = 0; index < bytes.length; index++) hex += HEX_PAIRS[bytes[index]];
    return hex;
  }
  const ascii = new Uint8Array(2 * bytes.length);
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    ascii[2 * index] = HEX_CODES[byte >>> 4];
    ascii[2 * index + 1] = HEX_CODES[byte & 15];
  }
  return asciiDecoder.decode(ascii);
}

/** The value of a lowercase hex digit from its character code. */
const digitValue = (code: number): number => (code <= 0x39 ? code - 0x30 : code - 0x57);

/** The big-endian bytes of a magnitude, with no leading zero byte. */
function magnitudeBytes(magnitude: bigint): Uint8Array {
  const hex = magnitude.toString(16);
  const odd = hex.length & 1; // an odd digit count starts with a lone digit
  const bytes = new Uint8Array((hex.length + odd) >>> 1);
  if (odd) bytes[0] = digitValue(hex.charCodeAt(0));
  for (let index = odd, digit = odd; index < bytes.length; index++, digit += 2) {
    bytes[index] = (digitValue(hex.charCodeAt(digit)) << 4) | digitValue(hex.charCodeAt(digit + 1));
  }
  return bytes;
}

/** Bytes of a bignum's content, without building them. */
const magnitudeLength = (magnitude: bigint): number => (magnitude.toString(16).length + 1) >>> 1;

/** Beyond the 64-bit argument range: written as a tag 2 or 3 bignum. */
export function isBignum(value: bigint): boolean {
  return argumentOf(value) >= TWO_POW_64;
}

export function size(value: bigint): number {
  const argument = argumentOf(value);
  if (argument <= MAX_SAFE) return argumentSize(Number(argument));
  if (argument < TWO_POW_64) return 9;
  const byteLength = magnitudeLength(argument);
  return 1 + argumentSize(byteLength) + byteLength;
}

export function write(bytes: Uint8Array, offset: number, value: bigint): number {
  const negative = value < 0n;
  const argument = argumentOf(value);
  const majorBits = negative ? MajorBits.Negative : MajorBits.Unsigned;
  if (argument <= MAX_SAFE) {
    writable(bytes, offset, argumentSize(Number(argument)));
    return writeArgument(bytes, offset, majorBits, Number(argument));
  }
  if (argument < TWO_POW_64) {
    writable(bytes, offset, 9);
    bytes[offset] = majorBits | Info.EightBytes;
    writeUint32(bytes, offset + 1, Number(argument >> 32n));
    writeUint32(bytes, offset + 5, Number(argument & MASK_32));
    return offset + 9;
  }
  const magnitude = magnitudeBytes(argument);
  writable(bytes, offset, 1 + argumentSize(magnitude.length) + magnitude.length);
  bytes[offset] = negative ? NEGATIVE_BIGNUM_HEADER : POSITIVE_BIGNUM_HEADER;
  const payloadStart = writeArgument(bytes, offset + 1, MajorBits.Bytes, magnitude.length);
  bytes.set(magnitude, payloadStart);
  return payloadStart + magnitude.length;
}

/** Tag 2/3 content (a byte string) to the integer it stands for, decoded as
 * a plain integer would be: a number when safe, otherwise a bigint. A bignum
 * equals the integer of the same value (RFC 8949 §3.4.3), so `c2 41 01` is the
 * number 1, and as a map key it is the same key as `01`. */
export function fromBignum(content: unknown, negative: boolean, offset: number): number | bigint {
  if (!(content instanceof Uint8Array)) fail('invalid-tag-content', offset, 'Bignum content must be a byte string');
  const magnitude = content.length === 0 ? 0n : BigInt(`0x${hexOf(content)}`);
  const value = negative ? -1n - magnitude : magnitude;
  return value >= -MAX_SAFE && value <= MAX_SAFE ? Number(value) : value;
}
