/**
 * Content classes in a shared index (ruling 199; the registry is
 * resolution/content-classes.ts). A base stores each class's members in one
 * project_metadata row; a keyed sync derives the current members from that
 * row and the files that changed since the base, and its selection touches
 * ('content-class', id) for a changed file that now matches.
 */
import * as path from 'node:path';
import { readBoundedSourceSync, type BoundedSource } from '../file-limits';
import { comparePaths, CONTENT_CLASSES, contentClassesNamed, contentClassesOfBytes, contentClassesReadText } from '../resolution/content-classes';
import type { SqliteDatabase } from '../db/sqlite-adapter';

export const BASE_CONTENT_CLASSES = 'shared_base_content_classes';
const ROW_VERSION = 1;

/** Checks bytes read from the checkout against the witnessed input (snapshot.ts verifySourceReads). */
export type VerifyRead = (file: string, bytes: Buffer | null, indexed?: boolean, expectedSize?: number) => boolean;

/**
 * The classes an indexed file of the checkout is a member of now, from its
 * verified bytes; none for a file no class names, or one that is absent. A
 * file only path classes name is not read (the caller knows it is indexed).
 */
export function contentClassReader(root: string, verify: VerifyRead): (file: string) => string[] {
  return file => {
    if (!contentClassesNamed(file).length) return [];
    if (!contentClassesReadText(file)) return contentClassesOfBytes(file, null);
    let read: BoundedSource;
    try {
      read = readBoundedSourceSync(path.join(root, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    verify(file, read.bytes, true, read.stats.size);
    return contentClassesOfBytes(file, read.bytes);
  };
}

/** The base's row: every class's members among its indexed files, in path order. */
export function baseContentClasses(db: SqliteDatabase, classesOf: (file: string) => readonly string[]): string {
  const classes: Record<string, string[]> = Object.fromEntries(CONTENT_CLASSES.map(({ id }) => [id, []]));
  for (const { path: file } of db.prepare('SELECT path FROM files ORDER BY path').iterate() as Iterable<{ path: string }>) {
    for (const id of classesOf(file)) classes[id]!.push(file);
  }
  return JSON.stringify({ version: ROW_VERSION, classes });
}

/**
 * The members of each class for a keyed sync's stage, or undefined when the
 * base has no usable row (the resolver then scans). The base's members that
 * neither the prior overlay nor this sync replaced, and the files either of
 * them holds whose current text matches: the files changed since the base,
 * never the rest of the population.
 */
export function stageReplayContentClasses(db: SqliteDatabase,
  classesOf: (file: string) => readonly string[]): Map<string, string[]> | undefined {
  const row = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get(BASE_CONTENT_CLASSES) as { value: string } | undefined;
  if (!row) return undefined;
  let stored: { version?: unknown; classes?: Record<string, unknown> } | null;
  try { stored = JSON.parse(row.value); } catch { return undefined; }
  const classes = stored?.version === ROW_VERSION ? stored.classes : undefined;
  if (!classes || CONTENT_CLASSES.some(({ id }) => !Array.isArray(classes[id]) ||
      (classes[id] as unknown[]).some(file => typeof file !== 'string'))) return undefined;
  const replaced = db.prepare(`SELECT 1 FROM prior_overlay.mask_path WHERE path = @path
    UNION ALL SELECT 1 FROM prior_overlay.files WHERE path = @path
    UNION ALL SELECT 1 FROM temp.dependency_touched_file WHERE path = @path LIMIT 1`);
  const lists = new Map<string, string[]>();
  for (const { id } of CONTENT_CLASSES) {
    lists.set(id, (classes[id] as string[]).filter(file => replaced.get({ path: file }) === undefined));
  }
  const overlay = db.prepare(`SELECT path FROM main.files
    UNION SELECT f.path FROM prior_overlay.files f
      WHERE NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file p WHERE p.path = f.path)`).all() as Array<{ path: string }>;
  for (const { path: file } of overlay) {
    for (const id of classesOf(file)) lists.get(id)?.push(file);
  }
  for (const list of lists.values()) list.sort(comparePaths);
  return lists;
}
