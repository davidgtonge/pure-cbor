# Changelog

## 1.2.1

Fixes:

- **Bignums were slow to decode and encode.**
  - Converting between a bignum's bytes and its hex text took a function call per byte, about 190 ns, so a 4 MiB bignum took 0.8 s to decode. With default options and with `STRICT_DECODE` alike, one stream item of up to 16 MiB could cost seconds of CPU.
  - Hex now goes through lookup tables, and long bignums are decoded through one native text decode: 4 MiB decodes in about 30 ms and encodes in about 50 ms.
  - Encoding a bignum also built its bytes three times, to size and then write it. It now builds them once, so small bignums encode about 6× faster.
- **The encoder could still write a map its own decoder rejects.** A value and the same value in tag 55799, such as `Map{1, tagged(55799, 1)}`, were two keys when encoding, but decoding drops tag 55799 and found key `1` twice. Tag 55799 leaves the meaning of what it encloses unchanged (RFC 8949 §3.4.6), so such keys are now the same key, a `duplicate-key` error.
- **Stream errors still differed from `decode()` and with chunking in a few cases.**
  - A fault the stream ended just after, such as `a1 ff`, was `invalid-header` from the stream but `truncated` from `decode()`. The stream padded the input with zeros where `decode()` saw its end.
  - A stream that ended inside an item reported `truncated` even when what had arrived held an error. In one large chunk, that error was reported instead.
  - An item over `maxItemBytes` that also held an error could report either, depending on chunking.
  - Now every item is judged as `decode()` would judge its first `maxItemBytes` bytes. In place, an item is read from at most that many bytes. The scanner waits for the bytes the decoder's length checks need, rather than padding with zeros. An item shown to exceed the limit is checked for an earlier error before `item-limit`. And `end()` decodes what arrived of an unfinished item. A random test of 120,000 malformed sequences, including items over 1 KiB and several `maxItemBytes` values, found no error that depends on chunking and none that differs from item-by-item `read()`; against 1.2.0 it found both.

## 1.2.0

Fixes, found by checking pure-cbor against bugs reported in other CBOR libraries:

- **Decoding from a Node `Buffer`.** `Buffer.prototype.slice` returns a view, not a copy.
  - So in the default `'copy'` mode, byte strings of up to 64 bytes shared the caller's memory, as did every byte string with `'copy-separate'`. The map-key cache kept views into it too.
  - When the caller reused the buffer, results changed, and a later message's key could come back renamed: `{rxle: 'admin'}`, decoded from the buffer that had held `{role: 'user'}`, came back as `{role: 'admin'}`. The cache could also keep up to 1,024 whole inputs alive.
  - Input that isn't a plain `Uint8Array` is now read through a plain view of the same memory. Plain `Uint8Array` input was not affected.
- **The stream decoder ignored `maxDepth` while buffering an item that spans chunks.**
  - 8 MiB of nested `9f` was buffered, holding about 150 MiB of heap, before failing at `maxItemBytes`.
  - The scanner now counts depth as the decoder does, so it fails with `depth-limit` at the level that exceeds it and holds no more than `maxDepth` entries.
  - The error for deep input no longer depends on chunking: it was `truncated` in small chunks and `depth-limit` in one.
  - `decode()` now checks a definite array's or map's depth from its header, before checking its length against the bytes left, as the stream does. So input that is both too deep and truncated is a `depth-limit` error there too.
- **An integer key and a bignum of the same value were two keys.**
  - `{1: 'a', 2(h'01'): 'b'}` decoded to a `Map` with keys `1` and `1n`, although `[1]` and `[2(h'01')]` as keys were one, and encoding the result back failed.
  - A bignum now decodes as the integer it stands for (RFC 8949 §3.4.3): a number when safe, otherwise a bigint, as plain integers decode.
  - **Behaviour change:** `c2 41 01` decodes as `1`, not `1n`. Values beyond ±2^53 are still bigints, and under `STRICT_DECODE` a COSE label written as a bignum now reads as the label.
- **The encoder still wrote duplicate keys in two cases 1.1.1 missed.**
  - Text keys that differ only in lone surrogates, each written as U+FFFD.
  - A value beside a `tagged()` value written the same way, such as a `Date` and `tagged(1, its seconds)`, a typed array and its tag, or a large `bigint` and its bignum tag.
  - Keys are now compared as the CBOR they are written as, and a bignum tag equals the integer it stands for. Only maps with a bigint or object key, or a key with a lone surrogate, are checked.
- **A large `maxDepth` let deep input overflow the stack.** With `maxDepth: 1e6`, about 800 nested maps threw `RangeError: Maximum call stack size exceeded`, which `tryDecode` does not catch. `maxDepth` is now capped at 512, where the deepest shapes use about 600 KB of Node's 984 KB default stack.
- **Some tag 1 dates decoded a millisecond off.** About 1 in 50 times just under 2^52 ms (around the year 141,000) came back a millisecond off, such as `new Date(4434869620090112)` as `…113`, because seconds × 1000 is rounded. The decoder now picks the millisecond that divides back to the content exactly, so every `Date` round-trips.

Faster:

- **Encoding objects with `floats: 'shortest'`** is about 25% faster, because text keys are written directly rather than through the general dispatcher.
- **Decoding a stream in 100-byte chunks** is about a third faster (200 small records: 0.70 ms to 0.47 ms).

Docs: the README and the documentation site describe these fixes, and the site's code excerpts follow the changed source.

## 1.1.1

Fixes:

- **Nested map keys decoded in quadratic time.** Checking for duplicate keys described every object key from scratch, so maps nested as keys of maps (allowed by the default `mapKeys: 'any'`) were described again at every level: a 1 MiB message took 11 seconds to decode and a 4 MiB one 46 seconds, with `'reject'` and `'last-wins'` alike. Every key is now interned once per decode and containers are described by their children's identities, so the check is linear: those messages decode in 3 and 10 ms. `STRICT_DECODE` was not affected.
- **Encoding a `Map` with keys that are equal CBOR values** (`1` and `1n`, two equal byte strings, arrays, maps, dates or tags) wrote duplicate keys, invalid CBOR that `decode()` then rejected. It is now a `duplicate-key` error in every mode, as it already was with `deterministic: true`. Only maps with a bigint or object key are checked.
- **Stream errors depended on chunk boundaries** for some malformed items. A length beyond 2^53 was `integer-overflow` when its header arrived in one chunk and `truncated` when split. A malformed header inside an array or map whose remaining items had not arrived yet (`83 ff 01 02`) was `truncated` or `invalid-header` depending on the split. A chunk of the wrong type inside an indefinite-length string was only reported at the end of the stream. The decoder now reports the same error wherever the chunks end; a random test of 20,000 malformed inputs found 1,002 chunk-dependent errors before and none after.
- **Depth:** the encoder did not count the tags it writes for `Date` (tag 1) and bignums (tags 2 and 3) toward the depth limit, but the decoder did, so 128 nested arrays around a `Date` encoded and then failed to decode. They now count on encode too.
- **Tag 1 beyond the range of `Date`** (such as 1e300 seconds) decoded to an Invalid Date, even with `STRICT_DECODE`, and encoding it back failed. It is now an `invalid-tag-content` error.
- **`require('pure-cbor')`** failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, because `exports` only had an `import` condition. It is now `default`, so CommonJS code can load the package where Node supports `require()` of ES modules (22.12 and later).

Docs: the README and the documentation site describe these fixes, and the site's code excerpts follow the changed source.

## 1.1.0

Strict decoding, for formats that carry signatures (requested by pure-cose):

- **`mapKeys: 'integer-or-text'`:** a `Map` key that isn't an integer or text is an `unsupported-type` error at the key's offset. Without it, a float key `1.0` decodes as `1`, so `{1.0: -7}` passed for `{1: -7}`. COSE labels must be integers or text.
- **`tags` entries** may be `'tagged'` (keep the tag as a `Tagged` value, skipping built-in conversions such as typed arrays, dates and bignums) or `'reject'` (an `unsupported-tag` error at the tag's header, before its content is read), as well as decoders.
- **`STRICT_DECODE`:** frozen decode options for COSE, CWT, WebAuthn and mdoc: `Map` everywhere, integer or text keys, duplicate keys, invalid UTF-8 and unknown tags rejected, typed-array tags kept as `Tagged`, and tag 55799 rejected.
- **`LabelMap`:** a type for `ReadonlyMap<number | string, Value>`, part of `Value`, so integer- and text-keyed maps encode without a cast.

Behaviour change:

- `unknownTags: 'reject'` now also rejects tag 55799 (self-described CBOR), which was always unwrapped. An explicit `tags` entry for 55799 still wins. With the default `unknownTags: 'tagged'`, nothing changes.

Faster:

- **Text-heavy decoding:** ASCII strings of 16–255 bytes inside a container are sliced from a window of the input decoded with one `TextDecoder` call (masked to 7 bits, so it decodes one byte per character), instead of one call per string. 100 Bluesky-style records decode 1.24× faster and msgpack's sample-large 1.17×. pure-cbor is now ahead of cbor-x even with its native addon on real text-heavy data; the addon still wins on arrays of very short strings. As with the byte-string arena, a decoded string that is a slice keeps its window (at most 4 KiB) alive.
- **Encoding outputs over 64 KiB:** the staging buffer is now kept up to 256 KiB between calls, instead of being regrown on every large encode. A 130 KB float mesh encodes about 4% faster and a 90 KB float array about 19% faster. A process keeps at most 256 KiB for this after a large encode.

Docs: the README and BENCHMARK.md compare pure-cbor with cbor-x's native addon, and record what did and didn't work in doing its trick in JavaScript.

## 1.0.2

Fixes:

- **Duplicate `Map` keys** that are byte strings, arrays, maps or tags were not detected when decoding, because a `Map` tells such keys apart by identity. They are now compared as CBOR values (byte strings by their bytes, others by a fingerprint of the decoded value), so `{h'01': 1, h'01': 2}` is a `duplicate-key` error however the keys are encoded. Maps without such keys are unaffected; maps with byte-string keys decode about 20% slower, and the rare maps with array or map keys about 4× slower.
- **`duplicateKeys: 'last-wins'`** now merges those equal keys as it does primitive ones: the first key keeps its place and takes the last value.
- **Chunked strings:** an indefinite-length byte or text string split into many small chunks allocated a view or string per chunk, so an 8 MB message of one-byte chunks could exhaust a 256 MB heap. Chunks are now joined into one buffer with no per-chunk allocation; that message decodes in 30 ms. Text chunks must still each be valid UTF-8, and `invalidUtf8: 'replace'` output is unchanged.

Size: an import of `decode` alone is 6.1 KB minified and gzipped, from 5.2 KB.

Testing and docs:

- Tested in every runtime the README names: CI runs the whole suite on Deno, and a portable conformance suite with no Node APIs on Bun, workerd (through Miniflare), and Chromium, Firefox and WebKit, on the page and in web workers. Publishing waits for all of them.
- New tests: rejection vectors from other decoders (RFC 8949 Appendix F, ciborium, cbor2, Jackson) and security cases for the fixes above.
- Tag 0 date/time text is read with `Date.parse`, which is lenient; the README says so and shows how to pass a strict decoder in `tags`.
- The README explains why to choose pure-cbor, with benchmark tables (public data, small messages, WebAuthn) and a size and dependency comparison with six other CBOR libraries.

## 1.0.1

No code changes. The first release built and published by GitHub Actions through npm trusted publishing, so it carries provenance: a signed link from the package on npm to the commit and workflow run that built it.

## 1.0.0

First public release, renamed from cbor-fp to pure-cbor. The API is now covered by semver.

- Named wire constants (`Major`, `MajorBits`, `Info`, `Token`) shared by every module; strict compiler checks and oxlint clean.
- Fix: `encodeStream` dropped the `floats` and `deterministic` options.
- Requires Node 22 or later (tested on Node 22, 24 and 26, and Deno).

## 0.6.0

- Cheaper default byte-string copies. Byte strings over 64 bytes from one decode are copied into a single per-decode arena instead of one allocation each: about 2× faster on COSE and WebAuthn messages, which are mostly keys, signatures and certificates. Results are still independent of the input; byte strings from one decode may now share a backing buffer. `binaryOwnership: 'copy-separate'` restores one exact buffer per byte string.
- Faster encoding of `Map` (inline paths for integer and short text keys, byte strings and scalars) and of byte strings everywhere: COSE_Key encoding is 17% faster and `Sig_structure` 32% faster.

## 0.5.0

- The whole CBOR data model: tags (`Tagged`, with dates, bignums and custom decoders), `undefined` and all simple values, `BigInt`, `Date`, `Map` with any keys, and indefinite-length items on decode. Every example in RFC 8949 Appendix A decodes.
- Opt-in `floats: 'shortest'` (RFC 8949 §4.1 preferred floats) and `deterministic: true` (core deterministic encoding, §4.2.1). On public data, deterministic output matches cborg's canonical encoding byte for byte.
- Behaviour changes:
  - 64-bit integers beyond 2^53 decode as `BigInt` instead of erroring.
  - Maps with non-text keys decode as `Map` (`maps: 'object'` restores the error).
  - Unknown tags decode as `Tagged` instead of erroring.
  - `undefined` and holes in arrays encode as `f7`.

## 0.4.0

- Streaming: CBOR sequences (RFC 8742) over Web Streams and async iterators, plus an environment-free incremental core. See [Streaming](README.md#streaming).

## 0.3.0

- Plain objects as CBOR maps, and arbitrary nesting of arrays and objects.
- `false`, `true` and `null`.
- Every safe integer encodes as a CBOR integer (previously above 2^32 it was a float).
- Limits for hostile input: depth, map size, and a total allocation budget.
- Faster small values throughout. Measured per process against cbor-x and cborg, including on public data other libraries benchmark with, in [BENCHMARK.md](BENCHMARK.md).

### Breaking changes from 0.2.0

- `Binary` no longer has a `view` (DataView) field.
- Integers from 2^32 to 2^53 − 1 now go on the wire as integers instead of floats.
- `maxEncodedSize`/`encodedSize`/`encode` now accept and size nested values and objects.
