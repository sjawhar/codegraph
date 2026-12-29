import { createHash, type Hash } from 'node:crypto';
import { appendFileSync, statSync, truncateSync } from 'node:fs';
import { getEnvironmentData, isMainThread, parentPort, setEnvironmentData } from 'node:worker_threads';

const PENDING_RECORDS = 'codegraph.pendingParseTraceRecords';

interface CompleteTrace {
  path: string;
  pending: Int32Array;
  workers: number;
  hash: Hash;
  bytes: number;
  finalized: boolean;
}

let completeTrace: CompleteTrace | undefined;
let failedTrace: string | undefined;
let onWorkerTeardownTimeout: (() => void) | undefined;

export function startParseTrace(abortOnWorkerTimeout?: () => void): void {
  const path = process.env.CODEGRAPH_TRACE_PARSE;
  if (!path) return;
  const pending = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  // Workers increment before sending. A dropped message leaves the count nonzero.
  setEnvironmentData(PENDING_RECORDS, pending);
  failedTrace = undefined;
  completeTrace = { path, pending, workers: 0, hash: createHash('sha256'), bytes: 0, finalized: false };
  onWorkerTeardownTimeout = abortOnWorkerTimeout;
}

/** Each trace-enabled worker holds a place until its exit event. */
export function trackParseTraceWorker(): (() => void) | undefined {
  const state = completeTrace;
  if (!state) return;
  if (state.finalized) {
    invalidateFooter(state, new Error('Parser worker started after trace completion'));
    return;
  }
  state.workers++;
  return () => { state.workers--; };
}

export function failParseTraceWorkerTeardown(workers: number): void {
  const state = completeTrace;
  if (!state) return;
  reportFailure(state.path, new Error(`Could not prove parser worker shutdown: ${workers} workers have not exited`));
  onWorkerTeardownTimeout?.();
}

function reportFailure(trace: string, error: unknown): void {
  failedTrace = trace;
  process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${error instanceof Error ? error.message : String(error)}\n`);
}

function invalidateFooter(state: CompleteTrace, error: unknown): void {
  reportFailure(state.path, error);
  try {
    truncateSync(state.path, state.bytes);
  } catch (error) {
    reportFailure(state.path, new Error('Could not remove the invalid parser trace footer', { cause: error }));
    process.exitCode = 1;
  }
}

function appendRecord(state: CompleteTrace, record: string): boolean {
  if (state.path === failedTrace) return false;
  if (state.finalized) {
    invalidateFooter(state, new Error('Late parser trace record after completion'));
    return false;
  }
  try {
    // One thread writes and hashes the same UTF-8 records in disk append order.
    appendFileSync(state.path, record);
    state.bytes += Buffer.byteLength(record);
    state.hash.update(record, 'utf8');
    return true;
  } catch (error) {
    reportFailure(state.path, error);
    return false;
  }
}

export function appendWorkerParseTrace(record: string): void {
  const state = completeTrace;
  if (state && appendRecord(state, record)) Atomics.sub(state.pending, 0, 1);
}

function traceParse(filePath: string): void {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return;
  try {
    const record = `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`;
    if (process.env.CODEGRAPH_TRACE_PARSE_COMPLETE !== '1') {
      appendFileSync(trace, record);
    } else if (isMainThread) {
      if (!completeTrace || completeTrace.path !== trace) throw new Error('Missing parser trace writer');
      appendRecord(completeTrace, record);
    } else {
      const pending = getEnvironmentData(PENDING_RECORDS);
      if (!(pending instanceof Int32Array) || !parentPort) throw new Error('Missing parser trace channel');
      Atomics.add(pending, 0, 1);
      parentPort.postMessage({ type: 'parse-trace', record });
    }
  } catch (error) {
    reportFailure(trace, error);
  }
}

/** Called by the CLI after the indexing action returns. */
export function completeParseTrace(): void {
  const state = completeTrace;
  if (!state || state.path === failedTrace || state.finalized) return;
  try {
    if (state.workers !== 0) throw new Error('Parser workers have not exited');
    const pending = Atomics.load(state.pending, 0);
    if (pending !== 0) throw new Error(`Parser trace delivery mismatch: ${pending} unaccounted worker records`);
    const written = statSync(state.path, { bigint: true, throwIfNoEntry: false })?.size ?? 0n;
    if (written !== BigInt(state.bytes)) throw new Error(`Expected ${state.bytes} parser trace bytes, found ${written}`);
    state.finalized = true;
    appendFileSync(state.path, `\0codegraph-parse-complete ${state.bytes} ${state.hash.digest('hex')}\n`);
  } catch (error) {
    if (state.finalized) invalidateFooter(state, error);
    else reportFailure(state.path, error);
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
