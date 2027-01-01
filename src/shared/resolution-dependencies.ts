import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { InputOperation, InputWitness } from '../resolution/input-reader';
import { IncompatibleOrDamaged } from './replay-refusals';
import { UnprovedOverlayPatch } from './replay-patch-proof';
import { inputOperationKey } from './witnesses';

export type ResolutionDependency = readonly [kind: string, key: string, empty: boolean];
export type DependencySealTransaction = (statements: readonly string[]) => Promise<void>;

export type DerivedRead = {
  boundary: string;
  pass: string;
  lookupKind: string;
  lookupKey: string;
  partition: string;
  empty: boolean;
};

export const DEPENDENCY_POSTINGS = 'resolution_dependency_posting';
export const INPUT_OPERATION_POSTING_KIND = 'input-operation';
export const INPUT_OPERATION_OWNERSHIP_KEY = 'resolution_input_operation_ownership_v1';
/**
 * The producer of the resolver's framework-detection reads (`frameworkDetectionReads`): the
 * resolver's own detection and post-extract's detector partitions. No reference occurrence owns
 * them, and the keyed route proves them itself: its resolver detects again, the selection touches
 * `('framework-set', language)` for each language whose resolving frameworks differ, and each
 * detector partition re-runs on its own recorded reads. Producer 0 stays an unowned read.
 */
export const FRAMEWORK_DETECTION_PRODUCER = -1;
/**
 * The producer of the Python root discovery's reads (`pythonRootSetReads`): the build and tool
 * configs (`pyproject.toml`, `setup.cfg`, PYTHON_TOOL_CONFIGS) that place the roots, read for the
 * whole module index and for the root fingerprint. No reference occurrence owns them. The keyed
 * route proves them through ('python-root-set',''): the selection touches that key for a changed
 * config read (deriveChangedReaders), which re-resolves every reader of the root set and computes
 * the roots again; an operation posted here whose change leaves the key untouched stays unproved.
 * -2 and -3 are taken on other INFRA-6812 lines (go.mod layout, synthesis inputs).
 */
export const PYTHON_ROOT_SET_PRODUCER = -4;
/**
 * The producer of a synthesis pass's input reads (c3, D6), such as cFnPtr's include probes, read
 * while no reference occurrence records reads. The keyed route proves them as it proves
 * FRAMEWORK_DETECTION_PRODUCER's: the pass's captured reads and synthesis activity decide
 * whether the pass re-runs.
 */
export const SYNTHESIS_INPUT_PRODUCER = -3;
/**
 * The producer of the resolver's go.mod reads (`goModuleReads`, ReferenceResolver.nearestGoModule).
 * They are memoized per directory, so no reference occurrence owns them. The keyed route proves
 * them itself: each getGoPackageDir read posts `go-module-layout` keys for the modules its answer
 * came from, and the selection touches those keys for each changed go.mod (deriveChangedReaders).
 */
export const GO_MODULE_LAYOUT_PRODUCER = -2;
export const DERIVED_LOOKUP_POSTING_KIND = 'derived-lookup';
export const DERIVED_PARTITION_POSTING_KIND = 'derived-partition';
export const HIERARCHY_VISIBILITY_KIND = 'hierarchy-visibility';
export const HIERARCHY_LOOKUP_SEPARATOR = '\x1f';
export type HierarchyReadKind = 'extends' | 'supertype' | 'supertype-name';

/** JSON escapes control characters in lookup keys, leaving the separator unambiguous. */
export function hierarchyLookupKey(kind: HierarchyReadKind, key: string, language?: string): string {
  return JSON.stringify(kind === 'supertype-name' ? [kind, key, language] : [kind, key]);
}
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

const SEAL_OPERATIONS = ['INSERT', 'UPDATE', 'DELETE'] as const;

export interface DependencySealTrigger {
  name: string;
  table: string;
  operation: typeof SEAL_OPERATIONS[number];
}

/**
 * The triggers that `seal(tables)` creates: one per write operation on the
 * postings and on each sealed table. Each removes the seal row, so a write
 * after the seal cannot go unrecorded while all of them are in place.
 */
export function dependencySealTriggers(tables: readonly string[]): DependencySealTrigger[] {
  return [DEPENDENCY_POSTINGS, ...tables].flatMap(table => SEAL_OPERATIONS.map(operation =>
    ({ name: `dependency_${table}_${operation.toLowerCase()}`, table, operation })));
}

/** Add witnesses recorded outside the resolver before publishing the private base. */
export function sealBaseUnownedInputOperations(
  db: SqliteDatabase, witnesses: readonly InputWitness[], unowned: readonly InputWitness[],
): void {
  const unownedKeys = new Set(unowned.map(({ op }) => inputOperationKey(op)));
  db.transaction(() => {
    if (dependencyReceipt(db, 'main') !== 'sealed') throw new Error('Missing base dependency seal for resolver inputs');
    const put = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} (kind, key, producer, empty)
      SELECT @kind, @key, 0, 0
      WHERE @unowned OR NOT EXISTS (SELECT 1 FROM main.${DEPENDENCY_POSTINGS} WHERE kind = @kind AND key = @key)`);
    for (const { op } of witnesses) {
      const key = inputOperationKey(op);
      put.run({ kind: INPUT_OPERATION_POSTING_KIND, key, unowned: Number(op.profile === 'detection' || unownedKeys.has(key)) });
    }
    // Inserting a posting invalidates the existing seal through its trigger.
    db.exec(`INSERT OR IGNORE INTO main.${DEPENDENCY_SEAL} VALUES (1)`);
    db.prepare('INSERT INTO main.project_metadata VALUES (?, ?, ?)').run(INPUT_OPERATION_OWNERSHIP_KEY, '1', Date.now());
  })();
}

// Each field has a decimal code-unit count, a colon, UTF-16LE hex, and a
// closing colon. The ASCII form preserves NULs and lone surrogates.
function encodeDerivedFields(...fields: string[]): string {
  return fields.map(field => `${field.length}:${Buffer.from(field, 'utf16le').toString('hex')}:`).join('');
}

// `insertDerivedReads` is the only writer of these keys, so a key it would not
// write is a damaged posting (IncompatibleOrDamaged), not an edit shape.
function decodeDerivedField(key: string, offset: number): [value: string, next: number] {
  const separator = key.indexOf(':', offset);
  const count = key.slice(offset, separator);
  const units = Number(count);
  if (separator < offset || !Number.isSafeInteger(units) || units < 0 || count !== String(units)) {
    throw new IncompatibleOrDamaged('damaged-derived-dependency-posting');
  }
  const end = separator + 1 + units * 4;
  if (key[end] !== ':') throw new IncompatibleOrDamaged('damaged-derived-dependency-posting');
  const hex = key.slice(separator + 1, end);
  if (/[^0-9a-f]/.test(hex)) throw new IncompatibleOrDamaged('damaged-derived-dependency-posting');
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
    if (end !== key.length) throw new IncompatibleOrDamaged('damaged-derived-dependency-posting');
    yield { boundary, pass, lookupKind, lookupKey, partition, empty: Boolean(empty) };
  }
}

/** List the partitions that hold reads in one boundary and pass of the named schema. */
export function* listDerivedPartitions(
  db: SqliteDatabase, schema: DependencySchema, boundary: string, pass: string,
): IterableIterator<string> {
  const prefix = encodeDerivedFields(boundary, pass);
  let previous: string | undefined;
  // Rows sort by key, and the length-prefixed field keeps each partition's rows together.
  for (const { key } of derivedPostingRows(db, schema, DERIVED_PARTITION_POSTING_KIND, prefix)) {
    const [partition] = decodeDerivedField(key, prefix.length);
    if (partition !== previous) yield (previous = partition);
  }
}

/**
 * Whether the named schema holds any lookup of (boundary, pass, lookupKind): one
 * prefix seek, LIMIT 1, on a statement prepared once per call of this function.
 * Synthesis activity asks it before seeking a pass's touched addresses of a kind.
 */
export function derivedLookupKindSeek(db: SqliteDatabase, schema: DependencySchema) {
  if (schema !== 'main' && schema !== 'base' && schema !== 'prior_overlay') {
    throw new Error('Invalid derived dependency posting schema');
  }
  const first = db.prepare(`SELECT 1 FROM ${schema}.${DEPENDENCY_POSTINGS}
    WHERE kind COLLATE BINARY = ? AND key COLLATE BINARY >= ? AND key COLLATE BINARY < ? AND producer = 0 LIMIT 1`);
  return (boundary: string, pass: string, lookupKind: string): boolean => {
    const prefix = encodeDerivedFields(boundary, pass, lookupKind);
    return first.get(DERIVED_LOOKUP_POSTING_KIND, prefix, `${prefix.slice(0, -1)};`) !== undefined;
  };
}

/** Read one partition's lookup memberships from the named schema. */
export function* seekDerivedReadsByPartition(
  db: SqliteDatabase, schema: DependencySchema, boundary: string, pass: string, partition: string,
): IterableIterator<DerivedRead> {
  const prefix = encodeDerivedFields(boundary, pass, partition);
  for (const { key, empty } of derivedPostingRows(db, schema, DERIVED_PARTITION_POSTING_KIND, prefix)) {
    const [lookupKind, next] = decodeDerivedField(key, prefix.length);
    const [lookupKey, end] = decodeDerivedField(key, next);
    if (end !== key.length) throw new IncompatibleOrDamaged('damaged-derived-dependency-posting');
    yield { boundary, pass, lookupKind, lookupKey, partition, empty: Boolean(empty) };
  }
}

/** Each partition of one boundary in the named schema, once, in key order, with its pass. */
export function* seekDerivedPartitions(
  db: SqliteDatabase, schema: DependencySchema, boundary: string,
): IterableIterator<{ pass: string; partition: string }> {
  const prefix = encodeDerivedFields(boundary);
  let previous: string | undefined;
  for (const { key } of derivedPostingRows(db, schema, DERIVED_PARTITION_POSTING_KIND, prefix)) {
    const [pass, next] = decodeDerivedField(key, prefix.length);
    const [partition, end] = decodeDerivedField(key, next);
    // A partition's postings share the key up to its partition field, so they are adjacent.
    const member = key.slice(0, end);
    if (member === previous) continue;
    previous = member;
    yield { pass, partition };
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

/**
 * A copy of `text` that keeps no larger string alive. A key read from a file's
 * text (a name a regex captured) is a slice that holds the whole text, and a
 * batch keeps every reference's reads until it flushes them.
 */
export function ownedString(text: string): string {
  return (' ' + text).slice(1);
}

/**
 * One occurrence's reads, in the order it first made them, found by kind and
 * then key. A base build makes millions of reads: a lookup by one string joined
 * from kind and key built and hashed that string again on every read.
 */
class OccurrenceReads {
  private readonly byKind = new Map<string, Map<string, number>>();
  private readonly reads: ResolutionDependency[] = [];

  get size(): number {
    return this.reads.length;
  }

  /** Keep a read the first time; a later empty answer marks it empty. */
  add(kind: string, key: string, empty: boolean): void {
    let keys = this.byKind.get(kind);
    if (!keys) this.byKind.set(kind, (keys = new Map()));
    const at = keys.get(key);
    if (at === undefined) {
      const owned = ownedString(key);
      keys.set(owned, this.reads.length);
      this.reads.push([kind, owned, empty]);
    } else if (empty && !this.reads[at]![2]) {
      this.reads[at] = [kind, this.reads[at]![1], true];
    }
  }

  get(kind: string, key: string): ResolutionDependency | undefined {
    const at = this.byKind.get(kind)?.get(key);
    return at === undefined ? undefined : this.reads[at];
  }

  values(): IterableIterator<ResolutionDependency> {
    return this.reads.values();
  }
}

/** A posting to write: kind, key, producer, empty, and whether it extends a posting already written. */
type PostingWrite = [kind: string, key: string, producer: number, empty: number, extend: boolean];

/** Rows a flush hands SQLite in one statement. */
const POSTINGS_PER_STATEMENT = 64;

/** The postings table's key order: kind, key, producer. */
function comparePostingWrites(a: PostingWrite, b: PostingWrite): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return a[2] - b[2];
}

/** One occurrence's observations include empty answers and cached reads. */
export class ResolutionDependencyCapture {
  /** `detached`: a memo fill while no occurrence records reads (captureMemo); it keeps its reads and posts them to no producer. */
  private active: { producer: number; deferred: boolean; dependencies: OccurrenceReads; detached?: true } | undefined;
  private readonly memoReads = new WeakMap<object, Map<string, readonly ResolutionDependency[]>>();
  private readonly inputMemoReads = new WeakMap<object, Map<string, { keys: ReadonlySet<string>; complete: boolean }>>();
  private inputMemo?: { keys: Set<string>; complete: boolean };
  private unownedInputDepth = 0;
  private readonly unownedInputOperations = new Set<string>();
  /** Set inside frameworkDetectionReads, goModuleReads or pythonRootSetReads: the producer their input reads are posted under. */
  private provenProducer: number | undefined;
  private readonly provenOperations = new Map<number, Set<string>>();
  private synthesisInputDepth = 0;
  private readonly synthesisInputOperations = new Set<string>();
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
    this.active = { producer, deferred, dependencies: new OccurrenceReads() };
    this.read('node', from);
  }

  read(kind: string, key: string, empty = false): void {
    const reads = this.active?.dependencies;
    if (!reads) return;
    if (kind === INPUT_OPERATION_POSTING_KIND) this.inputMemo?.keys.add(key);
    reads.add(kind, key, empty);
  }

  readInputOperation(operation: InputOperation): void {
    this.readInputKey(inputOperationKey(operation), operation.profile === 'detection');
  }

  private readInputKey(key: string, unowned = false): void {
    if (unowned || this.unownedInputDepth) {
      this.unownedInputOperations.add(key);
    } else if (this.provenProducer !== undefined) {
      let keys = this.provenOperations.get(this.provenProducer);
      if (!keys) this.provenOperations.set(this.provenProducer, (keys = new Set()));
      keys.add(key);
    } else if (!this.active || !Number.isSafeInteger(this.active.producer) || this.active.producer <= 0) {
      (this.synthesisInputDepth ? this.synthesisInputOperations : this.unownedInputOperations).add(key);
      // A detached fill also keeps the operation for the producers that hit its entry.
      if (this.active?.detached && !unowned && !this.unownedInputDepth) this.read(INPUT_OPERATION_POSTING_KIND, key);
    } else {
      this.read(INPUT_OPERATION_POSTING_KIND, key);
    }
  }

  unownedInputReads<T>(read: () => T): T {
    this.unownedInputDepth++;
    try {
      return read();
    } finally {
      this.unownedInputDepth--;
    }
  }

  /**
   * Fill a memo whose readers each post the finer keys of the part they read, as every
   * Python lookup posts its module, directory, head, folder-suffix and root-set key
   * (observePythonLookup). The fill posts nothing for the reader that happens to be
   * active, so no reader carries the whole memo's reads (ruling 190), and its input
   * operations stay unowned.
   */
  unpostedMemoFill<T>(read: () => T): T {
    // With no active reader an input read is unowned (readInputKey), unless a proven
    // producer inside the fill reads it (the Python root discovery, PYTHON_ROOT_SET_PRODUCER).
    const active = this.active;
    this.active = undefined;
    try {
      return read();
    } finally {
      this.active = active;
    }
  }

  /** Post the input reads of framework detection under FRAMEWORK_DETECTION_PRODUCER. An unowned read stays unowned. */
  frameworkDetectionReads<T>(read: () => T): T {
    return this.provenReads(FRAMEWORK_DETECTION_PRODUCER, read);
  }

  /** Post the Python root discovery's input reads under PYTHON_ROOT_SET_PRODUCER. An unowned read stays unowned. */
  pythonRootSetReads<T>(read: () => T): T {
    return this.provenReads(PYTHON_ROOT_SET_PRODUCER, read);
  }

  /** Post the resolver's go.mod reads under GO_MODULE_LAYOUT_PRODUCER. An unowned read stays unowned. */
  goModuleReads<T>(read: () => T): T {
    return this.provenReads(GO_MODULE_LAYOUT_PRODUCER, read);
  }

  private provenReads<T>(producer: number, read: () => T): T {
    const outer = this.provenProducer;
    this.provenProducer = producer;
    try {
      return read();
    } finally {
      this.provenProducer = outer;
    }
  }

  /** Post a synthesis step's input reads that no occurrence owns under SYNTHESIS_INPUT_PRODUCER. */
  async synthesisInputReads<T>(read: () => Promise<T>): Promise<T> {
    this.synthesisInputDepth++;
    try {
      return await read();
    } finally {
      this.synthesisInputDepth--;
    }
  }

  captureInputMemo<T>(memo: object, key: string, read: () => T): T {
    const previous = this.inputMemo;
    const current = { keys: new Set<string>(), complete: true };
    this.inputMemo = current;
    try {
      const answer = read();
      let entries = this.inputMemoReads.get(memo);
      if (!entries) this.inputMemoReads.set(memo, (entries = new Map()));
      entries.set(key, current);
      return answer;
    } finally {
      this.inputMemo = previous;
      if (previous) {
        for (const operation of current.keys) previous.keys.add(operation);
        previous.complete &&= current.complete;
      }
      if (!current.complete) {
        for (const operation of current.keys) this.unownedInputOperations.add(operation);
      }
    }
  }

  replayInputMemo(memo: object, key: string): void {
    const saved = this.inputMemoReads.get(memo)?.get(key);
    if (!saved?.complete && this.inputMemo) this.inputMemo.complete = false;
    if (saved) {
      for (const operation of saved.keys) this.readInputKey(operation, !saved.complete);
    }
  }

  readHierarchy(kind: HierarchyReadKind, key: string, empty: boolean, language?: string): void {
    this.read(kind, key, empty);
    if (!this.active) return;
    this.read(HIERARCHY_VISIBILITY_KIND, hierarchyLookupKey(kind, key, language), empty);
  }

  end(executed: boolean): void {
    if (executed && this.active) this.pending.push(this.active);
    this.active = undefined;
  }

  captureMemo<T>(memo: object, key: string, read: () => T): T {
    const previous = this.active;
    // With no occurrence recording reads, the fill is detached: it keeps its
    // reads, input operations included, for the producers that hit the entry
    // (replayMemo) and posts them to none.
    const current = previous
      ? { ...previous, dependencies: new OccurrenceReads() }
      : { producer: 0, deferred: false, detached: true as const, dependencies: new OccurrenceReads() };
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

  /**
   * A read whose answer depends on `file`'s text only through the lookups that
   * `narrow(answer)` names (ResolutionContext.narrowSourceRead): the reads it
   * posts are kept, less `('source', file)`, and those lookups are posted for
   * the reader. A read that throws keeps every read it posted.
   */
  narrowSourceRead<T>(file: string, read: () => T, narrow: (answer: T) => readonly (readonly [kind: string, key: string])[]): T {
    const previous = this.active;
    if (!previous) return read();
    const current = { ...previous, dependencies: new OccurrenceReads() };
    this.active = current;
    let answer: T;
    let narrowed = false;
    try {
      answer = read();
      narrowed = true;
    } finally {
      this.active = previous;
      for (const dependency of current.dependencies.values()) {
        if (!narrowed || dependency[0] !== 'source' || dependency[1] !== file) this.read(...dependency);
      }
    }
    for (const [kind, key] of narrow(answer)) this.read(kind, key);
    return answer;
  }

  replayMemo(memo: object, key: string): void {
    const reads = this.memoReads.get(memo)?.get(key);
    if (!reads) {
      // No fill of this capture saved reads for the entry: it was filled through
      // a context without captureDependencyMemo, or by another capture. Its reads
      // have no key to post, so a hit that records reads refuses the keyed patch,
      // which then takes its recorded fallback (C2Review M2), rather than crash.
      if (this.inputMemo) this.inputMemo.complete = false;
      if (!this.active) return;
      throw new UnprovedOverlayPatch(`Dependency memo entry ${JSON.stringify(key)} was hit with no saved reads while an occurrence records reads`);
    }
    for (const dependency of reads) {
      if (dependency[0] === INPUT_OPERATION_POSTING_KIND) this.readInputKey(dependency[1]);
      else this.read(...dependency);
    }
  }

  flush(): void {
    if (this.pending.length === 0 && this.unownedInputOperations.size === 0 && this.provenOperations.size === 0 &&
      this.synthesisInputOperations.size === 0) return;
    const base = this.compareBase?.() && this.db.prepare(`SELECT kind, key, empty
      FROM base.${DEPENDENCY_POSTINGS} INDEXED BY resolution_dependency_by_producer WHERE producer = ?
      AND NOT (kind = '${HIERARCHY_VISIBILITY_KIND}' AND substr(key, -2) = char(31) || 'd')`);
    this.db.transaction(() => {
      const writes: PostingWrite[] = [];
      for (const key of this.unownedInputOperations) writes.push([INPUT_OPERATION_POSTING_KIND, key, 0, 0, true]);
      for (const [producer, keys] of this.provenOperations) {
        for (const key of keys) writes.push([INPUT_OPERATION_POSTING_KIND, key, producer, 0, true]);
      }
      for (const key of this.synthesisInputOperations) writes.push([INPUT_OPERATION_POSTING_KIND, key, SYNTHESIS_INPUT_PRODUCER, 0, true]);
      for (const { producer, deferred, dependencies } of this.pending) {
        // A memo may have recorded the same read in a different phase. Bind
        // the role to the occurrence doing the read or replaying the memo.
        const visibilitySuffix = `${HIERARCHY_LOOKUP_SEPARATOR}${deferred ? 'd' : 'r'}`;
        if (base && !deferred) {
          const stored = base.all(producer);
          if (stored.length === dependencies.size && stored.every(({ kind, key, empty }) => {
            const lookup = kind === HIERARCHY_VISIBILITY_KIND ? key.slice(0, -visibilitySuffix.length) : key;
            return dependencies.get(kind, lookup)?.[2] === Boolean(empty);
          })) continue;
        }
        for (const [kind, key, empty] of dependencies.values()) {
          const posting = kind === HIERARCHY_VISIBILITY_KIND ? key + visibilitySuffix : key;
          writes.push([kind, posting, producer, Number(empty), deferred]);
        }
      }
      // In the table's key order, consecutive rows land beside each other in
      // its B-tree. The sort is stable: writes of one posting keep their order.
      writes.sort(comparePostingWrites);
      this.writePostings(writes);
    })();
    this.pending = [];
    this.unownedInputOperations.clear();
    this.provenOperations.clear();
    this.synthesisInputOperations.clear();
  }

  /**
   * Write each run of plain or extending writes, many rows to a statement. A
   * plain write fails on a posting already written; an extending one marks it
   * empty when its own read was empty.
   */
  private writePostings(writes: readonly PostingWrite[]): void {
    const statements = new Map<string, SqliteStatement>();
    const statement = (rows: number, extend: boolean) => {
      const name = `${rows}${extend ? 'e' : 'p'}`;
      let prepared = statements.get(name);
      if (!prepared) {
        prepared = this.db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES ${Array(rows).fill('(?, ?, ?, ?)').join(', ')}${
          extend ? ' ON CONFLICT (kind, key, producer) DO UPDATE SET empty = 1 WHERE excluded.empty = 1' : ''}`);
        statements.set(name, prepared);
      }
      return prepared;
    };
    const params: Array<string | number> = new Array(4 * POSTINGS_PER_STATEMENT);
    for (let start = 0; start < writes.length;) {
      const extend = writes[start]![4];
      let end = start + 1;
      while (end < writes.length && writes[end]![4] === extend) end++;
      let at = start;
      if (end - at >= POSTINGS_PER_STATEMENT) {
        const many = statement(POSTINGS_PER_STATEMENT, extend);
        for (; at + POSTINGS_PER_STATEMENT <= end; at += POSTINGS_PER_STATEMENT) {
          for (let i = 0; i < POSTINGS_PER_STATEMENT; i++) {
            const [kind, key, producer, empty] = writes[at + i]!;
            params[4 * i] = kind;
            params[4 * i + 1] = key;
            params[4 * i + 2] = producer;
            params[4 * i + 3] = empty;
          }
          many.run(...params);
        }
      }
      // The rest in falling powers of two: a few statements, and few to prepare.
      for (let rows = POSTINGS_PER_STATEMENT / 2; at < end; rows /= 2) {
        if (end - at < rows) continue;
        const rest = new Array<string | number>(4 * rows);
        for (let i = 0; i < rows; i++) {
          const [kind, key, producer, empty] = writes[at + i]!;
          rest[4 * i] = kind;
          rest[4 * i + 1] = key;
          rest[4 * i + 2] = producer;
          rest[4 * i + 3] = empty;
        }
        statement(rows, extend).run(...rest);
        at += rows;
      }
      start = end;
    }
  }

  seal(tables: readonly string[] = [], write?: DependencySealTransaction): void | Promise<void> {
    this.flush();
    const statements = [`CREATE INDEX main.resolution_dependency_by_producer
      ON ${DEPENDENCY_POSTINGS}(producer, kind, key);
    INSERT INTO main.${DEPENDENCY_SEAL} VALUES (1);`];
    // A missing posting is otherwise indistinguishable from a lookup with
    // no consumers. Validate integrity without scanning unrelated postings.
    for (const { name, table, operation } of dependencySealTriggers(tables)) {
      statements.push(`CREATE TRIGGER main.${name}
          AFTER ${operation} ON ${table} BEGIN DELETE FROM ${DEPENDENCY_SEAL}; END;`);
    }
    if (write) return write(statements);
    this.db.transaction(() => {
      for (const sql of statements) this.db.exec(sql);
    })();
  }
}
