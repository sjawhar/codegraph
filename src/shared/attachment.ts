import { pathToFileURL } from 'node:url';
import type { SqliteDatabase } from '../db/sqlite-adapter';

export function attachImmutableBase(db: SqliteDatabase, filename: string): void {
  const url = pathToFileURL(filename);
  url.search = '?mode=ro&immutable=1';
  db.prepare('ATTACH DATABASE ? AS base').run(url.href);
}
