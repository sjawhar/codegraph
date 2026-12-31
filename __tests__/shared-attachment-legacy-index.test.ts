import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseConnection, getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachImmutableBase } from '../src/shared/attachment';

// SQLite's primary result code for a file it cannot open (https://www.sqlite.org/rescode.html#cantopen).
const SQLITE_CANTOPEN = 14;

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-attachment-legacy-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function attachOutcome(stage: SqliteDatabase, basePath: string) {
  try {
    attachImmutableBase(stage, basePath);
  } catch (error) {
    const { errcode, message } = error as Error & { errcode?: unknown };
    return { basePath, refused: true, primaryCode: Number(errcode) & 0xff, namesPath: message.includes(basePath) };
  }
  stage.exec('DETACH DATABASE base');
  return { basePath, refused: false };
}

// An immutable attach takes none of the retirement locks, so the bundled SQLite
// file layer must refuse it whenever the path names or resolves to a
// per-checkout index.
it.runIf(process.platform === 'linux')('refuses an immutable attach that reaches a per-checkout index and attaches a copy of its bytes', () => {
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(checkout);
  const legacy = getDatabasePath(checkout);
  DatabaseConnection.initialize(legacy).close();
  expect(fs.existsSync(`${legacy}-wal`)).toBe(false);
  const copy = path.join(root, 'base.db');
  fs.copyFileSync(legacy, copy);
  // A link elsewhere that resolves to the index.
  const alias = path.join(root, 'alias.db');
  fs.symlinkSync(legacy, alias);
  // An index path that is a link to the copy, which has another name.
  const linkedLegacy = getDatabasePath(path.join(root, 'linked-checkout'));
  fs.mkdirSync(path.dirname(linkedLegacy), { recursive: true });
  fs.symlinkSync(copy, linkedLegacy);

  const stage = createDatabase(path.join(root, 'stage.db')).db;
  try {
    const reached = [legacy, alias, linkedLegacy];
    expect(reached.map(basePath => attachOutcome(stage, basePath))).toEqual(reached.map(basePath =>
      ({ basePath, refused: true, primaryCode: SQLITE_CANTOPEN, namesPath: true })));
    expect(stage.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'base'").get()).toBeUndefined();

    attachImmutableBase(stage, copy);
    expect(stage.prepare("SELECT name FROM base.sqlite_schema WHERE type = 'table' AND name = 'nodes'").get())
      .toEqual({ name: 'nodes' });
  } finally {
    stage.close();
  }
});
