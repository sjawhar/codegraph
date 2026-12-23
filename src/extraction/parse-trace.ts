import { appendFileSync } from 'node:fs';

let failedTrace: string | undefined;

export function traceParse(filePath: string): void {
  const trace = process.env.CODEGRAPH_TRACE_PARSE;
  if (!trace || trace === failedTrace) return;
  try {
    appendFileSync(trace, `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`);
  } catch (error) {
    failedTrace = trace;
    process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

export function createParseTraceOnce(filePath: string): (() => void) | undefined {
  if (!process.env.CODEGRAPH_TRACE_PARSE) return undefined;
  let traced = false;
  return () => {
    if (traced) return;
    traced = true;
    traceParse(filePath);
  };
}
