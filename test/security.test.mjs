import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, CborError } from '../dist/index.js';

const hex = string => Uint8Array.from(Buffer.from(string, 'hex'));
const error = code => exception => exception instanceof CborError && exception.code === code;

test('duplicateKeys: last-wins keeps the last value of equal object keys', () => {
  // Identical byte strings, including non-preferred and chunked encodings,
  // and identical arrays. A Map compares these by identity, so both entries
  // currently survive.
  for (const wire of [
    'a24101616141016162',         // h'01' -> "a", h'01' -> "b"
    'a2410161615801016162',       // second key uses a non-preferred length
    'a2410161615f4101ff6162',     // second key is the same bytes in chunks
    'a28101616181016162',         // [1] -> "a", [1] -> "b"
  ]) {
    const map = decode(hex(wire), { duplicateKeys: 'last-wins' });
    assert.equal(map.size, 1, wire);
    assert.deepEqual([...map.values()], ['b'], wire);
  }
});

test('an indefinite byte string cannot force one allocation per chunk', () => {
  const chunks = 20_000;
  const bytes = new Uint8Array(2 + chunks * 2);
  bytes[0] = 0x5f;
  for (let index = 0; index < chunks; index++) {
    bytes[1 + index * 2] = 0x41;       // one-byte chunk header
    bytes[2 + index * 2] = 0x41;       // payload
  }
  bytes[bytes.length - 1] = 0xff;
  // Valid CBOR, so it decodes; the chunks are copied into one buffer, with no
  // view per chunk.
  const decoded = decode(bytes);
  assert.equal(decoded.length, chunks);
  assert.ok(decoded.every(byte => byte === 0x41));
  assert.equal(decoded.buffer.byteLength, chunks);
});

test('chunked text: joined once, split characters rejected, replacement as per chunk', () => {
  const chunked = (...chunks) => hex('7f' + chunks.map(chunk => (0x60 + chunk.length / 2).toString(16) + chunk).join('') + 'ff');
  assert.equal(decode(chunked('c3a9', '61', 'e282ac')), 'éa€');
  assert.equal(decode(hex('7f' + '6161'.repeat(20_000) + 'ff')), 'a'.repeat(20_000));
  // A character split across chunks: each chunk must be valid UTF-8 on its own.
  assert.throws(() => decode(chunked('c3', 'a9')), error('invalid-utf8'));
  assert.throws(() => decode(chunked('61', 'a9')), error('invalid-utf8'));
  // Invalid bytes inside a chunk report that chunk's offset.
  assert.throws(() => decode(chunked('61', '62', 'ff')), exception => error('invalid-utf8')(exception) && exception.offset === 6);
  // In replace mode a split character becomes replacement characters, chunk by chunk.
  assert.equal(decode(chunked('c3', 'a9'), { invalidUtf8: 'replace' }), new TextDecoder().decode(hex('c3')) + new TextDecoder().decode(hex('a9')));
  assert.equal(decode(chunked('61ff', '62'), { invalidUtf8: 'replace' }), 'a\ufffdb');
});

test('map keys nested in map keys are compared in linear time', () => {
  // 127 maps, each { <the next map>: 0, []: 0 }, the innermost key a 1 MiB
  // byte string. Every level compares its two object keys; describing each
  // level's key from scratch made this take 11 seconds (46 for 4 MiB).
  const levels = 127;
  const size = 1 << 20;
  const bytes = new Uint8Array(levels + 5 + size + 3 * levels);
  bytes.fill(0xa2, 0, levels);
  bytes.set([0x5a, 0x00, 0x10, 0x00, 0x00], levels); // byte string of 2^20 bytes
  bytes.fill(0x41, levels + 5, levels + 5 + size);
  for (let level = 0; level < levels; level++) bytes.set([0x00, 0x80, 0x00], levels + 5 + size + 3 * level);
  for (const duplicateKeys of ['reject', 'last-wins']) {
    const start = performance.now();
    assert.ok(decode(bytes, { duplicateKeys }) instanceof Map);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 2000, `${duplicateKeys}: ${elapsed.toFixed(0)} ms`);
  }
});

test('object keys are compared as CBOR values at any depth', () => {
  // {a: 1, b: 2} and {b: 2, a: 1} as keys: one map, whatever the entry order.
  assert.throws(() => decode(hex('a2 a2616101616202 00 a2616202616101 00'.replace(/ /g, ''))), error('duplicate-key'));
  // [{a: [h'01']}] twice, and a nested key that is itself a map with a map key.
  assert.throws(() => decode(hex('a2 81a161618141 01 00 81a161618141 01 01'.replace(/ /g, ''))), error('duplicate-key'));
  assert.throws(() => decode(hex('a2 a1a1010200 00 a1a1010200 01'.replace(/ /g, ''))), error('duplicate-key'));
  // 1 and 1 as integers in different widths inside arrays are one value.
  assert.throws(() => decode(hex('a2 8101 00 811801 00'.replace(/ /g, ''))), error('duplicate-key'));
  // Distinct values stay distinct: a float, an undefined (f7) value, a deeper difference.
  for (const wire of ['a2 8101 00 81f93e00 00', 'a2 a16161f7 00 a0 00', 'a2 81a1616101 00 81a1616102 00']) {
    assert.equal(decode(hex(wire.replace(/ /g, ''))).size, 2, wire);
  }
});
