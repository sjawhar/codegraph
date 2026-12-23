import { appendFileSync } from 'node:fs';

let failedTrace: string | undefined;

export function traceParse(filePath: string): void {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return;
  try {
    appendFileSync(trace, `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`);
  } catch (error) {
    failedTrace = trace;
    // A trace is diagnostic; a failed write must not replace parsed symbols with an error record.
    process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
