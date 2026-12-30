/**
 * SQLite Adapter
 *
 * Thin wrapper over Node's built-in `node:sqlite` (`DatabaseSync`), exposed
 * through a small better-sqlite3-shaped interface so the rest of the codebase
 * is storage-agnostic.
 *
 * CodeGraph ships with a bundled Node runtime, so `node:sqlite` (real SQLite,
 * with WAL + FTS5) is always available — there is no native build step and no
 * wasm fallback. When run from source instead, it requires Node >= 22.5.
 */

import { pathToFileURL } from 'node:url';
import { loadNodeSqlite, type NodeSqliteModule } from './node-sqlite';
import { hasLegacyFileExtension, legacyDatabaseUri, loadFtsScorer, loadLegacyFileExtension } from './fts-scorer';
import { toDatabaseOpenError } from './open-error';
import { toWslSharedIndexError } from './wsl-shared-index';
import { acquireLegacyDatabaseLease, type LegacyDatabaseLease } from '../directory';

export interface SqliteStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
  /**
   * Lazily yield result rows one at a time instead of materializing the whole
   * set with `all()`. Use for unbounded scans (e.g. every function/method node)
   * so memory stays O(1) in the row count rather than O(rows) — see #610, where
   * `all()`-ing every symbol on a dense project spiked the heap into an OOM.
   */
  iterate(...params: any[]): IterableIterator<any>;
  /**
   * From now on, hand each row over as an array of its values rather than an
   * object keyed by column, which is about a third cheaper to read. Returns the
   * column names, in array order, or undefined on a runtime that can't, whose
   * rows stay objects (Node before 22.16).
   */
  rowsAsArrays(): string[] | undefined;
}

export interface TransactionOptions {
  /**
   * Begin with `BEGIN IMMEDIATE`, taking the write lock up front, instead of a
   * deferred `BEGIN`. A connection that finds the lock taken then waits it out
   * (busy_timeout); a deferred transaction that has already read gets
   * SQLITE_BUSY at once when it comes to write, since SQLite will not wait for
   * a lock there. No effect when nested in an open transaction.
   */
  immediate?: boolean;
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(str: string, options?: { simple?: boolean }): any;
  transaction<T>(fn: (...args: any[]) => T, options?: TransactionOptions): (...args: any[]) => T;
  close(): void;
  /** Undefined without the native Linux check or when this connection did not request it. */
  hasMovedFromPath?(): boolean;
  readonly open: boolean;
  /** Undefined on a runtime without `isTransaction`; callers must then not memoize. */
  readonly inTransaction?: boolean;
  readonly replayStorage?: boolean;
}

type ReplayFunction<Args extends (number | string | null)[]> = (...args: Args) => number;
type NativeBackup = (source: unknown, destination: string) => Promise<number>;

/**
 * The active SQLite backend. Only one now (`node:sqlite`); kept as a named type
 * so `codegraph status` and the per-instance reporting have a stable shape.
 */
export type SqliteBackend = 'node-sqlite';

interface DatabaseOptions {
  readOnly?: boolean;
  trustedFtsScorer?: boolean;
  verifyLegacyFile?: boolean;
  mustExist?: boolean;
  immutable?: boolean;
  legacyLease?: LegacyDatabaseLease;
  /** Runs after native open and lease validation, before preparing any SQL. */
  afterOpen?: () => void;
}

/**
 * Wraps Node's built-in `node:sqlite` (`DatabaseSync`) to match the
 * better-sqlite3 interface the rest of the code expects.
 *
 * node:sqlite is real SQLite compiled into Node, so it supports WAL, FTS5,
 * mmap, and `@named` params natively — the only shims needed are the
 * better-sqlite3 conveniences node:sqlite omits: a `.pragma()` helper, a
 * `.transaction()` helper, and `open` (node:sqlite exposes `isOpen`).
 */
class NodeSqliteAdapter implements SqliteDatabase {
  private _db: any;
  private _txDepth = 0;
  private readonly _dbPath: string;
  private releaseLegacySidecar?: () => void;
  readonly hasMovedFromPath?: () => boolean;

  constructor(dbPath: string, opts?: DatabaseOptions) {
    this._dbPath = dbPath;
    const owned = opts?.legacyLease ? undefined : acquireLegacyDatabaseLease(dbPath, !opts?.readOnly);
    const lease = opts?.legacyLease ?? owned;
    this.releaseLegacySidecar = owned?.release;
    try {
      const anchored = /^\/proc\/self\/fd\/\d+\//.test(dbPath);
      const hasExtension = hasLegacyFileExtension();
      if (lease && !hasExtension) {
        throw new Error(`Cannot verify the SQLite retirement lock for ${dbPath}. Use the bundled Linux CodeGraph release.`);
      }
      if (anchored && !hasExtension) throw new Error('Cannot anchor SQLite to the locked overlay directory');
      const checkLegacyFile = Boolean(lease || opts?.verifyLegacyFile) && hasExtension;
      const { DatabaseSync } = loadNodeSqlite();
      lease?.revalidate();
      const uri = opts?.mustExist || opts?.immutable || anchored ? pathToFileURL(dbPath) : undefined;
      if (opts?.immutable) uri?.searchParams.set('immutable', '1');
      if (opts?.readOnly) uri?.searchParams.set('mode', 'ro');
      else if (opts?.mustExist) uri?.searchParams.set('mode', 'rw');
      if (anchored) uri?.searchParams.set('vfs', 'codegraph-guarded');
      const filename = lease
        ? legacyDatabaseUri(lease.anchoredFilename, lease.identity, opts?.readOnly, opts?.immutable)
        : uri?.href ?? dbPath;
      this._db = new DatabaseSync(filename, {
        readOnly: opts?.readOnly ?? false,
        allowExtension: Boolean(opts?.trustedFtsScorer || checkLegacyFile),
      });
      lease?.revalidate();
      if (opts?.afterOpen) {
        opts.afterOpen();
        lease?.revalidate();
      }
      if (checkLegacyFile) {
        loadLegacyFileExtension(this._db);
        const check = this.prepare('SELECT codegraph_legacy_file_has_moved() AS moved');
        this.hasMovedFromPath = () => check.get().moved !== 0;
      }
      if (opts?.trustedFtsScorer) {
        const available = this._db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS available").get().available;
        if (available) loadFtsScorer(this._db);
        else this._db.enableLoadExtension(false);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /**
   * What a failed call throws: the error itself, or — for a "disk I/O error"
   * on a WSL index that Windows CodeGraph shares — the actionable rewrite
   * (#995). Every open runs its PRAGMAs and first reads through the methods
   * below, and so does every later query. `iterate()` is left raw: a
   * row-by-row wrapper would tax the unbounded scans it exists for, and a
   * session reads through `get`/`all` long before it reaches one.
   */
  private failure(err: unknown): unknown {
    return toWslSharedIndexError(err, this._dbPath) ?? err;
  }

  get inTransaction(): boolean | undefined {
    return this._db.isTransaction;
  }

  get open(): boolean {
    return this._db.isOpen;
  }

  prepare(sql: string): SqliteStatement {
    // node:sqlite matches better-sqlite3's calling convention (variadic
    // positional args, or a single object for @named params), so params forward
    // through unchanged.
    let stmt: any;
    try {
      stmt = this._db.prepare(sql);
    } catch (err) {
      throw this.failure(err);
    }
    const failure = (err: unknown): unknown => this.failure(err);
    return {
      run(...params: any[]) {
        let r: any;
        try {
          r = stmt.run(...params);
        } catch (err) {
          throw failure(err);
        }
        return {
          changes: Number(r?.changes ?? 0),
          lastInsertRowid: r?.lastInsertRowid ?? 0,
        };
      },
      get(...params: any[]) {
        try {
          return stmt.get(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      all(...params: any[]) {
        try {
          return stmt.all(...params);
        } catch (err) {
          throw failure(err);
        }
      },
      iterate(...params: any[]) {
        return stmt.iterate(...params);
      },
      rowsAsArrays() {
        if (typeof stmt.setReturnArrays !== 'function' || typeof stmt.columns !== 'function') return undefined;
        stmt.setReturnArrays(true);
        return stmt.columns().map((column: { name: string }) => column.name);
      },
    };
  }

  exec(sql: string): void {
    try {
      this._db.exec(sql);
    } catch (err) {
      throw this.failure(err);
    }
  }

  pragma(str: string, options?: { simple?: boolean }): any {
    const trimmed = str.trim();
    // Write pragma ("key = value"): node:sqlite is real SQLite, so every pragma
    // (WAL, mmap, synchronous, …) applies as-is.
    if (trimmed.includes('=')) {
      this.exec(`PRAGMA ${trimmed}`);
      return;
    }
    // Read pragma. Default: the row object (e.g. { journal_mode: 'wal' }).
    // `{ simple: true }` returns just the single column value, like better-sqlite3.
    const row = this.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return row && typeof row === 'object' ? Object.values(row)[0] : row;
    }
    return row;
  }

  registerReplayFunction<Args extends (number | string | null)[]>(name: string, fn: ReplayFunction<Args>): void {
    this._db.function(name, fn);
  }

  transaction<T>(fn: (...args: any[]) => T, options?: TransactionOptions): (...args: any[]) => T {
    return (...args: any[]) => {
      // Nested call (a transaction()-wrapped helper invoked from inside another
      // transaction): run the body directly inside the enclosing transaction.
      // BEGIN would throw "cannot start a transaction within a transaction",
      // so no existing caller ever relied on nested rollback granularity —
      // flattening is behavior-preserving and free.
      if (this._txDepth > 0) {
        this._txDepth++;
        try {
          return fn(...args);
        } finally {
          this._txDepth--;
        }
      }
      this._db.exec(options?.immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
      this._txDepth = 1;
      try {
        const result = fn(...args);
        this._db.exec('COMMIT');
        return result;
      } catch (error) {
        // SQLITE_FULL and I/O failures may already have rolled back the
        // transaction. Keep the original failure for the caller in that case.
        if (this._db.isTransaction !== false) {
          try { this._db.exec('ROLLBACK'); }
          catch (rollbackError) { throw new AggregateError([error, rollbackError], 'SQLite transaction rollback failed'); }
        }
        throw error;
      } finally {
        this._txDepth = 0;
      }
    };
  }

  async backupTo(backup: NativeBackup, destination: string): Promise<void> {
    await backup(this._db, destination);
  }

  close(): void {
    // node:sqlite's DatabaseSync.close() throws if already closed; make it
    // idempotent to match better-sqlite3 (callers may close more than once).
    if (this._db?.isOpen) this._db.close();
    const release = this.releaseLegacySidecar;
    this.releaseLegacySidecar = undefined;
    release?.();
  }
}

export function registerReplayFunction<Args extends (number | string | null)[]>(
  db: SqliteDatabase, name: string, fn: ReplayFunction<Args>,
): void {
  if (!(db instanceof NodeSqliteAdapter)) throw new Error('Replay functions require a physical SQLite connection');
  db.registerReplayFunction(name, fn);
}

function nativeBackup(): NativeBackup | undefined {
  const sqlite: NodeSqliteModule & { backup?: NativeBackup } = loadNodeSqlite();
  return sqlite.backup;
}

export function canBackupDatabase(): boolean {
  return typeof nativeBackup() === 'function';
}

export async function backupDatabase(source: string, destination: string): Promise<void> {
  const backup = nativeBackup();
  if (!backup) throw new Error('This SQLite runtime cannot replace a WAL overlay. Use a bundled CodeGraph release.');
  const db = new NodeSqliteAdapter(source, { readOnly: true });
  try { await db.backupTo(backup, destination); } finally { db.close(); }
}

/**
 * Create a database connection backed by `node:sqlite`.
 *
 * Returns the active backend alongside the db so each `DatabaseConnection` can
 * report it per-instance — MCP can open multiple project DBs in one process, so
 * a process-global would race.
 */
export function createDatabase(dbPath: string, opts?: DatabaseOptions): { db: SqliteDatabase; backend: SqliteBackend } {
  try {
    return { db: new NodeSqliteAdapter(dbPath, opts), backend: 'node-sqlite' };
  } catch (error) {
    // A runtime without node:sqlite says so (NodeSqliteUnavailableError);
    // anything SQLite itself reported names its code and the path.
    throw toDatabaseOpenError(error, dbPath);
  }
}
