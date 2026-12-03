import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, createSequenceDecoder, CborError, STRICT_DECODE } from '../dist/index.js';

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

test('an integer key and a bignum of the same value are one key', () => {
  // RFC 8949 §3.4.3: a bignum is the integer it stands for. Bignums decode as
  // that integer would, so as keys they meet the same key.
  for (const wire of [
    'a2 01 6161 c24101 6162',                         // 1 and 2(h'01')
    'a2 20 6161 c34100 6162',                         // -1 and 3(h'00')
    'a2 00 6161 c240 6162',                           // 0 and 2(h'')
    'a2 1b001fffffffffffff 6161 c2471fffffffffffff 6162', // 2^53-1
    'a2 1b0020000000000000 6161 c24720000000000000 6162', // 2^53, a bigint either way
    'bf 01 6161 c2420001 6162 ff',                    // indefinite, with a leading zero byte
  ]) {
    const bytes = hex(wire.replace(/ /g, ''));
    assert.throws(() => decode(bytes), error('duplicate-key'), wire);
    const merged = decode(bytes, { duplicateKeys: 'last-wins' });
    assert.equal(merged.size, 1, wire);
    assert.deepEqual([...merged.values()], ['b'], wire);
    // What decodes, encodes back.
    assert.deepEqual(decode(encode(merged)), merged);
  }
  // A COSE label written as a bignum is the label.
  assert.deepEqual(decode(hex('a101c34106'), { maps: 'map' }), new Map([[1, -7]]));
});

test('bignums decode and encode close to the cost of BigInt itself', () => {
  // Building hex a call per byte made a 4 MiB bignum take 0.8 s to decode,
  // 70x as long as BigInt() parsing the same hex (now about 3x; encoding,
  // about 6x toString(16)). Timed against BigInt, so a busy machine slows both.
  const size = 4 << 20;
  const wire = new Uint8Array(size + 6);
  wire.set([0xc2, 0x5a, (size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]);
  wire.fill(0xab, 6);
  const fastest = run => Math.min(...Array.from({ length: 3 }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }));
  const hex = 'ab'.repeat(size);
  const reference = BigInt(`0x${hex}`);
  const value = decode(wire);
  assert.equal(value, reference);
  assert.deepEqual(encode(value), wire);
  const ratios = {
    decode: fastest(() => decode(wire)) / fastest(() => BigInt(`0x${hex}`)),
    encode: fastest(() => encode(value)) / fastest(() => reference.toString(16)),
  };
  assert.ok(ratios.decode < 20 && ratios.encode < 20, JSON.stringify(ratios));
});

test('a Node Buffer is read as a plain view: results never share its memory', () => {
  // Buffer.prototype.slice returns a view, not a copy. Reading through it, a
  // reused receive buffer changed decoded byte strings and the cached map keys.
  const receive = Buffer.alloc(64);
  const decodeReceived = (wire, options) => {
    receive.fill(0);
    const length = receive.write(wire, 'hex');
    return decode(receive.subarray(0, length), options);
  };
  for (const options of [undefined, STRICT_DECODE]) {
    const role = options === undefined ? 'role' : new Map([['role', 'user']]);
    assert.deepEqual(decodeReceived('a164726f6c656475736572', options), options === undefined ? { role: 'user' } : role);
    // 'rxle' takes the cache slot of 'role' (same length, first, middle and last byte).
    const next = decodeReceived('a16472786c656561646d696e', options);
    assert.deepEqual(options === undefined ? Object.keys(next) : [...next.keys()], ['rxle']);
  }
  // Byte strings are copies, of every size, in 'copy' and 'copy-separate' modes.
  for (const binaryOwnership of [undefined, 'copy', 'copy-separate']) {
    for (const size of [4, 64, 65, 300]) {
      const input = Buffer.from(encode([new Uint8Array(size).fill(7)]));
      const [bytes] = decode(input, binaryOwnership && { binaryOwnership });
      input.fill(0);
      assert.equal(Object.getPrototypeOf(bytes), Uint8Array.prototype);
      assert.ok(bytes.every(byte => byte === 7), `${binaryOwnership} ${size}`);
    }
  }
  // The same through the sequence decoder, chunk by chunk.
  const decoder = createSequenceDecoder();
  const values = [];
  const chunk = Buffer.alloc(16);
  for (const wire of ['a164726f6c65', '6475736572', 'a16472786c65', '65', '61646d696e']) {
    chunk.fill(0);
    decoder.push(chunk.subarray(0, chunk.write(wire, 'hex')), value => values.push(value));
  }
  assert.deepEqual(values, [{ role: 'user' }, { rxle: 'admin' }]);
});

test('the sequence decoder applies maxDepth while it buffers an item', () => {
  // Without a depth check, an item spanning chunks buffered up to maxItemBytes
  // (16 MiB) of nesting, at about 20 bytes of heap per level, before failing.
  for (const open of [0x9f, 0x81, 0xbf, 0xc6]) {
    const decoder = createSequenceDecoder();
    const chunk = new Uint8Array(4096).fill(open);
    let failure;
    let pushed = 0;
    try {
      // A short first chunk sends the item to the scanner, which buffers it.
      decoder.push(chunk.subarray(0, 100), () => {});
      for (pushed = 1; pushed < 64; pushed++) decoder.push(chunk, () => {});
    } catch (exception) { failure = exception; }
    assert.ok(error('depth-limit')(failure), `${open.toString(16)}: ${failure}`);
    assert.equal(failure.offset, 128);
    assert.equal(pushed, 1);
  }
  // Within the limit, deep items still decode across chunks.
  const deep = hex('9f'.repeat(128) + 'ff'.repeat(128));
  const decoder = createSequenceDecoder();
  const values = [];
  for (let offset = 0; offset < deep.length; offset += 7) decoder.push(deep.subarray(offset, offset + 7), value => values.push(value));
  decoder.end();
  assert.equal(values.length, 1);
});
