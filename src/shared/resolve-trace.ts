import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, writeSync } from 'node:fs';

export function startResolutionTrace() {
  const filename = process.env.CODEGRAPH_TRACE_RESOLVE;
  if (!filename) return undefined;
  let fd: number;
  // An existing file is left untouched: an earlier run's trace must never read as this run's.
  try { fd = openSync(filename, 'wx', 0o600); } catch (failure) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    throw new Error(`CODEGRAPH_TRACE_RESOLVE names ${filename}, which cannot be created as a new resolve trace: ${reason}`,
      { cause: failure });
  }
  const { dev, ino } = fstatSync(fd);
  let bytes = 0;
  const append = (line: string): boolean => {
    try {
      const current = lstatSync(filename);
      if (current.dev !== dev || current.ino !== ino || current.size !== bytes) return false;
    } catch {
      return false;
    }
    const data = Buffer.from(line);
    try {
      // Each write is placed after the last whole line, so a cut-back trace has no gap.
      for (let done = 0; done < data.length;) done += writeSync(fd, data, done, data.length - done, bytes + done);
      bytes += data.length;
      return true;
    } catch {
      // A write cut short leaves part of a line: remove it, so a failed final
      // append leaves no final line (plan t3s Build (2); review of 9a6282cd,
      // Medium 8). If that fails too, the part has no newline, which the
      // trace's readers reject.
      try { ftruncateSync(fd, bytes); } catch { /* the trace stays incomplete */ }
      return false;
    }
  };

  const visited = new Set<string>();
  let complete = true;
  return {
    visit(path: string) {
      if (visited.has(path)) return;
      // A line with a delimiter or the completion prefix cannot represent a path.
      if (!path || /[\r\n]/.test(path) || path.startsWith('#complete ') || !append(`${path}\n`)) complete = false;
      else visited.add(path);
    },
    finish() {
      if (complete) append(`#complete ${visited.size}\n`);
    },
    close() {
      try { closeSync(fd); } catch { /* trace already closed */ }
    },
  };
}
