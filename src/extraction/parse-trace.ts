import { appendFileSync, statSync } from 'node:fs';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';

let failedTrace: string | undefined;
const TRACE_BYTES = 'codegraph.parseTraceBytes';

export function startParseTrace(): void {
  if (process.env.CODEGRAPH_TRACE_PARSE) {
    // New parser workers inherit this same counter from the command.
    setEnvironmentData(TRACE_BYTES, new BigUint64Array(new SharedArrayBuffer(BigUint64Array.BYTES_PER_ELEMENT)));
  }
}

function traceBytes(): BigUint64Array {
  const bytes = getEnvironmentData(TRACE_BYTES);
  if (!(bytes instanceof BigUint64Array)) throw new Error('Missing parser byte counter');
  return bytes;
}

function reportFailure(trace: string, error: unknown): void {
  failedTrace = trace;
  process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${error instanceof Error ? error.message : String(error)}\n`);
}

function traceParse(filePath: string): void {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return;
  try {
    const record = `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`;
    if (process.env.CODEGRAPH_TRACE_PARSE_COMPLETE === '1') {
      // Count the producer's record before the append, even if writing fails.
      Atomics.add(traceBytes(), 0, BigInt(Buffer.byteLength(record)));
    }
    appendFileSync(trace, record);
  } catch (error) {
    reportFailure(trace, error);
  }
}

/** Called by the CLI after the indexing action returns. */
export function completeParseTrace(): void {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return;
  try {
    const bytes = Atomics.load(traceBytes(), 0);
    const written = statSync(trace, { bigint: true, throwIfNoEntry: false })?.size ?? 0n;
    if (written !== bytes) throw new Error(`Expected ${bytes} parser trace bytes, found ${written}`);
    appendFileSync(trace, `\0codegraph-parse-complete ${bytes}\n`);
  } catch (error) {
    reportFailure(trace, error);
  }
}

export function createParseTraceOnce(filePath: string): (() => void) | null {
  if (!process.env.CODEGRAPH_TRACE_PARSE) return null;
  let traced = false;
  return () => {
    if (traced) return;
    traced = true;
    traceParse(filePath);
  };
}
