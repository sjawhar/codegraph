import { closeSync, fstatSync, lstatSync, openSync, writeFileSync } from 'node:fs';

export function startResolutionTrace() {
  const filename = process.env.CODEGRAPH_TRACE_RESOLVE;
  if (!filename) return undefined;
  let fd: number;
  try { fd = openSync(filename, 'wx', 0o600); } catch { return undefined; }
  const { dev, ino } = fstatSync(fd);
  let bytes = 0;
  const append = (line: string): boolean => {
    try {
      const current = lstatSync(filename);
      if (current.dev !== dev || current.ino !== ino || current.size !== bytes) return false;
      writeFileSync(fd, line);
      bytes += Buffer.byteLength(line);
      return true;
    } catch {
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
