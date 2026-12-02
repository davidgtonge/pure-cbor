import { binary } from './binary.js';
import { readArgumentValue, readUint32, Info, Major, Token } from './header.js';
import { read, readWhole, writerFor } from './codec.js';
import { encode } from './allocation.js';
import { CborError, fail } from './error.js';
import { containerLimits } from './state.js';
import type { ContainerLimits } from './state.js';
import * as Tag from './tag.js';
import * as TypedArrayCodec from './typed-array.js';
import { createWriter, profileOf } from './writer.js';
import type { Writer } from './writer.js';
import type { DecodeOptions, EncodeOptions, Value } from './types.js';

// CBOR sequences (RFC 8742): complete CBOR items written back to back.
// This module is the environment-free incremental core; stream.ts adapts it
// to Web Streams and async iterators.

const DEFAULT_MAX_ITEM_BYTES = 16 * 1024 * 1024;
/** While assembling an item that spans chunks, copy at least this much of each
 * new chunk at a time: few copies, and little copied past the item's end. */
const ASSEMBLY_BLOCK = 4096;
const NO_BYTES = new Uint8Array(0);
/** Near the end of a chunk, check an item's boundary with the scanner before
 * decoding it. A cut-off item is then detected without an exception, whose
 * stack-trace capture measured ~3.7 µs per chunk boundary. */
const SCAN_AHEAD_BYTES = 1024;

export interface SequenceDecodeOptions extends DecodeOptions {
  /** Largest encoded size of one item. Bounds the bytes buffered for an item
   * that spans chunks; for those it is checked from headers before the bytes
   * arrive. An item already whole within one chunk is checked after decoding.
   * Default 16 MiB. */
  readonly maxItemBytes?: number;
}

export interface SequenceDecoder {
  /** Decode every item that `chunk` completes, calling onValue for each in
   * order. Bytes of an incomplete trailing item are kept for the next push. */
  push(chunk: Uint8Array, onValue: (value: Value) => void): void;
  /** Signal the end of input; throws `truncated` if an item is incomplete. */
  end(): void;
  /** Bytes held for an incomplete item. */
  readonly bufferedBytes: number;
  /** Total bytes pushed so far (the absolute offset of the next chunk). */
  readonly offset: number;
}

/** Rebase an error's offset from a buffer-local position to the stream. */
function atStreamOffset(error: unknown, base: number): unknown {
  return error instanceof CborError ? new CborError(error.code, base + error.offset, error.message) : error;
}

// ---------------------------------------------------------------- scanning

/** Resumable boundary scan of one item starting at `start` in `bytes`, of
 * which `[start, end)` is available. Walks headers only, skipping payloads by
 * their declared length: no decoding, no recursion, and one stack entry per
 * open container, so at most maxDepth of them.
 * `position` may run past `end` while a payload is still arriving. */
interface ScanState {
  position: number;
  /** Open levels, innermost last, starting with the item itself (a level
   * expecting one item). A definite array, map or tag holds the items it still
   * expects, not counting one being read; an indefinite-length item holds
   * -1 - its major type. Arrays, maps and tags count toward maxDepth, as in
   * the decoder, so the decoder's depth at such a header is open.length - 1. */
  readonly open: number[];
  /** Bytes still needed at the least: one for every expected item, and one for
   * every open indefinite-length item's break. */
  pending: number;
  /** After a deferred fault (see deferToDecoder): bytes of padding the decoder
   * needs past the item's end. 0 for a complete item. */
  lookahead: number;
}

function resetScan(scan: ScanState, position: number): void {
  scan.position = position;
  scan.open.length = 0;
  scan.open.push(1);
  scan.pending = 1;
  scan.lookahead = 0;
}

/** A malformed header, or a container too deep: end the item just after it
 * (`headerEnd`, including any argument bytes the decoder reads to find the
 * fault), so the decoder reads up to this point and reports the error itself.
 * Before reading a container's items, the decoder checks its declared length
 * against the bytes left, so it is given padding past the end: a byte for
 * every item still pending, which the rest of the stream would have to hold.
 * The error is then the same wherever chunk boundaries fall, and however much
 * of the stream has arrived. */
function deferToDecoder(scan: ScanState, headerEnd: number): number {
  scan.lookahead = scan.pending;
  scan.position = headerEnd;
  scan.open.length = 0;
  scan.pending = 0;
  return 0;
}

/** Bytes still needed before the scan can continue, or 0 when the item is
 * complete (its end is then scan.position). Error offsets are relative to `start`. */
function scanItem(bytes: Uint8Array, start: number, end: number, scan: ScanState, maxItemBytes: number, limits: ContainerLimits, options: DecodeOptions): number {
  const open = scan.open;
  for (;;) {
    // A definite level whose items have all been read is complete; so is the
    // item, once no level is open.
    let innermost = open[open.length - 1];
    while (innermost === 0) {
      open.pop();
      innermost = open[open.length - 1];
    }
    if (open.length === 0) break;
    if (scan.position >= end) return scan.position - end + 1;
    const headerOffset = scan.position;
    const token = bytes[headerOffset];
    const additionalInfo = token & 31;
    const majorType = token >>> 5;
    // Directly inside an open indefinite-length item: its children are not counted.
    const atIndefiniteLevel = innermost < 0;
    if (token === Token.Break) {
      if (!atIndefiniteLevel) return deferToDecoder(scan, headerOffset + 1);
      open.pop();
      scan.pending--;
      scan.position = headerOffset + 1;
      continue;
    }
    // Directly inside an indefinite-length string: only definite strings of its type.
    const openKind = -1 - innermost;
    if (atIndefiniteLevel && openKind <= Major.Text && (majorType !== openKind || additionalInfo === Info.Indefinite)) {
      return deferToDecoder(scan, headerOffset + 1);
    }
    // The decoder rejects an array, map or tag this deep, from its header
    // (after the checks before it, which the scan makes in the same order).
    const atDepthLimit = open.length > limits.maxDepth;
    let declared = 0; // items of a container opened here
    if (additionalInfo === Info.Indefinite) {
      if (majorType < Major.Bytes || majorType > Major.Map) return deferToDecoder(scan, headerOffset + 1);
      if (majorType >= Major.Array && atDepthLimit) return deferToDecoder(scan, headerOffset + 1);
      scan.position = headerOffset + 1;
    } else {
      if (additionalInfo > Info.EightBytes) return deferToDecoder(scan, headerOffset + 1); // reserved
      const headerSize = additionalInfo < 24 ? 1 : 1 + (1 << (additionalInfo - 24));
      const headerEnd = headerOffset + headerSize;
      if (headerEnd > end) return headerEnd - end;
      // Integers, simple values and floats are complete with their header;
      // their values are validated by the decoder, not here.
      const carriesLength = majorType > Major.Negative && majorType < Major.Simple;
      if (carriesLength && additionalInfo === Info.EightBytes && readUint32(bytes, headerOffset + 1) > 0x1fffff) {
        // A length beyond 2^53. The decoder reads all 8 argument bytes to
        // report integer-overflow, so they belong to the item.
        return deferToDecoder(scan, headerEnd);
      }
      scan.position = headerEnd;
      if (carriesLength) {
        const argument = readArgumentValue(bytes, headerOffset + 1, additionalInfo);
        if (majorType === Major.Bytes || majorType === Major.Text) {
          scan.position += argument; // skip the payload
        } else if (majorType === Major.Array) {
          // Same limit checks, in the same order, as the decoder: the error does
          // not depend on where chunk boundaries fall.
          if (argument > limits.maxArrayLength) fail('array-limit', headerOffset - start, 'Array exceeds maxArrayLength');
          if (atDepthLimit) return deferToDecoder(scan, headerEnd);
          declared = argument;
        } else if (majorType === Major.Map) {
          if (argument > limits.maxMapEntries) fail('map-limit', headerOffset - start, 'Map exceeds maxMapEntries');
          if (atDepthLimit) return deferToDecoder(scan, headerEnd);
          declared = 2 * argument;
        } else if (TypedArrayCodec.isTypedArrayTag(argument) && Tag.handlingOf(options, argument) === undefined) {
          // The decoder reads a typed-array tag's content itself: a definite
          // byte string, nothing counted toward maxDepth. Scan on from that
          // string, which stands in the tag's place.
          if (headerEnd >= end) {
            scan.position = headerOffset; // resume at the tag, to check its content
            return headerEnd - end + 1;
          }
          const content = bytes[headerEnd];
          if (content >>> 5 !== Major.Bytes || (content & 31) === Info.Indefinite) return deferToDecoder(scan, headerEnd + 1);
          continue;
        } else { // any other tag
          if (atDepthLimit) return deferToDecoder(scan, headerEnd);
          declared = 1; // its content
        }
      }
    }
    if (!atIndefiniteLevel) {
      open[open.length - 1] = innermost - 1;
      scan.pending--;
    }
    if (additionalInfo === Info.Indefinite) {
      open.push(-1 - majorType);
      scan.pending++; // its break
    } else if (declared > 0) {
      open.push(declared);
      scan.pending += declared;
    }
    if (scan.position - start + scan.pending > maxItemBytes) {
      fail('item-limit', 0, 'Item exceeds maxItemBytes');
    }
  }
  return scan.position > end ? scan.position - end : 0;
}

// ---------------------------------------------------------------- decoding

export function createSequenceDecoder(options: SequenceDecodeOptions = {}): SequenceDecoder {
  const maxItemBytes = options.maxItemBytes ?? DEFAULT_MAX_ITEM_BYTES;
  if (!Number.isSafeInteger(maxItemBytes) || maxItemBytes < 1) fail('item-limit', 0, 'Invalid maxItemBytes');
  const limits = containerLimits(options, 0);

  let streamOffset = 0;              // bytes pushed before the current chunk
  let failure: unknown;              // after an error the decoder stays failed
  let ended = false;
  let busy = false;
  // An item spanning chunks is collected here. A new buffer per spanning
  // item, so values borrowing from it stay valid.
  let assembly: Uint8Array | undefined;
  let filled = 0;
  let itemOffset = 0;                // stream offset where the spanning item starts
  const scan: ScanState = { position: 0, open: [], pending: 0, lookahead: 0 };

  /** Decode the item the scan just completed, bytes[start, scan.position). A
   * fault the scanner deferred is read from a copy with the padding it asked
   * for, so the decoder reaches the fault and reports it. Offsets are
   * relative to `start`. */
  function decodeScanned(bytes: Uint8Array, start: number): Value {
    if (scan.lookahead === 0) return readWhole(binary(bytes.subarray(start, scan.position)), options);
    const padded = new Uint8Array(scan.position - start + scan.lookahead);
    padded.set(bytes.subarray(start, scan.position));
    read(binary(padded), 0, options); // throws, at the fault or before it
    return fail('invalid-header', scan.position - start - 1, 'Malformed CBOR item');
  }

  function append(chunk: Uint8Array, start: number, end: number): void {
    const needed = filled + end - start;
    if (assembly === undefined || needed > assembly.length) {
      const larger = new Uint8Array(Math.max(needed, 2 * (assembly?.length ?? 0), ASSEMBLY_BLOCK));
      if (assembly !== undefined) larger.set(assembly.subarray(0, filled));
      assembly = larger;
    }
    assembly.set(chunk.subarray(start, end), filled);
    filled = needed;
  }

  /** Start assembling an item that runs past the end of the chunk. */
  function beginSpanning(chunk: Uint8Array, start: number): void {
    assembly = undefined;
    filled = 0;
    itemOffset = streamOffset + start;
    resetScan(scan, 0);
    append(chunk, start, chunk.length);
  }

  /** Feed the spanning item from `chunk`. Returns where in the chunk normal
   * decoding resumes (negative if the item ended in bytes appended earlier),
   * or chunk.length if the item is still incomplete. */
  function continueSpanning(chunk: Uint8Array, onValue: (value: Value) => void): number {
    let taken = 0;
    for (;;) {
      let needed: number;
      let value: Value | undefined;
      try {
        needed = scanItem(assembly!, 0, filled, scan, maxItemBytes, limits, options);
        if (needed === 0) value = decodeScanned(assembly!, 0);
      } catch (error) {
        throw atStreamOffset(error, itemOffset);
      }
      if (needed === 0) {
        const itemEnd = scan.position;
        const resumeAt = taken - (filled - itemEnd); // bytes past the item came from this chunk
        assembly = undefined;
        filled = 0;
        onValue(value!);
        return resumeAt;
      }
      if (taken === chunk.length) return chunk.length;
      const block = Math.min(chunk.length - taken, Math.max(needed, ASSEMBLY_BLOCK));
      append(chunk, taken, taken + block);
      taken += block;
    }
  }

  /** Decode items in place from the chunk. Only the last item can be cut off
   * by the chunk's end; it then moves to the spanning path. */
  function decodeInChunk(chunk: Uint8Array, offset: number, onValue: (value: Value) => void): void {
    const buffer = binary(chunk);
    while (offset < chunk.length) {
      if (chunk.length - offset < SCAN_AHEAD_BYTES) {
        resetScan(scan, offset);
        let needed: number;
        try {
          needed = scanItem(chunk, offset, chunk.length, scan, maxItemBytes, limits, options);
          if (needed === 0 && scan.lookahead > 0) decodeScanned(chunk, offset); // a fault: throws
        } catch (error) {
          throw atStreamOffset(error, streamOffset + offset);
        }
        if (needed > 0) {
          beginSpanning(chunk, offset);
          return;
        }
      }
      let value: Value;
      let next: number;
      try {
        [value, next] = read(buffer, offset, options);
      } catch (error) {
        if (!(error instanceof CborError && error.code === 'truncated')) throw atStreamOffset(error, streamOffset);
        // Probably cut off by the chunk's end. The scan settles it: either more
        // bytes are needed, or the item is complete (and decoding it reports
        // its real error, or it decodes and we carry on after it).
        beginSpanning(chunk, offset);
        const resumeAt = continueSpanning(NO_BYTES, onValue);
        if (assembly !== undefined) return;
        offset = chunk.length + resumeAt;
        continue;
      }
      if (next - offset > maxItemBytes) fail('item-limit', streamOffset + offset, 'Item exceeds maxItemBytes');
      offset = next;
      onValue(value);
    }
  }

  return {
    push(chunk, onValue) {
      if (failure !== undefined) throw failure;
      if (ended) throw new TypeError('push() after end()');
      if (busy) throw new TypeError('push() called from inside onValue');
      const bytes = binary(chunk).bytes; // validates the chunk type; a plain view of a Buffer
      busy = true;
      try {
        const start = assembly !== undefined ? continueSpanning(bytes, onValue) : 0;
        if (assembly === undefined) decodeInChunk(bytes, start, onValue);
        streamOffset += bytes.length;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        busy = false;
      }
    },
    end() {
      if (failure !== undefined) throw failure;
      ended = true;
      if (assembly !== undefined) {
        failure = new CborError('truncated', itemOffset, 'Stream ended inside a CBOR item');
        throw failure;
      }
    },
    get bufferedBytes() { return assembly === undefined ? 0 : filled; },
    get offset() { return streamOffset; },
  };
}

// ---------------------------------------------------------------- encoding

export interface SequenceEncodeOptions extends EncodeOptions {
  /** 0 (default): one owned chunk per value, for the lowest latency.
   * N > 0: values are written straight into chunks, and a chunk is emitted
   * once it holds at least N bytes, so chunks hold N to N + one value bytes. */
  readonly chunkBytes?: number;
}

export interface SequenceEncoder {
  push(value: Value, onChunk: (chunk: Uint8Array) => void): void;
  /** Emit any partially filled chunk. */
  flush(onChunk: (chunk: Uint8Array) => void): void;
}

export function createSequenceEncoder(options: SequenceEncodeOptions = {}): SequenceEncoder {
  const chunkBytes = options.chunkBytes ?? 0;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 0) throw new RangeError('Invalid chunkBytes');
  if (chunkBytes === 0) {
    return { push: (value, onChunk) => onChunk(encode(value, options)), flush: () => {} };
  }
  // Each emitted chunk is a fresh buffer that is never written again. It starts
  // at up to 64 KiB and grows as values arrive, so a large chunkBytes does not
  // allocate its full size up front.
  const initialBytes = Math.min(chunkBytes, 65536);
  const writeValue = writerFor(profileOf(options));
  let writer: Writer = createWriter(new Uint8Array(initialBytes), 0, true);
  const emit = (onChunk: (chunk: Uint8Array) => void): void => {
    const chunk = writer.bytes.subarray(0, writer.position);
    writer = createWriter(new Uint8Array(initialBytes), 0, true);
    onChunk(chunk);
  };
  return {
    push(value, onChunk) {
      const start = writer.position;
      try {
        writeValue(writer, value, 0);
      } catch (error) {
        writer.position = start; // an unsupported value leaves no partial bytes
        throw error;
      }
      if (writer.position >= chunkBytes) emit(onChunk);
    },
    flush(onChunk) {
      if (writer.position > 0) emit(onChunk);
    },
  };
}
