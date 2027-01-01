/**
 * The renames one C or C++ file's text writes (`#define sds hisds`), from
 * that text alone: the one reading both the content class c-rename-headers
 * (content-classes.ts, ruling 199) and the rename index (c-macro-renames.ts)
 * make, so a header is a class member exactly when the index takes a rename
 * from it.
 */

/** The content class of the headers whose text writes a rename. */
export const C_RENAME_HEADERS_CLASS = 'c-rename-headers';

/** The file endings of the headers the rename index reads, in any letter case. */
export const C_RENAME_HEADERS: readonly string[] = ['.h', '.hh', '.hpp', '.hxx'];

/** Whether the rename index reads `file` as a header. */
export function isCRenameHeader(file: string): boolean {
  const name = file.toLowerCase();
  return C_RENAME_HEADERS.some(ending => name.endsWith(ending));
}

/** `#define sds hisds`, with a comment after it or none. */
export const RENAME_LINE = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+([A-Za-z_]\w*)[ \t]*(?:\/[/*].*)?\r?$/;

/** Add the renames `source` writes to the index, by a search for `define`: most of a file is no directive. */
export function indexCRenames(file: string, source: string, byName: Map<string, string[]>): void {
  for (let at = source.indexOf('define'); at >= 0; at = source.indexOf('define', at + 6)) {
    const next = source.charCodeAt(at + 6);
    if (next !== 32 && next !== 9) continue; // `defined(X)`
    const end = source.indexOf('\n', at);
    const line = source.slice(source.lastIndexOf('\n', at) + 1, end < 0 ? source.length : end);
    const m = RENAME_LINE.exec(line);
    if (!m) continue;
    const files = byName.get(m[1]!);
    if (!files) byName.set(m[1]!, [file]);
    else if (files[files.length - 1] !== file) files.push(file);
  }
}
