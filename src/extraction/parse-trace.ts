import { appendFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

let failedTrace: string | undefined;

function reportIncomplete(trace: string, reason: string): void {
  failedTrace = trace;
  process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${reason}\n`);
}

function traceParse(trace: string, filePath: string): void {
  if (trace === failedTrace) return;
  try {
    appendFileSync(trace, `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`);
  } catch (error) {
    reportIncomplete(trace, error instanceof Error ? error.message : String(error));
  }
}

/** `file` with every link on its path resolved, as far as the path exists: the file itself may not yet. */
function resolveLinks(file: string): string {
  const missing: string[] = [];
  let existing = path.resolve(file);
  for (;;) {
    try {
      return path.join(realpathSync.native(existing), ...missing.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(file);
      missing.push(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * The file that indexing the project at `projectRoot` appends its parse trace
 * to: CODEGRAPH_TRACE_PARSE, or null when that is unset, already failed, names
 * the project or a path inside it, or cannot be written.
 *
 * A trace inside the project would be a file of the project, which the next
 * sync could index, so writing it would change the graph it records. A trace
 * that cannot be written is found here, before indexing hands the file to its
 * parse workers, so the failure is reported once and not once by each worker.
 * Either is reported as incomplete, and indexing goes on.
 */
export function parseTraceFile(projectRoot: string): string | null {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return null;
  const relative = path.relative(resolveLinks(projectRoot), resolveLinks(trace));
  if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
    reportIncomplete(trace, `${trace} is inside the project being indexed (${projectRoot}); write the trace to a file outside it`);
    return null;
  }
  try {
    appendFileSync(trace, '');
  } catch (error) {
    reportIncomplete(trace, error instanceof Error ? error.message : String(error));
    return null;
  }
  return trace;
}

/**
 * A callback that appends `filePath` to `trace` the first time it is called,
 * or null without a trace file (parseTraceFile).
 */
export function createParseTraceOnce(filePath: string, trace: string | null): (() => void) | null {
  if (!trace) return null;
  let traced = false;
  return () => {
    if (traced) return;
    traced = true;
    traceParse(trace, filePath);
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
