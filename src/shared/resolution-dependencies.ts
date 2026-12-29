import type { SqliteDatabase } from '../db/sqlite-adapter';

export type ResolutionDependency = readonly [kind: string, key: string, empty: boolean];

export const DEPENDENCY_POSTINGS = 'resolution_dependency_posting';
const DEPENDENCY_SEAL = 'resolution_dependency_seal';

type DependencySchema = 'main' | 'base' | 'prior_overlay';

const dependencySealOperations = ['INSERT', 'UPDATE', 'DELETE'] as const;
const triggerName = (table: string, operation: string) => `dependency_${table}_${operation.toLowerCase()}`;

export function hasDependencySealTriggers(db: SqliteDatabase, schema: DependencySchema, table: string): boolean {
  const trigger = db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? AND name = ?`);
  return dependencySealOperations.every(operation => trigger.get(table, triggerName(table, operation)));
}

/** Distinguish an older index from a damaged receipt on a current index. */
export function dependencyReceipt(db: SqliteDatabase, schema: DependencySchema): 'legacy' | 'damaged' | 'sealed' {
  const tables = db.prepare(`SELECT name FROM ${schema}.sqlite_schema
    WHERE type = 'table' AND name IN (?, ?)`).all(DEPENDENCY_POSTINGS, DEPENDENCY_SEAL);
  if (tables.length === 0) return 'legacy';
  if (tables.length !== 2) return 'damaged';
  return db.prepare(`SELECT 1 FROM ${schema}.${DEPENDENCY_SEAL} WHERE version = 1`).get() ? 'sealed' : 'damaged';
}

/** A modified receipt input can no longer prove a replay. */
export function invalidateDependencySealOnWrite(db: SqliteDatabase, table: string): void {
  for (const operation of dependencySealOperations) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS main.${triggerName(table, operation)}
      AFTER ${operation} ON ${table} BEGIN DELETE FROM ${DEPENDENCY_SEAL}; END;`);
  }
}

/** One occurrence's observations include empty answers and cached reads. */
export class ResolutionDependencyCapture {
  private active: { producer: number; deferred: boolean; dependencies: Map<string, ResolutionDependency> } | undefined;
  private readonly memoReads = new WeakMap<object, Map<string, readonly ResolutionDependency[]>>();
  private pending: Array<NonNullable<ResolutionDependencyCapture['active']>> = [];

  constructor(private readonly db: SqliteDatabase, private readonly compareBase?: () => boolean) {
    db.exec(`CREATE TABLE main.${DEPENDENCY_POSTINGS} (
      kind TEXT NOT NULL, key TEXT NOT NULL, producer INTEGER NOT NULL,
      empty INTEGER NOT NULL CHECK (empty IN (0, 1)),
      PRIMARY KEY (kind, key, producer)
    ) WITHOUT ROWID;
    CREATE TABLE main.${DEPENDENCY_SEAL} (version INTEGER PRIMARY KEY);`);
  }

  begin(producer: number | undefined, from: string, deferred = false): void {
    if (producer === undefined) return;
    this.active = { producer, deferred, dependencies: new Map() };
    this.read('node', from);
  }

  read(kind: string, key: string, empty = false): void {
    const reads = this.active?.dependencies;
    if (!reads) return;
    const address = `${kind}\0${key}`;
    if (empty || !reads.has(address)) reads.set(address, [kind, key, empty]);
  }

  end(executed: boolean): void {
    if (executed && this.active) this.pending.push(this.active);
    this.active = undefined;
  }

  captureMemo<T>(memo: object, key: string, read: () => T): T {
    const previous = this.active;
    if (!previous) return read();
    const current = { ...previous, dependencies: new Map<string, ResolutionDependency>() };
    this.active = current;
    try {
      const answer = read();
      let reads = this.memoReads.get(memo);
      if (!reads) this.memoReads.set(memo, (reads = new Map()));
      reads.set(key, [...current.dependencies.values()]);
      return answer;
    } finally {
      this.active = previous;
      for (const dependency of current.dependencies.values()) this.read(...dependency);
    }
  }

  replayMemo(memo: object, key: string): void {
    if (!this.active) return;
    const reads = this.memoReads.get(memo)?.get(key);
    if (!reads) {
      // An earlier pass warmed the memo outside an observed occurrence.
      this.read('scope', 'project');
      return;
    }
    for (const dependency of reads) this.read(...dependency);
  }

  flush(): void {
    if (this.pending.length === 0) return;
    const put = this.db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, ?, ?)`);
    const extend = this.db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, ?, ?)
      ON CONFLICT (kind, key, producer) DO UPDATE SET empty = 1 WHERE excluded.empty = 1`);
    const base = this.compareBase?.() && this.db.prepare(`SELECT kind, key, empty
      FROM base.${DEPENDENCY_POSTINGS} INDEXED BY resolution_dependency_by_producer WHERE producer = ?`);
    this.db.transaction(() => {
      for (const { producer, deferred, dependencies } of this.pending) {
        if (base && !deferred) {
          const stored = base.all(producer);
          if (stored.length === dependencies.size && stored.every(({ kind, key, empty }) =>
            dependencies.get(`${kind}\0${key}`)?.[2] === Boolean(empty))) continue;
        }
        const write = deferred ? extend : put;
        for (const [kind, key, empty] of dependencies.values()) write.run(kind, key, producer, Number(empty));
      }
    })();
    this.pending = [];
  }

  seal(tables: readonly string[] = []): void {
    this.flush();
    this.db.transaction(() => {
      this.db.exec(`CREATE INDEX main.resolution_dependency_by_producer
        ON ${DEPENDENCY_POSTINGS}(producer, kind, key);
      INSERT INTO main.${DEPENDENCY_SEAL} VALUES (1);`);
      // A missing posting is otherwise indistinguishable from a lookup with
      // no consumers. Validate integrity without scanning unrelated postings.
      for (const table of [DEPENDENCY_POSTINGS, ...tables]) {
        invalidateDependencySealOnWrite(this.db, table);
      }
    })();
  }
}
