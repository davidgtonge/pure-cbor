import { fail } from './error.js';
import * as Bignum from './bignum.js';
import type { DecodeOptions, TagHandling, Tagged, Value } from './types.js';

// Tags: an immutable Tagged variant, built-in conversions on decode, and
// Date <-> tag 1 on encode. RFC 8746 typed-array tags live in typed-array.ts.

const TaggedPrototype: object = Object.freeze(Object.create(Object.prototype, {
  [Symbol.toStringTag]: { value: 'Tagged' },
}));

/** An immutable tagged value. Tag numbers are safe integers. */
export function tagged(tag: number, value: Value): Tagged {
  if (!Number.isSafeInteger(tag) || tag < 0) throw new RangeError('Tag numbers are non-negative safe integers');
  const result = Object.create(TaggedPrototype) as { tag: number; value: Value };
  result.tag = tag;
  result.value = value;
  return Object.freeze(result);
}

export function isTagged(value: unknown): value is Tagged {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === TaggedPrototype;
}

export const DATE_TIME = 0;
export const EPOCH_TIME = 1;
export const POSITIVE_BIGNUM = 2;
export const NEGATIVE_BIGNUM = 3;
export const SELF_DESCRIBED = 55799;

// ---------------------------------------------------------------- dates

/** A Date as tag 1 content: seconds since the epoch, integral when possible. */
export function epochSeconds(date: Date): number {
  const milliseconds = date.getTime();
  if (Number.isNaN(milliseconds)) fail('unsupported-type', 0, 'Invalid Date');
  return milliseconds / 1000;
}

/** Bytes of the tag-1 header. */
export const EPOCH_TIME_HEADER = 0xc1;

function dateFromText(content: Value, offset: number): Date {
  if (typeof content !== 'string') fail('invalid-tag-content', offset, 'Tag 0 content must be a date/time string');
  const milliseconds = Date.parse(content);
  if (Number.isNaN(milliseconds)) fail('invalid-tag-content', offset, 'Tag 0 content is not a valid date/time');
  return new Date(milliseconds);
}

/** Whole milliseconds for epoch seconds. A Date is written as milliseconds /
 * 1000, and multiplying back can land a millisecond off: for about 1 in 50
 * times just under 2^52 ms (4.4e15 to 4.5e15, around the year 141,000). Within
 * Date's range that division is exact enough to tell neighbouring
 * milliseconds apart, so the one of the rounded value and its neighbours that
 * divides back to the content is the Date that was written. Content no
 * millisecond divides back to is rounded. */
function millisecondsOf(seconds: number): number {
  const rounded = Math.round(seconds * 1000);
  if (rounded / 1000 === seconds) return rounded;
  if ((rounded - 1) / 1000 === seconds) return rounded - 1;
  if ((rounded + 1) / 1000 === seconds) return rounded + 1;
  return rounded;
}

function dateFromEpoch(content: Value, offset: number): Date {
  if (typeof content !== 'number' || !Number.isFinite(content)) {
    fail('invalid-tag-content', offset, 'Tag 1 content must be a finite number');
  }
  const date = new Date(millisecondsOf(content));
  // Beyond ±8.64e15 ms (about ±275,000 years) a Date is invalid, which would
  // hide the value, and encoding it back fails.
  if (Number.isNaN(date.getTime())) fail('invalid-tag-content', offset, 'Tag 1 content is outside the range of Date');
  return date;
}

// ---------------------------------------------------------------- decoding

/** The caller's `tags` entry for this tag, if any. */
export function handlingOf(options: DecodeOptions | undefined, tag: number): TagHandling | undefined {
  const custom = options?.tags;
  return custom !== undefined && Object.hasOwn(custom, tag) ? custom[tag] : undefined;
}

/** Checked at the tag's header, before its content is read: a 'reject'
 * entry, or tag 55799 under unknownTags: 'reject'. */
export function checkAllowed(options: DecodeOptions | undefined, tag: number, offset: number): void {
  const handling = handlingOf(options, tag);
  if (handling === 'reject' || (handling === undefined && tag === SELF_DESCRIBED && options?.unknownTags === 'reject')) {
    fail('unsupported-tag', offset, `CBOR tag ${tag} is rejected`);
  }
}

/** Convert decoded tag content: the caller's entry first ('tagged' keeps the
 * tag), then the built-ins, otherwise a Tagged value (or an error with
 * unknownTags: 'reject'). */
export function decodeTag(tag: number, content: Value, options: DecodeOptions | undefined, offset: number): Value {
  const handling = handlingOf(options, tag);
  if (handling === 'tagged') return tagged(tag, content);
  if (typeof handling === 'function') return handling(content);
  switch (tag) {
    case DATE_TIME: return dateFromText(content, offset);
    case EPOCH_TIME: return dateFromEpoch(content, offset);
    case POSITIVE_BIGNUM: return Bignum.fromBignum(content, false, offset);
    case NEGATIVE_BIGNUM: return Bignum.fromBignum(content, true, offset);
    case SELF_DESCRIBED: return content;
  }
  if (options?.unknownTags === 'reject') fail('unsupported-tag', offset, `Unsupported CBOR tag ${tag}`);
  return tagged(tag, content);
}


