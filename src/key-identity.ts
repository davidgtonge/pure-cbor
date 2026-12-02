import { arrayKind } from './binary.js';
import * as Tag from './tag.js';
import * as Simple from './simple.js';
import type { TypedArray, Value } from './types.js';

// Map keys compared as CBOR values. A JS Map tells primitive keys apart by
// value but object keys (byte strings, arrays, maps, tags, dates) only by
// identity, and it tells 1 from 1n although CBOR has one integer type. Here
// two keys get the same identity exactly when they are equal CBOR values:
// integers equal whether number or bigint, maps and objects equal whatever
// their entry order.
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
  /** Encoding omits plain-object properties whose value is undefined, so they
   * don't count; a decoded object can hold undefined (f7) as a value. */
  readonly omitUndefinedProperties: boolean;
}

/** One per decode, or per encoded map: decoded values don't change during a
 * decode, and encode inputs must be stable during a call. */
export function createKeyIdentities(omitUndefinedProperties: boolean): KeyIdentities {
  return { ids: new Map(), ofObject: new WeakMap(), omitUndefinedProperties };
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
    case 'string': return intern(identities, 's' + value);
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
  const id = intern(identities, describeObject(identities, value));
  identities.ofObject.set(value, id);
  return id;
}

function describeObject(identities: KeyIdentities, value: object): string {
  if (value instanceof Uint8Array) return 'b' + bytesText(value);
  const kind = arrayKind(value);
  if (kind !== undefined) {
    const array = value as TypedArray;
    return 'y' + kind + ':' + bytesText(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  }
  if (Array.isArray(value)) {
    const items = value as readonly Value[];
    let description = '[';
    // Indexed, not map(): a hole encodes as undefined.
    for (let index = 0; index < items.length; index++) description += identityOf(identities, items[index]) + ',';
    return description;
  }
  if (value instanceof Date) return 'd' + String(value.getTime());
  if (value instanceof Map) return entriesDescription(identities, value, false);
  if (Tag.isTagged(value)) return 't' + String(value.tag) + ':' + String(identityOf(identities, value.value));
  if (Simple.isSimpleValue(value)) return 'x' + String(value.simple);
  // Plain objects, and any object a custom tag decoder returned.
  return entriesDescription(identities, Object.entries(value), identities.omitUndefinedProperties);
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
