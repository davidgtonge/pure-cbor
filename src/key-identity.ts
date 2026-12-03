import { arrayKind } from './binary.js';
import * as Tag from './tag.js';
import * as Simple from './simple.js';
import * as Bignum from './bignum.js';
import * as StringCodec from './string.js';
import * as TypedArrayCodec from './typed-array.js';
import type { TypedArray, Value } from './types.js';

// Map keys compared as CBOR values. A JS Map tells primitive keys apart by
// value but object keys (byte strings, arrays, maps, tags, dates) only by
// identity, and it tells 1 from 1n although CBOR has one integer type. Here
// two keys get the same identity exactly when they are equal CBOR values:
// integers equal whether number or bigint, maps and objects equal whatever
// their entry order.
//
// Encoding compares keys as the CBOR they are written as, so a Map is rejected
// exactly when its output would hold one key twice: a Date and tagged(1, its
// seconds) are one tag-1 item, and strings that differ only in lone
// surrogates are one text string (each written as U+FFFD).
//
// Every value is interned to a small integer, and a container's identity is
// built from its children's integers, never from their full descriptions.
// Containers are remembered, so each value is described once however deeply
// keys nest inside keys: the cost is linear in the size of the keys. (A
// description built from the children's descriptions grew with the subtree at
// every level, so maps nested as keys of maps made a 1 MiB message take
// 11 seconds to decode.)

export interface KeyIdentities {
  /** Description -> identity. A description names a value's kind and holds a
   * leaf's content, or a container's children as identities. */
  readonly ids: Map<string, number>;
  readonly ofObject: WeakMap<object, number>;
  /** Keys being encoded, compared as the CBOR they are written as: a string
   * as its UTF-8 (lone surrogates as U+FFFD), a Date as tag 1 of its seconds,
   * a typed array as its tag over its bytes, a tag 2 or 3 bignum as the
   * integer it stands for, tag 55799 as what it encloses, and plain-object
   * properties set to undefined omitted. Decoded keys are compared as the values they decoded to (and a
   * decoded object can hold undefined, f7, as a value). */
  readonly encoding: boolean;
}

/** One per decode, or per encoded map: decoded values don't change during a
 * decode, and encode inputs must be stable during a call. */
export function createKeyIdentities(encoding: boolean): KeyIdentities {
  return { ids: new Map(), ofObject: new WeakMap(), encoding };
}

function intern(identities: KeyIdentities, description: string): number {
  let id = identities.ids.get(description);
  if (id === undefined) {
    id = identities.ids.size;
    identities.ids.set(description, id);
  }
  return id;
}

/** Each description starts with a character naming its kind, so a leaf's
 * content needs no delimiter: it runs to the end of the description. */
export function identityOf(identities: KeyIdentities, value: Value): number {
  switch (typeof value) {
    case 'string': return intern(identities, 's' + (identities.encoding ? StringCodec.toWellFormed(value) : value));
    case 'bigint': return intern(identities, 'i' + value.toString(16));
    case 'number':
      return intern(identities, Number.isSafeInteger(value) && !Object.is(value, -0)
        ? 'i' + value.toString(16)
        : 'f' + (Object.is(value, -0) ? '-0' : String(value)));
    case 'boolean': return intern(identities, value ? 'T' : 'F');
    case 'undefined': return intern(identities, 'U');
  }
  if (value === null) return intern(identities, 'N');
  const remembered = identities.ofObject.get(value);
  if (remembered !== undefined) return remembered;
  // Tag 55799 (self-described CBOR) leaves the meaning of what it encloses
  // unchanged (RFC 8949 §3.4.6), and decoding drops it.
  const id = identities.encoding && Tag.isTagged(value) && value.tag === Tag.SELF_DESCRIBED
    ? identityOf(identities, value.value)
    : intern(identities, describeObject(identities, value));
  identities.ofObject.set(value, id);
  return id;
}

function describeObject(identities: KeyIdentities, value: object): string {
  if (value instanceof Uint8Array) return 'b' + bytesText(value);
  const kind = arrayKind(value);
  if (kind !== undefined) {
    const array = value as TypedArray;
    const bytes = bytesText(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return identities.encoding
      ? 't' + String(TypedArrayCodec.tagOf(array)) + ':' + String(intern(identities, 'b' + bytes))
      : 'y' + kind + ':' + bytes;
  }
  if (Array.isArray(value)) {
    const items = value as readonly Value[];
    let description = '[';
    // Indexed, not map(): a hole encodes as undefined.
    for (let index = 0; index < items.length; index++) description += identityOf(identities, items[index]) + ',';
    return description;
  }
  if (value instanceof Date) {
    return identities.encoding
      ? 't1:' + String(identityOf(identities, Tag.epochSeconds(value)))
      : 'd' + String(value.getTime());
  }
  if (value instanceof Map) return entriesDescription(identities, value, false);
  if (Tag.isTagged(value)) {
    const { tag, value: content } = value;
    if (identities.encoding && (tag === Tag.POSITIVE_BIGNUM || tag === Tag.NEGATIVE_BIGNUM) && content instanceof Uint8Array) {
      // A bignum is the integer it stands for (RFC 8949 §3.4.3).
      return 'i' + Bignum.fromBignum(content, tag === Tag.NEGATIVE_BIGNUM, 0).toString(16);
    }
    return 't' + String(tag) + ':' + String(identityOf(identities, content));
  }
  if (Simple.isSimpleValue(value)) return 'x' + String(value.simple);
  // Plain objects, and any object a custom tag decoder returned.
  return entriesDescription(identities, Object.entries(value), identities.encoding);
}

/** A map's entries as an unordered set of key=value identity pairs. */
function entriesDescription(identities: KeyIdentities, entries: Iterable<readonly [Value, Value]>, omitUndefined: boolean): string {
  const pairs: string[] = [];
  for (const [key, item] of entries) {
    if (omitUndefined && item === undefined) continue;
    pairs.push(String(identityOf(identities, key)) + '=' + String(identityOf(identities, item)));
  }
  return '{' + pairs.toSorted().join(',');
}

/** One character per byte (an injective mapping), built natively in blocks. */
const BYTES_PER_CALL = 8192;

function bytesText(bytes: Uint8Array): string {
  let text = '';
  for (let start = 0; start < bytes.length; start += BYTES_PER_CALL) {
    text += String.fromCharCode.apply(null, bytes.subarray(start, start + BYTES_PER_CALL) as unknown as number[]);
  }
  return text;
}
