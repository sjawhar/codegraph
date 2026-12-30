import type { SqliteDatabase } from '../db/sqlite-adapter';

export type ResolutionDependency = readonly [kind: string, key: string, empty: boolean];

export type DerivedRead = {
  boundary: string;
  pass: string;
  lookupKind: string;
  lookupKey: string;
  partition: string;
  empty: boolean;
};

export const DEPENDENCY_POSTINGS = 'resolution_dependency_posting';
export const DERIVED_LOOKUP_POSTING_KIND = 'derived-lookup';
export const DERIVED_PARTITION_POSTING_KIND = 'derived-partition';
const DEPENDENCY_SEAL = 'resolution_dependency_seal';

type DependencySchema = 'main' | 'base' | 'prior_overlay';

/** Distinguish an older index from a damaged receipt on a current index. */
export function dependencyReceipt(db: SqliteDatabase, schema: DependencySchema): 'legacy' | 'damaged' | 'sealed' {
  const tables = db.prepare(`SELECT name FROM ${schema}.sqlite_schema
    WHERE type = 'table' AND name IN (?, ?)`).all(DEPENDENCY_POSTINGS, DEPENDENCY_SEAL);
  if (tables.length === 0) return 'legacy';
  if (tables.length !== 2) return 'damaged';
  return db.prepare(`SELECT 1 FROM ${schema}.${DEPENDENCY_SEAL} WHERE version = 1`).get() ? 'sealed' : 'damaged';
}

// Each field has a decimal code-unit count, a colon, UTF-16LE hex, and a
// closing colon. The ASCII form preserves NULs and lone surrogates.
function encodeDerivedFields(...fields: string[]): string {
  return fields.map(field => `${field.length}:${Buffer.from(field, 'utf16le').toString('hex')}:`).join('');
}

function decodeDerivedField(key: string, offset: number): [value: string, next: number] {
  const separator = key.indexOf(':', offset);
  const count = key.slice(offset, separator);
  const units = Number(count);
  if (separator < offset || !Number.isSafeInteger(units) || units < 0 || count !== String(units)) {
    throw new Error('Invalid derived dependency posting key length');
  }
  const end = separator + 1 + units * 4;
  if (key[end] !== ':') throw new Error('Invalid derived dependency posting key length');
  const hex = key.slice(separator + 1, end);
  if (/[^0-9a-f]/.test(hex)) throw new Error('Invalid derived dependency posting key data');
  return [Buffer.from(hex, 'hex').toString('utf16le'), end + 1];
}

type DerivedPostingKind = typeof DERIVED_LOOKUP_POSTING_KIND | typeof DERIVED_PARTITION_POSTING_KIND;

function derivedPostingRows(
  db: SqliteDatabase, schema: DependencySchema, kind: DerivedPostingKind, prefix: string,
): IterableIterator<{ key: string; empty: number }> {
  if (schema !== 'main' && schema !== 'base' && schema !== 'prior_overlay') {
    throw new Error('Invalid derived dependency posting schema');
  }
  // Advancing the final colon by one byte gives the exclusive upper bound
  // for the entire prefix in the existing binary primary key.
  const end = `${prefix.slice(0, -1)};`;
  return db.prepare(`SELECT key, empty FROM ${schema}.${DEPENDENCY_POSTINGS}
    WHERE kind COLLATE BINARY = ? AND key COLLATE BINARY >= ? AND key COLLATE BINARY < ? AND producer = 0
    ORDER BY key COLLATE BINARY`).iterate(kind, prefix, end);
}

/** Read one lookup's members from the named schema. The caller admits the receipt and applies masks. */
export function* seekDerivedReadsByLookup(
  db: SqliteDatabase, schema: DependencySchema, boundary: string, pass: string, lookupKind: string, lookupKey: string,
): IterableIterator<DerivedRead> {
  const prefix = encodeDerivedFields(boundary, pass, lookupKind, lookupKey);
  for (const { key, empty } of derivedPostingRows(db, schema, DERIVED_LOOKUP_POSTING_KIND, prefix)) {
    const [partition, end] = decodeDerivedField(key, prefix.length);
    if (end !== key.length) throw new Error('Invalid derived dependency lookup posting');
    yield { boundary, pass, lookupKind, lookupKey, partition, empty: Boolean(empty) };
  }
}

/** Read one partition's lookup memberships from the named schema. */
export function* seekDerivedReadsByPartition(
  db: SqliteDatabase, schema: DependencySchema, boundary: string, pass: string, partition: string,
): IterableIterator<DerivedRead> {
  const prefix = encodeDerivedFields(boundary, pass, partition);
  for (const { key, empty } of derivedPostingRows(db, schema, DERIVED_PARTITION_POSTING_KIND, prefix)) {
    const [lookupKind, next] = decodeDerivedField(key, prefix.length);
    const [lookupKey, end] = decodeDerivedField(key, next);
    if (end !== key.length) throw new Error('Invalid derived dependency partition posting');
    yield { boundary, pass, lookupKind, lookupKey, partition, empty: Boolean(empty) };
  }
}

function mutateDerivedPostings(db: SqliteDatabase, mutate: () => void): void {
  // The adapter flattens nested transactions. A savepoint keeps both posting
  // directions atomic even when a publication catches an error.
  db.exec('SAVEPOINT derived_dependency_postings');
  try {
    if (db.prepare(`SELECT 1 FROM main.${DEPENDENCY_SEAL} LIMIT 1`).get()) {
      throw new Error('Cannot mutate sealed derived dependency postings');
    }
    mutate();
    db.exec('RELEASE derived_dependency_postings');
  } catch (error) {
    if (db.inTransaction !== false) {
      try {
        db.exec('ROLLBACK TO derived_dependency_postings; RELEASE derived_dependency_postings');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Derived dependency posting rollback failed');
      }
    }
    throw error;
  }
}

function insertDerivedReads(db: SqliteDatabase, reads: Iterable<DerivedRead>, expectedPartition?: string): void {
  const put = db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} (kind, key, producer, empty) VALUES (?, ?, 0, ?)
    ON CONFLICT (kind, key, producer) DO UPDATE SET empty = 1
    WHERE excluded.empty = 1 AND ${DEPENDENCY_POSTINGS}.empty = 0`);
  for (const { boundary, pass, lookupKind, lookupKey, partition, empty } of reads) {
    const group = encodeDerivedFields(boundary, pass);
    const lookup = encodeDerivedFields(lookupKind, lookupKey);
    const partitionField = encodeDerivedFields(partition);
    const partitionPrefix = group + partitionField;
    if (expectedPartition !== undefined && partitionPrefix !== expectedPartition) {
      throw new Error('Derived dependency read belongs to a different partition');
    }
    put.run(DERIVED_LOOKUP_POSTING_KIND, group + lookup + partitionField, Number(empty));
    put.run(DERIVED_PARTITION_POSTING_KIND, partitionPrefix + lookup, Number(empty));
  }
}

/**
 * Add both directions before the base is sealed or inside overlay publication
 * after clearing its seal. A duplicate records a miss if any write has empty=true.
 */
export function writeDerivedReads(db: SqliteDatabase, reads: Iterable<DerivedRead>): void {
  mutateDerivedPostings(db, () => insertDerivedReads(db, reads));
}

function removeDerivedPartition(db: SqliteDatabase, boundary: string, pass: string, partition: string): void {
  // Finish the range seek before deleting from the same table.
  const previous = [...seekDerivedReadsByPartition(db, 'main', boundary, pass, partition)];
  const remove = db.prepare(`DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ? AND producer = 0`);
  const group = encodeDerivedFields(boundary, pass);
  const partitionField = encodeDerivedFields(partition);
  for (const { lookupKind, lookupKey } of previous) {
    const lookup = encodeDerivedFields(lookupKind, lookupKey);
    remove.run(DERIVED_LOOKUP_POSTING_KIND, group + lookup + partitionField);
    remove.run(DERIVED_PARTITION_POSTING_KIND, group + partitionField + lookup);
  }
}

/** Delete an unsealed main partition's memberships. The caller owns overlay masks and resealing. */
export function deleteDerivedReadsByPartition(db: SqliteDatabase, boundary: string, pass: string, partition: string): void {
  mutateDerivedPostings(db, () => removeDerivedPartition(db, boundary, pass, partition));
}

/** Replace an unsealed main partition's memberships atomically, including prior misses. */
export function replaceDerivedReadsByPartition(
  db: SqliteDatabase, boundary: string, pass: string, partition: string, reads: Iterable<DerivedRead>,
): void {
  mutateDerivedPostings(db, () => {
    removeDerivedPartition(db, boundary, pass, partition);
    insertDerivedReads(db, reads, encodeDerivedFields(boundary, pass, partition));
  });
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
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
          this.db.exec(`CREATE TRIGGER main.dependency_${table}_${operation.toLowerCase()}
            AFTER ${operation} ON ${table} BEGIN DELETE FROM ${DEPENDENCY_SEAL}; END;`);
        }
      }
    })();
  }
}
