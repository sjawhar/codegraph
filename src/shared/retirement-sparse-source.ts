import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { isMpegTransportStream, MPEG_TS_SNIFF_BYTES } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { seekSourceExtent, type RetirementReadMode } from './source-witness-linux';

const nul = Buffer.from([0]);
const endOfText = Buffer.from([0, 0]);
const readChunkBytes = 64 * 1024;

class TextObservation {
  private readonly decoder = new StringDecoder('utf8');
  private readonly hash = createHash('sha256').update('codegraph:retirement-text:v1\0');
  private zeroes = 0;
  private text: string[] | undefined;

  constructor(observeText: boolean) {
    this.text = observeText ? [] : undefined;
  }

  private flushZeroes(): void {
    if (this.zeroes === 0) return;
    const encoded = [0];
    while (this.zeroes >= 128) {
      encoded.push((this.zeroes % 128) + 128);
      this.zeroes = Math.floor(this.zeroes / 128);
    }
    encoded.push(this.zeroes);
    this.hash.update(Buffer.from(encoded));
    this.zeroes = 0;
  }

  private append(text: string): void {
    this.text?.push(text);
    const bytes = Buffer.from(text, 'utf8');
    let cursor = 0;
    while (cursor < bytes.length) {
      if (bytes[cursor] === 0) {
        this.zeroes++;
        cursor++;
        continue;
      }
      this.flushZeroes();
      const zero = bytes.indexOf(0, cursor);
      const end = zero === -1 ? bytes.length : zero;
      this.hash.update(bytes.subarray(cursor, end));
      cursor = end;
    }
  }

  bytes(bytes: Buffer): void {
    this.append(this.decoder.write(bytes));
  }

  hole(length: number): void {
    if (length === 0) return;
    // Some language probes require the complete text. Without materializing
    // holes, we cannot reuse those probes on a sparse file.
    this.text = undefined;
    this.bytes(nul);
    this.zeroes += length - 1;
  }

  finish(): { canonicalDigest: string; sourceText?: string } {
    this.append(this.decoder.end());
    this.flushZeroes();
    return { canonicalDigest: this.hash.update(endOfText).digest('hex'), sourceText: this.text?.join('') };
  }
}

/** The caller qualifies the mount and holds the same regular-file descriptor throughout the observation. */
export function readRetirementContent(
  fd: number, size: number, sniffTransport: boolean, observeText: boolean, mode: RetirementReadMode,
): {
  canonicalDigest: string;
  transportStream: boolean;
  sourceText?: string;
} {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SOURCE_FILE_SIZE_BYTES) {
    throw new Error('Source exceeds the retirement read limit');
  }
  const observation = new TextObservation(observeText);
  const prefix = sniffTransport ? Buffer.alloc(Math.min(size, MPEG_TS_SNIFF_BYTES)) : null;
  const chunk = Buffer.allocUnsafe(Math.min(size, readChunkBytes));
  let position = 0;
  while (position < size) {
    let end = size;
    if (mode === 'extents') {
      const start = seekSourceExtent(fd, position, 'data');
      if (start === undefined || (start !== null && (start < position || start >= size))) {
        throw new Error('Cannot verify the next source data range');
      }
      observation.hole((start ?? size) - position);
      if (start === null) break;
      const hole = seekSourceExtent(fd, start, 'hole');
      if (hole == null || hole <= start || hole > size) throw new Error('Cannot verify the next source hole');
      position = start;
      end = hole;
    }
    while (position < end) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
      if (read === 0) throw new Error('Source ended before its observed size');
      if (prefix && position < prefix.length) chunk.copy(prefix, position, 0, Math.min(read, prefix.length - position));
      observation.bytes(chunk.subarray(0, read));
      position += read;
    }
  }
  if (fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, size) !== 0) {
    throw new Error('Source grew during retirement verification');
  }
  return { ...observation.finish(), transportStream: prefix !== null && isMpegTransportStream(prefix) };
}
