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
  /** How the scanned bytes, `[start, position)`, are judged (see Verdict). */
  verdict: number;
  /** Zero bytes the decoder is given past position (see overLimit). */
  padding: number;
}

/** What the decoder makes of the scanned bytes. An item is judged as decode()
 * judges its first maxItemBytes bytes, so the error is the same wherever chunk
 * boundaries fall: */
const Verdict = {
  /** A whole item, within maxItemBytes: decode it. */
  Complete: 0,
  /** A malformed header, or a container too deep: decoding reports the error. */
  Fault: 1,
  /** More than maxItemBytes: item-limit, unless decoding finds an error first. */
  OverLimit: 2,
} as const;

function resetScan(scan: ScanState, position: number): void {
  scan.position = position;
  scan.open.length = 0;
  scan.open.push(1);
  scan.pending = 1;
  scan.verdict = Verdict.Complete;
  scan.padding = 0;
}

/** End the scan with a verdict on `[start, extentEnd)`: 0 if those bytes have
 * all arrived, otherwise how many more are needed. */
function settle(scan: ScanState, verdict: number, extentEnd: number, end: number, padding = 0): number {
  scan.verdict = verdict;
  scan.position = extentEnd;
  scan.padding = padding;
  scan.open.length = 0;
  scan.pending = 0;
  return extentEnd > end ? extentEnd - end : 0;
}

/** A malformed header, or a container too deep, which the decoder reports
 * itself. The scanned bytes run to just after the header (`headerEnd`,
 * including any argument bytes the decoder reads to find the fault), and on
 * for a byte per item still pending besides the one this header starts: before
 * reading a container's items, the decoder checks its declared length against
 * the bytes left, and the rest of the stream would have to hold those. They
 * are waited for, so if the stream ends first, the decoder judges what
 * arrived, as decode() would (`a1 ff` alone is truncated; `ff` alone is
 * invalid-header at once). As in place, at most maxItemBytes are read. */
function deferToDecoder(scan: ScanState, headerEnd: number, start: number, end: number, maxItemBytes: number): number {
  const needed = headerEnd + Math.max(0, scan.pending - 1);
  return settle(scan, Verdict.Fault, Math.min(needed, start + maxItemBytes), end);
}

/** The item needs more than maxItemBytes. Decoding its first maxItemBytes
 * bytes may still find an error before that, which is reported instead, as an
 * in-place decode would report it. When the header just read declares more
 * than fits (`ownEnd`, the end of its payload or the bytes its items need),
 * the decoder can't read past it, so it is given the bytes up to it and
 * padding for its enclosing containers' length checks: nothing more need
 * arrive. Otherwise the first maxItemBytes bytes are waited for. */
function overLimit(scan: ScanState, start: number, end: number, maxItemBytes: number, headerEnd: number, pendingBefore: number, ownEnd: number): number {
  if (ownEnd > start + maxItemBytes && ownEnd > headerEnd + pendingBefore) {
    return settle(scan, Verdict.OverLimit, headerEnd, end, pendingBefore);
  }
  return settle(scan, Verdict.OverLimit, start + maxItemBytes, end);
}

/** Bytes still needed before the scan can continue, or 0 when the item can be
 * judged (from `[start, scan.position)`, by scan.verdict). Error offsets are
 * relative to `start`. */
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
    const pendingBefore = scan.pending;
    // Directly inside an open indefinite-length item: its children are not counted.
    const atIndefiniteLevel = innermost < 0;
    if (token === Token.Break) {
      if (!atIndefiniteLevel) return deferToDecoder(scan, headerOffset + 1, start, end, maxItemBytes);
      open.pop();
      scan.pending--;
      scan.position = headerOffset + 1;
      continue;
    }
    // Directly inside an indefinite-length string: only definite strings of its type.
    const openKind = -1 - innermost;
    if (atIndefiniteLevel && openKind <= Major.Text && (majorType !== openKind || additionalInfo === Info.Indefinite)) {
      return deferToDecoder(scan, headerOffset + 1, start, end, maxItemBytes);
    }
    // The decoder rejects an array, map or tag this deep, from its header
    // (after the checks before it, which the scan makes in the same order).
    const atDepthLimit = open.length > limits.maxDepth;
    let declared = 0; // items of a container opened here
    let headerEnd = headerOffset + 1;
    if (additionalInfo === Info.Indefinite) {
      if (majorType < Major.Bytes || majorType > Major.Map) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
      if (majorType >= Major.Array && atDepthLimit) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
      scan.position = headerEnd;
    } else {
      if (additionalInfo > Info.EightBytes) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes); // reserved
      headerEnd = headerOffset + (additionalInfo < 24 ? 1 : 1 + (1 << (additionalInfo - 24)));
      if (headerEnd > end) return headerEnd - end;
      // Integers, simple values and floats are complete with their header;
      // their values are validated by the decoder, not here.
      const carriesLength = majorType > Major.Negative && majorType < Major.Simple;
      if (carriesLength && additionalInfo === Info.EightBytes && readUint32(bytes, headerOffset + 1) > 0x1fffff) {
        // A length beyond 2^53. The decoder reads all 8 argument bytes to
        // report integer-overflow, so they belong to the item.
        return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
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
          if (atDepthLimit) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
          declared = argument;
        } else if (majorType === Major.Map) {
          if (argument > limits.maxMapEntries) fail('map-limit', headerOffset - start, 'Map exceeds maxMapEntries');
          if (atDepthLimit) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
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
          if (content >>> 5 !== Major.Bytes || (content & 31) === Info.Indefinite) {
            return deferToDecoder(scan, headerEnd + 1, start, end, maxItemBytes);
          }
          continue;
        } else { // any other tag
          if (atDepthLimit) return deferToDecoder(scan, headerEnd, start, end, maxItemBytes);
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
      // What this header alone needs: its payload, or a byte per item it declares.
      const ownEnd = Math.max(scan.position, headerEnd + declared);
      return overLimit(scan, start, end, maxItemBytes, headerEnd, pendingBefore, ownEnd);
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
  const scan: ScanState = { position: 0, open: [], pending: 0, verdict: Verdict.Complete, padding: 0 };

  /** Judge the bytes the scan settled on, bytes[start, scan.position): decode
   * a complete item; for a fault or an item over maxItemBytes, decode them (with
   * any padding the scan asked for) to find the error. Offsets are relative to
   * `start`. */
  function decodeScanned(bytes: Uint8Array, start: number): Value {
    const scanned = bytes.subarray(start, scan.position);
    if (scan.verdict === Verdict.Complete) return readWhole(binary(scanned), options);
    let view = scanned;
    if (scan.padding > 0) {
      view = new Uint8Array(scanned.length + scan.padding);
      view.set(scanned);
    }
    try {
      read(binary(view), 0, options); // throws, at the fault or before it
    } catch (error) {
      // Cut off at maxItemBytes: the item needs more than that.
      const pastLimit = scan.verdict === Verdict.OverLimit || scanned.length >= maxItemBytes;
      if (!(pastLimit && error instanceof CborError && error.code === 'truncated')) throw error;
    }
    return fail('item-limit', 0, 'Item exceeds maxItemBytes');
  }

  /** The stream ended inside an item. What arrived is decoded (at most
   * maxItemBytes of it), as decode() would decode it: an error found there is
   * reported, wherever chunk boundaries fell. Otherwise the item was cut off,
   * or had already been shown to exceed maxItemBytes. */
  function endInsideItem(): unknown {
    try {
      read(binary(assembly!.subarray(0, Math.min(filled, maxItemBytes))), 0, options);
    } catch (error) {
      if (!(error instanceof CborError && error.code === 'truncated')) return atStreamOffset(error, itemOffset);
    }
    return scan.verdict === Verdict.OverLimit
      ? new CborError('item-limit', itemOffset, 'Item exceeds maxItemBytes')
      : new CborError('truncated', itemOffset, 'Stream ended inside a CBOR item');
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

  /** Start assembling an item that runs past `end`, from chunk[start, end). */
  function beginSpanning(chunk: Uint8Array, start: number, end: number): void {
    assembly = undefined;
    filled = 0;
    itemOffset = streamOffset + start;
    resetScan(scan, 0);
    append(chunk, start, end);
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
    // An item is read from at most maxItemBytes bytes, as the scan would
    // gather it. In a chunk longer than that, the view ends no further than
    // maxItemBytes past the item, and is widened when an item reaches its end.
    let view = binary(chunk);
    let viewEnd = chunk.length;
    while (offset < chunk.length) {
      if (chunk.length - offset < SCAN_AHEAD_BYTES) {
        resetScan(scan, offset);
        let needed: number;
        try {
          needed = scanItem(chunk, offset, chunk.length, scan, maxItemBytes, limits, options);
          if (needed === 0 && scan.verdict !== Verdict.Complete) decodeScanned(chunk, offset); // throws
        } catch (error) {
          throw atStreamOffset(error, streamOffset + offset);
        }
        if (needed > 0) {
          beginSpanning(chunk, offset, chunk.length);
          return;
        }
      }
      if (viewEnd - offset > maxItemBytes) {
        viewEnd = offset + maxItemBytes;
        view = binary(chunk.subarray(0, viewEnd));
      }
      let value: Value;
      let next: number;
      try {
        [value, next] = read(view, offset, options);
      } catch (error) {
        if (!(error instanceof CborError && error.code === 'truncated')) throw atStreamOffset(error, streamOffset);
        if (viewEnd < chunk.length && viewEnd < offset + maxItemBytes) {
          viewEnd = Math.min(chunk.length, offset + maxItemBytes);
          view = binary(chunk.subarray(0, viewEnd));
          continue;
        }
        // Cut off by the chunk's end, or by maxItemBytes. The scan settles it:
        // more bytes are needed, or the item can be judged (decoding it reports
        // its error, or it decodes and we carry on after it). The scan takes
        // the rest of the chunk in blocks, only as far as it needs.
        const taken = Math.min(chunk.length, offset + ASSEMBLY_BLOCK);
        beginSpanning(chunk, offset, taken);
        const resumeAt = continueSpanning(chunk.subarray(taken), onValue);
        if (assembly !== undefined) return;
        offset = taken + resumeAt;
        continue;
      }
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
        failure = endInsideItem();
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
