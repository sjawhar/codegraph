/**
 * Content classes in a shared index (rulings 199 and 203; the registry is
 * resolution/content-classes.ts). A base stores every class's members, one
 * row per member keyed by the class, so one class is read with one range
 * probe whatever the other classes hold; a keyed sync derives a class's
 * current members from those rows and the files changed since the base, and
 * its selection touches ('content-class', id) for each class a changed file
 * is in now.
 */
import * as path from 'node:path';
import { readBoundedSourceSync, type BoundedSource } from '../file-limits';
import {
  comparePaths, CONTENT_CLASSES, CONTENT_FAMILIES, contentClassesOfBytes, contentClassesReadText, contentFamilyOf,
  mayBeInContentClass,
} from '../resolution/content-classes';
import type { SqliteDatabase } from '../db/sqlite-adapter';

/** project_metadata key: which classes and families the base's member rows cover. */
export const BASE_CONTENT_CLASSES = 'shared_base_content_classes';
/** The base's member rows: (class id, path), the primary key. */
export const BASE_CONTENT_CLASS_MEMBERS = 'shared_base_content_class_members';
const INDEX_VERSION = 2;

/**
 * One class's base members that neither the prior overlay nor this sync replaced, in path order: a range
 * probe on the member table's primary key, then one primary-key probe of each of the three tables per
 * member (ruling 203 item 2), so the bytes read follow the class, not the family or the population. Runs on
 * a keyed sync's stage: `base` and `prior_overlay` attached, `temp.dependency_touched_file` made.
 */
export const BASE_MEMBER_LOOKUP = `SELECT m.path FROM base.${BASE_CONTENT_CLASS_MEMBERS} m WHERE m.class = ?
  AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = m.path)
  AND NOT EXISTS (SELECT 1 FROM prior_overlay.files f WHERE f.path = m.path)
  AND NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file t WHERE t.path = m.path)
  ORDER BY m.path`;

/** Checks bytes read from the checkout against the witnessed input (snapshot.ts verifySourceReads). */
export type VerifyRead = (file: string, bytes: Buffer | null, indexed?: boolean, expectedSize?: number) => boolean;

/**
 * The classes an indexed file of the checkout is in now, family keys'
 * classes included, from its verified bytes; none for a file no class names,
 * or one that is absent. A file only path classes name is not read.
 */
export function contentClassReader(root: string, verify: VerifyRead): (file: string) => string[] {
  return file => {
    if (!mayBeInContentClass(file)) return [];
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

/**
 * Write the base's member rows for every indexed file (their own
 * transaction) and return the project_metadata value that says what they
 * cover, for the seal transaction to write.
 */
export function sealBaseContentClasses(db: SqliteDatabase, classesOf: (file: string) => readonly string[]): string {
  db.exec(`CREATE TABLE ${BASE_CONTENT_CLASS_MEMBERS} (
    class TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (class, path)
  ) WITHOUT ROWID`);
  const put = db.prepare(`INSERT OR IGNORE INTO ${BASE_CONTENT_CLASS_MEMBERS} VALUES (?, ?)`);
  const files = (db.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map(row => row.path);
  db.transaction(() => {
    for (const file of files) for (const id of classesOf(file)) put.run(id, file);
  })();
  return JSON.stringify({ version: INDEX_VERSION, classes: CONTENT_CLASSES.map(({ id }) => id),
    families: CONTENT_FAMILIES.map(({ id }) => id) });
}

/** A keyed sync's members of one class, or undefined when the base cannot say (the resolver scans). */
export interface StagedContentClasses {
  members(id: string): readonly string[] | undefined;
}

/**
 * The members of each class for a keyed sync's stage, or undefined when the
 * base holds no member rows. A class's members: its base rows that neither
 * the prior overlay nor this sync replaced, and the files either of them
 * holds that are in it now (the files changed since the base, read once,
 * never the rest of the population).
 */
export function stageReplayContentClasses(db: SqliteDatabase,
  classesOf: (file: string) => readonly string[]): StagedContentClasses | undefined {
  const row = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get(BASE_CONTENT_CLASSES) as { value: string } | undefined;
  if (!row || !db.prepare("SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?").get(BASE_CONTENT_CLASS_MEMBERS)) {
    return undefined;
  }
  let index: { version?: unknown; classes?: unknown; families?: unknown } | null = null;
  try { index = JSON.parse(row.value); } catch { return undefined; }
  if (index?.version !== INDEX_VERSION || !Array.isArray(index.classes) || !Array.isArray(index.families)) return undefined;
  const classes = new Set(index.classes as unknown[]);
  const families = new Set(index.families as unknown[]);
  const lookup = db.prepare(BASE_MEMBER_LOOKUP);
  let changed: Map<string, string[]> | undefined;
  const lists = new Map<string, readonly string[]>();
  return {
    members(id) {
      const family = contentFamilyOf(id);
      if (family ? !families.has(family.id) : !classes.has(id)) return undefined;
      let list = lists.get(id);
      if (list) return list;
      if (!changed) {
        changed = new Map();
        const files = db.prepare(`SELECT path FROM main.files
          UNION SELECT f.path FROM prior_overlay.files f
            WHERE NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file p WHERE p.path = f.path)`).all() as Array<{ path: string }>;
        for (const { path: file } of files) {
          for (const member of classesOf(file)) {
            const found = changed.get(member);
            if (found) found.push(file);
            else changed.set(member, [file]);
          }
        }
      }
      list = [...(lookup.all(id) as Array<{ path: string }>).map(member => member.path), ...(changed.get(id) ?? [])].sort(comparePaths);
      lists.set(id, list);
      return list;
    },
  };
}
