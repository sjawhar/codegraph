import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
import * as path from 'node:path';

/** The parse trace's file, in the project's index directory (.codegraph/). */
export const PARSE_TRACE_FILE = 'parse-trace.log';

// Append, making the file when it is missing. Never through a link, and never
// waiting for a reader of a named pipe (ENXIO at once).
const OPEN = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
  (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * The parse trace of one indexing run. With CODEGRAPH_TRACE_PARSE=1 the run
 * appends the project-relative path of each file a parser starts on to
 * parse-trace.log in the project's index directory, which indexing never
 * reads. The run opens the file when it starts, making it if it is missing,
 * and closes it when it ends (close). A trace that cannot be written is
 * reported once as incomplete, and indexing goes on without it.
 */
export class ParseTrace {
  private fd: number | null = null;
  private reported = false;

  /**
   * The trace of a run that indexes into `indexDir`, or null when
   * CODEGRAPH_TRACE_PARSE is not 1. Any other value is reported, and no trace
   * is written.
   */
  static start(indexDir: string): ParseTrace | null {
    const value = process.env.CODEGRAPH_TRACE_PARSE;
    if (!value) return null;
    const file = path.join(indexDir, PARSE_TRACE_FILE);
    if (value !== '1') {
      process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: set it to 1 to write the trace to ${file}; this run wrote none\n`);
      return null;
    }
    return new ParseTrace(file);
  }

  private constructor(readonly file: string) {
    try {
      const fd = openSync(file, OPEN, 0o666);
      this.fd = fd;
      const stats = fstatSync(fd);
      // Another name for the same file could be a file of the project.
      if (!stats.isFile() || stats.nlink !== 1) throw new Error(`${file} is not a regular file with one name`);
    } catch (error) {
      this.fail(error);
    }
  }

  /** Appends `filePath`, the whole line. */
  readonly append = (filePath: string): void => {
    if (this.fd === null) return;
    const line = Buffer.from(`${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`);
    try {
      for (let written = 0; written < line.length;) {
        const count = writeSync(this.fd, line, written);
        if (count <= 0) throw new Error(`${this.file}: a write made no progress`);
        written += count;
      }
    } catch (error) {
      this.fail(error);
    }
  };

  /** What records a parse in this trace (createParseTraceOnce), or null when it cannot be written. */
  get recorder(): ((filePath: string) => void) | null {
    return this.fd === null ? null : this.append;
  }

  /** Ends the run's trace. */
  close(): void {
    const fd = this.fd;
    this.fd = null;
    if (fd === null) return;
    try {
      closeSync(fd);
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    const first = !this.reported;
    this.reported = true;
    this.close();
    if (first) process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${reasonOf(this.file, error)}\n`);
  }
}

function reasonOf(file: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  // A named pipe, socket or device opened without blocking, with no reader.
  if (code === 'ENXIO') return `${file} is not a regular file`;
  // O_NOFOLLOW on a link.
  if (code === 'ELOOP') return `${file} is a link, not a regular file`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * A callback that records `filePath` with `record` the first time it is
 * called, or null without a trace (ParseTrace.recorder).
 */
export function createParseTraceOnce(filePath: string, record: ((filePath: string) => void) | null): (() => void) | null {
  if (!record) return null;
  let traced = false;
  return () => {
    if (traced) return;
    traced = true;
    record(filePath);
  };
}

let current: (() => void) | null = null;

/**
 * Run `extract`, one file's extraction, with `onParse` as the callback that
 * traceParserEntry calls until it returns.
 */
export function withParseTrace<T>(onParse: (() => void) | null, extract: () => T): T {
  const previous = current;
  current = onParse;
  try {
    return extract();
  } finally {
    current = previous;
  }
}

/**
 * Called where a parser starts on the text of the file being extracted: a
 * WebAssembly grammar, the native kernel, or a reader of a markup or form
 * format. A file whose parser is not available reaches none of them, so the
 * trace leaves it out.
 */
export function traceParserEntry(): void {
  current?.();
}
