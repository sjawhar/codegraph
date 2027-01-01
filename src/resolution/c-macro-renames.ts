/**
 * What an object-like macro renames a C or C++ name to, in the files it
 * reaches: hiredis's sdscompat.h has `#define sds hisds`, so a `sds` member in
 * redis-cli.c, which includes it, is a `hisds`, whatever a namesake in
 * src/sds.h says. The preprocessor sees this and the parser doesn't.
 *
 * A macro with no parameters gets no node, so only the source says what one
 * does. The headers that write a rename, the members of the content class
 * c-rename-headers (content-classes.ts, ruling 199), are read once per
 * resolver, in one pass over their `define`s, into an index by macro name: a
 * name no header renames costs one lookup, however many files write it, and a
 * file added, deleted or edited outside the class reaches no reader. So are
 * the source files something includes (`#include "impl.c"`), which reach their
 * includers as a header does. A vendor's register maps can run to hundreds of
 * megabytes, so the pass stops at a budget, past which a name is left as
 * written. Any other source file reaches
 * itself alone, so it is read when a name in it is asked about, for its own
 * answers: the index is fixed once built, and no answer depends on which files
 * have asked. A rename counts where the translation unit from the asking file
 * has certainly defined it by that line (isCppMacroDefinedAt): a macro under a
 * flag no file sets, or written further down, renames nothing. Two renames of
 * one name that disagree (`#ifdef` arms) say nothing either.
 */
import type { ResolutionContext, UnresolvedRef } from './types';
import { cppIncludedSources, cppIncluders } from './cpp-includers';
import { directiveLines, isCppMacroDefinedAt } from './cpp-macro-visibility';
import { C_RENAME_HEADERS_CLASS, indexCRenames, isCRenameHeader, RENAME_LINE } from './c-macro-rename-text';
import { contentClassMembers } from './content-classes';

interface Memo {
  /** Macro name → the headers and included source files with a `#define` of it to one name (built on first use). */
  byName: Map<string, string[]> | null;
  /** A source file asked about → the names it renames itself. */
  own: Map<string, ReadonlySet<string>>;
  /** `file\0name` → what the name is renamed to there (null: nothing). */
  answers: Map<string, string | null>;
}

const MEMO = new WeakMap<ResolutionContext, Memo>();

export function clearCMacroRenames(context: ResolutionContext): void {
  MEMO.delete(context);
}

/**
 * Characters of the index one resolver reads for renames: redis has 2 MB of headers, rocksdb 9 MB, betaflight 109 MB.
 * Spent on the headers that write a rename, in path order, then on the included sources: a header that writes
 * none spends none of it, so under the budget every rename is read, and over it a fresh index and a keyed sync,
 * which read the same members in the same order, stop at the same file.
 */
const HEADER_SCAN_BUDGET = 16_000_000;

function memoFor(context: ResolutionContext): Memo {
  let memo = MEMO.get(context);
  if (!memo) MEMO.set(context, (memo = { byName: null, own: new Map(), answers: new Map() }));
  return memo;
}

/**
 * Ruling 190: a memo hit posts, for the reader that hits it, the reads that
 * filled the entry; a fill records its reads under (memo, key).
 */
function memoized<T>(context: ResolutionContext, memo: Map<string, T>, key: string, fill: () => T): T {
  if (memo.has(key)) {
    context.replayDependencyMemo?.(memo, key);
    return memo.get(key) as T;
  }
  const value = context.captureDependencyMemo ? context.captureDependencyMemo(memo, key, fill) : fill();
  memo.set(key, value);
  return value;
}

/** The index of every header's renames: one value per context, held by the Memo record under a fixed key. */
function renameIndex(memo: Memo, context: ResolutionContext): Map<string, string[]> {
  if (memo.byName) {
    context.replayDependencyMemo?.(memo, 'byName');
    return memo.byName;
  }
  const build = (): Map<string, string[]> => {
    const byName = new Map<string, string[]>();
    let budget = HEADER_SCAN_BUDGET;
    const read = (file: string): void => {
      const source = context.readFile(file);
      if (!source) return;
      indexCRenames(file, source, byName);
      budget -= source.length;
    };
    for (const file of contentClassMembers(context, C_RENAME_HEADERS_CLASS)) {
      if (budget <= 0) break;
      read(file);
    }
    for (const file of cppIncludedSources(context)) {
      if (budget <= 0) break;
      if (!isCRenameHeader(file)) read(file);
    }
    return byName;
  };
  return (memo.byName = context.captureDependencyMemo ? context.captureDependencyMemo(memo, 'byName', build) : build());
}

const NO_NAMES: ReadonlySet<string> = new Set();
const NO_FILES: readonly string[] = [];

/** What the source file `file` renames itself. */
function ownRenames(file: string, memo: Memo, context: ResolutionContext): ReadonlySet<string> {
  return memoized(context, memo.own, file, () => {
    const names = new Map<string, string[]>();
    indexCRenames(file, context.readFile(file) ?? '', names);
    return names.size > 0 ? new Set(names.keys()) : NO_NAMES;
  });
}

/** The one name `name` is renamed to at `line` of `file`, by the file or by what it includes. */
export function cMacroRename(
  name: string,
  file: string,
  line: number,
  language: UnresolvedRef['language'],
  context: ResolutionContext
): string | null {
  const memo = memoFor(context);
  const indexed = renameIndex(memo, context).get(name) ?? NO_FILES;
  const own = !isCRenameHeader(file) && ownRenames(file, memo, context).has(name);
  if (!own && indexed.length === 0) return null;
  const key = `${file}\0${name}`;
  const renamed = memoized(context, memo.answers, key, () => {
    const renames = new Set<string>();
    for (const candidate of own && !indexed.includes(file) ? [file, ...indexed] : indexed) {
      if (candidate !== file && !cppIncluders(candidate, context).has(file)) continue;
      for (const directive of directiveLines(context.readFile(candidate) ?? '')) {
        const m = RENAME_LINE.exec(directive);
        if (m?.[1] === name) renames.add(m[2]!);
      }
    }
    return renames.size === 1 ? [...renames][0]! : null;
  });
  return renamed !== null && isCppMacroDefinedAt(name, file, line, language, context) ? renamed : null;
}
