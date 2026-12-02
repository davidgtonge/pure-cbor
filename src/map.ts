import { readable } from './binary.js';
import { argumentEnd, argumentSize, readArgumentValue, writeArgument, Info, Major, MajorBits, Token } from './header.js';
import * as NumberCodec from './number.js';
import * as StringCodec from './string.js';
import * as Simple from './simple.js';
import * as TypedArrayCodec from './typed-array.js';
import * as KeyCache from './keys.js';
import { createKeyIdentities, identityOf } from './key-identity.js';
import type { KeyIdentities } from './key-identity.js';
import { fail } from './error.js';
import { checkDepth, enterContainer, leaveContainer } from './state.js';
import type { DecodeState, ReadValue } from './state.js';
import { createWriter, ensure, roomFor } from './writer.js';
import type { MeasureValue, Writer, WriteValue } from './writer.js';
import type { Value, ValueObject } from './types.js';

// CBOR maps <-> plain objects (text keys) and Map (any keys).

/** entryCount of an indefinite-length map: entries until a break. */
const UNTIL_BREAK = -1;

/** Plain objects only: prototype Object.prototype or null. Dates, Maps, class
 * instances and boxed primitives are rejected rather than silently flattened. */
export function isPlainObject(value: unknown): value is ValueObject {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** True if Object.prototype has gained enumerable properties (prototype
 * pollution), which `for...in` would otherwise report as the object's own. */
function objectPrototypeHasEnumerableKeys(): boolean {
  for (const _ in Object.prototype) return true;
  return false;
}

/** Own enumerable string keys in Object.keys order; undefined values omitted.
 *
 * Enumeration: `for...in` reads properties through V8's enum cache with no
 * array allocations, ~3x faster than Object.keys + Object.values. For plain
 * objects it can only add inherited keys if Object.prototype itself has been
 * given enumerable properties, so the own-property check runs only then. */
export function measureObject(object: ValueObject, upper: boolean, depth: number, measureValue: MeasureValue, shortestFloats: boolean): number {
  const checkOwn = objectPrototypeHasEnumerableKeys();
  let entryCount = 0;
  let total = 0;
  for (const key in object) {
    if (checkOwn && !Object.hasOwn(object, key)) continue;
    const value = object[key];
    if (value === undefined) continue;
    entryCount++;
    total += (upper ? StringCodec.maxSize(key) : StringCodec.size(key)) + measureValue(value, upper, depth, shortestFloats);
  }
  total += argumentSize(entryCount);
  if (!Number.isSafeInteger(total)) fail('invalid-length', 0, 'Encoded map size exceeds safe integer range');
  return total;
}

/** One pass with a local cursor. The entry count is only known at the end, so
 * a 1-byte header (fewer than 24 entries, the common case) is reserved and
 * filled in last; larger maps shift their entries right to fit the wider
 * header, which keeps the preferred (smallest) encoding. */
export function writeObject(writer: Writer, object: ValueObject, depth: number, writeValue: WriteValue): void {
  const checkOwn = objectPrototypeHasEnumerableKeys();
  const headerOffset = writer.position;
  const loneSurrogatesBefore = StringCodec.loneSurrogates;
  roomFor(writer, headerOffset, 1);
  let position = headerOffset + 1;
  let entryCount = 0;
  for (const key in object) {
    if (checkOwn && !Object.hasOwn(object, key)) continue;
    const value = object[key];
    if (value === undefined) continue;
    entryCount++;
    position = writeKey(writer, position, key);
    // Scalar values inline, as in the array writer (see the note there).
    if (typeof value === 'number') {
      position = NumberCodec.write(roomFor(writer, position, 9), position, value);
    } else if (typeof value === 'string') {
      position = StringCodec.write(roomFor(writer, position, StringCodec.maxSize(value)), position, value);
    } else if (Simple.isSimple(value)) {
      roomFor(writer, position, 1)[position++] = Simple.tokenOf(value);
    } else {
      writer.position = position;
      writeValue(writer, value, depth);
      position = writer.position;
    }
  }
  const extraHeaderBytes = argumentSize(entryCount) - 1;
  const bytes = roomFor(writer, position, extraHeaderBytes);
  if (extraHeaderBytes > 0) {
    bytes.copyWithin(headerOffset + 1 + extraHeaderBytes, headerOffset + 1, position);
    position += extraHeaderBytes;
  }
  writeArgument(bytes, headerOffset, MajorBits.Map, entryCount);
  writer.position = position;
  // Keys with lone surrogates can encode alike (so can values, which merely
  // cost this check).
  if (StringCodec.loneSurrogates !== loneSurrogatesBefore) checkKeys(objectEntries(object).map(([key]) => key), headerOffset);
}

/** Keys are usually short ASCII: write the 1-byte header and the characters
 * directly. Anything else goes through the general text writer. */
function writeKey(writer: Writer, position: number, key: string): number {
  const length = key.length;
  if (length >= 24) return StringCodec.writeKey(roomFor(writer, position, StringCodec.maxSize(key)), position, key);
  const bytes = roomFor(writer, position, length + 1);
  for (let index = 0; index < length; index++) {
    const unit = key.charCodeAt(index);
    if (unit >= 0x80) return StringCodec.writeKey(roomFor(writer, position, StringCodec.maxSize(key)), position, key);
    bytes[position + 1 + index] = unit;
  }
  bytes[position] = MajorBits.Text | length;
  return position + 1 + length;
}


/** Own enumerable string-keyed properties with defined values, in order. */
export function objectEntries(object: ValueObject): Array<readonly [string, Value]> {
  const checkOwn = objectPrototypeHasEnumerableKeys();
  const entries: Array<readonly [string, Value]> = [];
  for (const key in object) {
    if (checkOwn && !Object.hasOwn(object, key)) continue;
    const value = object[key];
    if (value !== undefined) entries.push([key, value]);
  }
  return entries;
}

// ---------------------------------------------------------------- Map

export function measureMap(map: ReadonlyMap<Value, Value>, upper: boolean, depth: number, measureValue: MeasureValue, shortestFloats: boolean): number {
  let total = argumentSize(map.size);
  for (const [key, value] of map) {
    total += measureValue(key, upper, depth, shortestFloats) + measureValue(value, upper, depth, shortestFloats);
  }
  if (!Number.isSafeInteger(total)) fail('invalid-length', 0, 'Encoded map size exceeds safe integer range');
  return total;
}

/** Any key types, in insertion order; undefined values are written (f7).
 * A local cursor with inline paths for the common COSE shapes (integer and
 * short text keys, byte-string and scalar values); anything else goes through
 * the dispatcher. Keys written as the same CBOR value are an error (see checkKeys). */
export function writeMap(writer: Writer, map: ReadonlyMap<Value, Value>, depth: number, writeValue: WriteValue): void {
  const headerOffset = writer.position;
  const loneSurrogatesBefore = StringCodec.loneSurrogates;
  let position = writeArgument(roomFor(writer, headerOffset, 9), headerOffset, MajorBits.Map, map.size);
  let compareKeys = false;
  for (const [key, value] of map) {
    if (isComparableKey(key)) compareKeys = true;
    position = writeMapItem(writer, position, key, depth, writeValue);
    position = writeMapItem(writer, position, value, depth, writeValue);
  }
  writer.position = position;
  if (compareKeys || StringCodec.loneSurrogates !== loneSurrogatesBefore) checkKeys(map.keys(), headerOffset);
}

/** A key a Map can tell apart from another key that CBOR can't: a bigint (1n
 * and 1 are one CBOR integer) or an object (Map compares those by identity). */
export const isComparableKey = (key: Value): boolean => (typeof key === 'object' ? key !== null : typeof key === 'bigint');

/** A map's keys are distinct JS values, but some may be written as the same
 * CBOR value: 1 and 1n, two equal byte strings, arrays, maps, dates or tags,
 * a Date and tagged(1, its seconds), or two strings that differ only in lone
 * surrogates. Written, they are duplicate keys, which is invalid CBOR (and
 * which decoding rejects). Callers run this only for maps with a key that
 * needs it, after writing the entries: the keys are then known to be acyclic
 * and within the depth limit. (So, like other errors after sizing, it can
 * leave caller memory partly written.) */
export function checkKeys(keys: Iterable<Value>, headerOffset: number): void {
  const identities = createKeyIdentities(true);
  const seen = new Set<number>();
  let compared = 0;
  for (const key of keys) {
    seen.add(identityOf(identities, key));
    compared++;
  }
  if (seen.size !== compared) fail('duplicate-key', headerOffset, 'Duplicate map key');
}

function writeMapItem(writer: Writer, position: number, item: Value, depth: number, writeValue: WriteValue): number {
  if (typeof item === 'number') return NumberCodec.write(roomFor(writer, position, 9), position, item);
  if (typeof item === 'string') return writeKey(writer, position, item);
  if (item instanceof Uint8Array) {
    return TypedArrayCodec.writeByteString(roomFor(writer, position, 9 + item.length), position, item);
  }
  if (Simple.isSimple(item)) {
    roomFor(writer, position, 1)[position] = Simple.tokenOf(item);
    return position + 1;
  }
  writer.position = position;
  writeValue(writer, item, depth);
  return writer.position;
}

// ---------------------------------------------------------------- deterministic

/** Lexicographic byte order; a prefix sorts first. */
function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

function encodeKey(key: Value, depth: number, writeValue: WriteValue): Uint8Array {
  const keyWriter = createWriter(new Uint8Array(32), 0, true);
  writeValue(keyWriter, key, depth);
  return keyWriter.bytes.subarray(0, keyWriter.position);
}

/** Entries in the given order, each key and value through writeValue. */
export function writeEntries(writer: Writer, entries: ReadonlyArray<readonly [Value, Value]>, depth: number, writeValue: WriteValue): void {
  ensure(writer, 9);
  writer.position = writeArgument(writer.bytes, writer.position, MajorBits.Map, entries.length);
  for (const [key, value] of entries) {
    if (typeof key === 'string') {
      ensure(writer, StringCodec.maxSize(key));
      writer.position = StringCodec.writeKey(writer.bytes, writer.position, key);
    } else {
      writeValue(writer, key, depth);
    }
    writeValue(writer, value, depth);
  }
}

/** Indexes of the byte arrays in byte order, and whether any two are equal. */
function sortEncodedKeys(encodedKeys: readonly Uint8Array[]): { readonly order: number[]; readonly hasEqual: boolean } {
  const order = encodedKeys.map((_, index) => index).toSorted((left, right) => compareBytes(encodedKeys[left], encodedKeys[right]));
  const hasEqual = order.some((keyIndex, position) => position > 0 && compareBytes(encodedKeys[order[position - 1]], encodedKeys[keyIndex]) === 0);
  return { order, hasEqual };
}

/** RFC 8949 §4.2.1: entries ordered by the bytes of their encoded keys.
 * Keys that encode identically are duplicates, which deterministic CBOR forbids. */
export function writeSortedEntries(writer: Writer, entries: ReadonlyArray<readonly [Value, Value]>, depth: number, writeValue: WriteValue): void {
  const encodedKeys = entries.map(([key]) => encodeKey(key, depth, writeValue));
  const { order, hasEqual } = sortEncodedKeys(encodedKeys);
  if (hasEqual) fail('duplicate-key', writer.position, 'Duplicate map key');
  ensure(writer, 9);
  writer.position = writeArgument(writer.bytes, writer.position, MajorBits.Map, entries.length);
  for (const index of order) {
    const key = encodedKeys[index];
    ensure(writer, key.length);
    writer.bytes.set(key, writer.position);
    writer.position += key.length;
    writeValue(writer, entries[index][1], depth);
  }
}

// ---------------------------------------------------------------- decoding

/** A definite-length text key: repeated keys come from the key cache. */
function readTextKey(state: DecodeState, token: number): string {
  const bytes = state.bytes;
  const keyOffset = state.position;
  const additionalInfo = token & 31;
  const byteLength = readArgumentValue(bytes, keyOffset + 1, additionalInfo);
  const start = argumentEnd(keyOffset + 1, additionalInfo);
  readable(bytes, start, byteLength);
  state.position = start + byteLength;
  // One ASCII character: V8 keeps these strings in a built-in table, so
  // building one is cheaper than a cache lookup.
  if (byteLength === 1 && bytes[start] < 0x80) return String.fromCharCode(bytes[start]);
  const cached = KeyCache.lookup(bytes, start, byteLength);
  if (cached !== undefined) return cached;
  const key = StringCodec.readPayload(bytes, start, byteLength, state.options, state);
  if (state.options?.invalidUtf8 !== 'replace') KeyCache.remember(bytes, start, byteLength, key);
  return key;
}

/** Major type 0 or 1 (an integer) or 3 (text, definite or in chunks). */
const isIntegerOrText = (token: number): boolean => token >>> 5 <= Major.Negative || token >>> 5 === Major.Text;

const isDefiniteText = (token: number): boolean => token >>> 5 === Major.Text && (token & 31) !== Info.Indefinite;

/** Small unsigned integers are the most common map value: decode them here
 * rather than through the dispatcher (as the array loop does). */
function readEntryValue(state: DecodeState, readValue: ReadValue): Value {
  readable(state.bytes, state.position, 1);
  const token = state.bytes[state.position];
  if (token < 24) {
    state.position++;
    return token;
  }
  return readValue(state);
}

/** Whether another entry follows; consumes the break of an indefinite map.
 * Loops test `index < entryCount` themselves first: per-entry calls here,
 * when V8 did not inline them, made small-object decoding bimodal (+40%). */
function moreEntries(state: DecodeState, index: number, entryCount: number, headerOffset: number): boolean {
  if (entryCount !== UNTIL_BREAK) return index < entryCount;
  readable(state.bytes, state.position, 1);
  if (state.bytes[state.position] === Token.Break) {
    state.position++;
    return false;
  }
  if (index >= state.maxMapEntries) fail('map-limit', headerOffset, 'Map exceeds maxMapEntries');
  return true;
}

/** A duplicate key overwrites an earlier one, leaving fewer distinct keys
 * than entries. Counting once is ~4x cheaper than checking each key. */
function checkDuplicates(state: DecodeState, distinctKeys: number, entries: number, headerOffset: number): void {
  if (state.rejectDuplicateKeys && distinctKeys !== entries) fail('duplicate-key', headerOffset, 'Duplicate map key');
}

/** Up to this many, byte arrays are compared pairwise, with no allocation;
 * beyond it they are sorted, so a hostile map can't make the check quadratic. */
const PAIRWISE_LIMIT = 16;

function hasEqualBytes(arrays: readonly Uint8Array[]): boolean {
  if (arrays.length > PAIRWISE_LIMIT) return sortEncodedKeys(arrays).hasEqual;
  for (let later = 1; later < arrays.length; later++) {
    for (let earlier = 0; earlier < later; earlier++) {
      if (arrays[earlier].length === arrays[later].length && compareBytes(arrays[earlier], arrays[later]) === 0) return true;
    }
  }
  return false;
}

/** The decode's key identities (see key-identity.ts), created on first use
 * and shared by every map in the decode, so keys nested in keys are
 * described once. */
function keyIdentitiesOf(state: DecodeState): KeyIdentities {
  return state.keyIdentities ??= createKeyIdentities(false);
}

/** A Map tells primitive keys apart by value but object keys (byte strings,
 * arrays, maps, tags, dates) only by identity, so two equal byte strings are
 * two entries. This runs only for maps that have object keys. Byte strings,
 * the common case, are equal when their bytes are; the rest are compared by
 * key identity. */
function checkObjectKeys(state: DecodeState, objectKeys: readonly Value[], headerOffset: number): void {
  if (!state.rejectDuplicateKeys || objectKeys.length < 2) return;
  const byteStrings: Uint8Array[] = [];
  const identities = new Set<number>();
  let otherKeys = 0;
  for (const key of objectKeys) {
    if (key instanceof Uint8Array) {
      byteStrings.push(key);
    } else {
      identities.add(identityOf(keyIdentitiesOf(state), key));
      otherKeys++;
    }
  }
  if (hasEqualBytes(byteStrings) || identities.size !== otherKeys) fail('duplicate-key', headerOffset, 'Duplicate map key');
}

/** Any key but definite text, which is always allowed: checked here, off
 * the text-key path, against mapKeys: 'integer-or-text'. */
function readOtherKey(state: DecodeState, keyToken: number, readValue: ReadValue): Value {
  if (state.integerOrTextKeys && !isIntegerOrText(keyToken)) {
    fail('unsupported-type', state.position, 'Map keys must be integers or text (mapKeys: "integer-or-text")');
  }
  return readValue(state);
}

/** With duplicateKeys: 'last-wins', an object key equal to an earlier one
 * becomes that earlier key, so its value replaces the earlier value in
 * place, as a repeated primitive key's does. */
function earlierEqualKey(state: DecodeState, keysByIdentity: Map<number, Value>, key: Value): Value {
  const identity = identityOf(keyIdentitiesOf(state), key);
  const earlier = keysByIdentity.get(identity);
  if (earlier !== undefined) return earlier;
  keysByIdentity.set(identity, key);
  return key;
}

function readIntoMap(state: DecodeState, map: Map<Value, Value>, index: number, entryCount: number, headerOffset: number, readValue: ReadValue): Map<Value, Value> {
  const bytes = state.bytes;
  let objectKeys: Value[] | undefined;
  let keysByIdentity: Map<number, Value> | undefined;
  for (; moreEntries(state, index, entryCount, headerOffset); index++) {
    readable(bytes, state.position, 1);
    const keyToken = bytes[state.position];
    let key = isDefiniteText(keyToken) ? readTextKey(state, keyToken) : readOtherKey(state, keyToken, readValue);
    if (typeof key === 'object' && key !== null) {
      if (state.rejectDuplicateKeys) (objectKeys ??= []).push(key);
      else key = earlierEqualKey(state, keysByIdentity ??= new Map(), key);
    }
    map.set(key, readEntryValue(state, readValue));
  }
  checkDuplicates(state, map.size, index, headerOffset);
  if (objectKeys !== undefined) checkObjectKeys(state, objectKeys, headerOffset);
  return map;
}

/** 'auto' mode met a non-text key: move the entries so far into a Map and continue there. */
function continueAsMap(state: DecodeState, object: Record<string, Value>, index: number, entryCount: number, headerOffset: number, readValue: ReadValue): Map<Value, Value> {
  if (index > 1) checkDuplicates(state, Object.keys(object).length, index, headerOffset);
  return readIntoMap(state, new Map<Value, Value>(Object.entries(object)), index, entryCount, headerOffset, readValue);
}

/** state.position is immediately after the map's initial byte. Text keys build
 * a plain object; Map is used in 'map' mode, or in 'auto' mode from the first
 * non-text key. The object loop stays in this function: one call deeper, it
 * was not reliably inlined and small-object decoding became bimodal. */
export function read(state: DecodeState, additionalInfo: number, readValue: ReadValue): Value {
  const bytes = state.bytes;
  const headerOffset = state.position - 1;
  const indefinite = additionalInfo === Info.Indefinite;
  let entryCount = UNTIL_BREAK;
  if (indefinite) {
    enterContainer(state, 0, headerOffset);
  } else {
    entryCount = readArgumentValue(bytes, state.position, additionalInfo);
    state.position = argumentEnd(state.position, additionalInfo);
    if (entryCount > state.maxMapEntries) fail('map-limit', headerOffset, 'Map exceeds maxMapEntries');
    checkDepth(state, headerOffset);
    // Each entry is at least a key byte and a value byte.
    readable(bytes, state.position, 2 * entryCount);
    enterContainer(state, 2 * entryCount, headerOffset);
  }
  if (state.mapMode === 'map') {
    const map = readIntoMap(state, new Map(), 0, entryCount, headerOffset, readValue);
    leaveContainer(state);
    return map;
  }
  const object: Record<string, Value> = {};
  let index = 0;
  for (; indefinite ? moreEntries(state, index, entryCount, headerOffset) : index < entryCount; index++) {
    readable(bytes, state.position, 1);
    const keyToken = bytes[state.position];
    let key: string;
    if (isDefiniteText(keyToken)) {
      key = readTextKey(state, keyToken);
    } else if (keyToken >>> 5 === Major.Text) {
      key = readValue(state) as string; // chunked text
    } else if (state.mapMode === 'object') {
      return fail('unsupported-type', state.position, 'Map keys must be text strings (decode with maps: "auto" or "map")');
    } else {
      const map = continueAsMap(state, object, index, entryCount, headerOffset, readValue);
      leaveContainer(state);
      return map;
    }
    // Small unsigned integers are the most common value: decode them inline.
    readable(bytes, state.position, 1);
    const valueToken = bytes[state.position];
    let value: Value;
    if (valueToken < 24) {
      value = valueToken;
      state.position++;
    } else {
      value = readValue(state);
    }
    if (key === '__proto__') {
      // A data property, not the prototype setter: no pollution, no renaming.
      Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
    } else {
      object[key] = value;
    }
  }
  if (index > 1) checkDuplicates(state, Object.keys(object).length, index, headerOffset);
  leaveContainer(state);
  return object;
}
