import { withoutLongRuns } from '../file-limits';

/**
 * What the resolver reads of a Go file's text when it looks at the file only
 * as the home of a declaration: its `package` clause, and the build constraint
 * above that clause. A body edit changes neither, so a reader that reads only
 * these posts `('go-header', goHeaderKey(file, header))` in place of
 * `('source', file)`, and the keyed sync touches that key only when the
 * target's text gives another header (dependency-selection.ts).
 */
export const GO_HEADER_KIND = 'go-header';

export interface GoFileHeader {
  /** The name of the first `package` clause in the first 500 lines, past block comments; null when there is none. */
  readonly clause: string | null;
  /**
   * The constraint lines go/build reads in the run of blank lines and line
   * comments at the top of the first 200 lines: `['go', expression]` for the
   * first `//go:build` line, else `['plus', ...]` for the `// +build` lines.
   * Empty when the file has neither.
   */
  readonly build: readonly string[];
}

/** The header of a Go file from its lines (null: the file could not be read). */
export function goFileHeader(lines: readonly string[] | null): GoFileHeader {
  return { clause: goClause(lines ?? []), build: goBuildLines(lines ?? []) };
}

function goClause(lines: readonly string[]): string | null {
  let comment = false;
  for (const line of lines.slice(0, 500)) {
    if (comment) {
      if (line.includes('*/')) comment = false;
      continue;
    }
    if (/^\s*\/\*/.test(line) && !line.includes('*/')) {
      comment = true;
      continue;
    }
    const m = /^\s*package\s+([A-Za-z_]\w*)/.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

function goBuildLines(lines: readonly string[]): readonly string[] {
  // The constraint comes before the package clause, after only blank lines and line comments.
  let goBuild: string | undefined;
  const plusBuild: string[] = [];
  for (const line of lines.slice(0, 200)) {
    // (Past a byte-order mark.)
    const text = (line.charCodeAt(0) === 0xfeff ? line.slice(1) : line).trim();
    if (text === '') continue;
    if (!text.startsWith('//')) break;
    const go = /^\/\/go:build\s+(.*)$/.exec(text);
    if (go && goBuild === undefined) goBuild = go[1];
    const plus = /^\/\/\s*\+build\s+(.*)$/.exec(text);
    if (plus) plusBuild.push(plus[1]!);
  }
  if (goBuild !== undefined) return ['go', goBuild];
  return plusBuild.length ? ['plus', ...plusBuild] : [];
}

/** The `go-header` posting key of `file` with `header`: the file, then every fact a header reader answers from. */
export function goHeaderKey(file: string, header: GoFileHeader): string {
  return JSON.stringify([file, header.clause, ...header.build]);
}

/** The `go-header` keys of `file` are the keys in [start, end) (the byte after `,` is `-`). */
export function goHeaderKeyRange(file: string): readonly [start: string, end: string] {
  const start = `${JSON.stringify([file]).slice(0, -1)},`;
  return [start, `${start.slice(0, -1)}-`];
}

/**
 * The header key the resolver would post for `file` with these bytes: the
 * text as its context's `readFile` returns it (null past the size limit, long
 * runs removed), split into lines as `getFileLines` splits it.
 */
export function goHeaderKeyOfBytes(file: string, bytes: Buffer | null): string {
  const text = bytes === null ? null : withoutLongRuns(bytes.toString('utf8'));
  return goHeaderKey(file, goFileHeader(text === null ? null : text.split(/\r?\n/)));
}
