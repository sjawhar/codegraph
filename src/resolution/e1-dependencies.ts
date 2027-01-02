import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { threadId } from 'node:worker_threads';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge, Node, UnresolvedReference } from '../types';
import type { ResolvedRef, ResolutionContext, UnresolvedRef } from './types';

export const E1_OUTPUT = process.env.CODEGRAPH_E1_DEPENDENCIES;

export interface E1Edge {
  targetId: string;
  kind: Edge['kind'];
  line: number | null;
  column: number | null;
}

type Answer = [view: string, count: number, digest: string];

export interface E1Row {
  id: number;
  sourceId: string;
  file: string;
  line: number;
  column: number;
  kind: UnresolvedReference['referenceKind'];
  name: string;
  keys: string[][];
  negative: number[];
  /** Candidate observations as [key index, view, count, ordered digest]. */
  answers?: [number, ...Answer][];
  escapes: string[];
  targetId: string | null;
  edges: E1Edge[];
  candidates?: string[];
}

type Counts = Record<string, number>;

export interface E1Batch {
  rows: E1Row[];
  counts: Counts;
}

function add(counts: Counts, key: string, amount = 1): void {
  counts[key] = (counts[key] ?? 0) + amount;
}

export function mergeE1Counts(into: Counts, source: Counts): void {
  for (const [key, count] of Object.entries(source)) add(into, key, count);
}

function fileKey(file: string): string {
  return path.posix.normalize(file.replace(/\\/g, '/')).replace(/^\.$/, '');
}

export function e1Folder(file: string): string {
  return fileKey(path.posix.dirname(fileKey(file)));
}

const MAX_READS_PER_REFERENCE = 1024;
const UNSUPPORTED_FAMILIES = new Set([
  'node-id', 'qualified-name', 'hierarchy-node', 'hierarchy-name', 'node-kind',
  'language-kind', 'file-inventory', 'directory-inventory', 'context', 'non-go-node',
]);

class Reads {
  keys = new Map<string, { key: string[]; negative: boolean; answers?: Answer[] }>();
  escapes = new Set<string>();

  key(key: string[], negative = false, answer?: Answer): void {
    const id = JSON.stringify(key);
    let entry = this.keys.get(id);
    if (!entry) {
      if (this.keys.size >= MAX_READS_PER_REFERENCE) {
        e1Count('unsupported:key-limit');
        return;
      }
      entry = { key, negative };
      this.keys.set(id, entry);
    }
    entry.negative ||= negative;
    if (answer) {
      const answers = entry.answers ??= [];
      if (!answers.some((seen) => seen[0] === answer[0] && seen[1] === answer[1] && seen[2] === answer[2])) {
        if (answers.length < 32) answers.push(answer);
        else e1Count('unsupported:answer-limit');
      }
    }
  }

  escape(file: string): void {
    if (this.escapes.size < MAX_READS_PER_REFERENCE || this.escapes.has(file)) this.escapes.add(file);
    else e1Count('unsupported:escape-limit');
  }

  merge(reads: Reads): void {
    for (const { key, negative, answers } of reads.keys.values()) {
      this.key(key, negative);
      if (answers) for (const answer of answers) this.key(key, negative, answer);
    }
    for (const file of reads.escapes) this.escape(file);
  }

  snapshot(file: string): Pick<E1Row, 'keys' | 'negative' | 'escapes' | 'answers'> {
    const keys: string[][] = [];
    const negative: number[] = [];
    const answers: NonNullable<E1Row['answers']> = [];
    for (const entry of this.keys.values()) {
      if (entry.negative) negative.push(keys.length);
      if (entry.answers) for (const answer of entry.answers) answers.push([keys.length, ...answer]);
      keys.push(entry.key);
    }
    return { keys, negative, escapes: [...this.escapes].filter((other) => other !== file).sort(), answers };
  }
}

interface Attempt {
  reads: Reads;
  counts: Counts;
  file: string;
  sourceAs?: string;
  nameAs?: string;
  filesAs?: boolean;
  memo?: Reads;
}

// A resolver thread runs one synchronous attempt at a time, including while its
// enclosing batch yields. Worker threads have their own module state.
let active: Attempt | undefined;

export function e1Count(name: string): void {
  if (active) add(active.counts, name);
}

export function e1Attempt(
  batch: E1Batch,
  raw: UnresolvedReference,
  ref: UnresolvedRef,
  resolve: () => ResolvedRef | null,
): ResolvedRef | null {
  if (ref.rowId === undefined) throw new Error('E1 Go attempt has no database row ID');
  const file = fileKey(ref.filePath);
  const previous = active;
  const reads = new Reads();
  active = { reads, counts: batch.counts, file };
  try {
    const result = resolve();
    batch.rows.push({
      id: ref.rowId, sourceId: ref.fromNodeId, file, line: ref.line, column: ref.column,
      kind: ref.referenceKind, name: ref.referenceName, candidates: raw.candidates,
      ...reads.snapshot(file), targetId: result?.targetNodeId ?? null, edges: [],
    });
    return result;
  } finally {
    active = previous;
  }
}

export function e1Key(key: string[], negative = false, answer?: Answer): void {
  if (!active) return;
  if (key[0] && UNSUPPORTED_FAMILIES.has(key[0])) {
    add(active.counts, `unsupported:${key[0]}`);
  }
  active.reads.key(key, negative, answer);
  active.memo?.key(key, negative, answer);
}

export function e1Value(key: string[], view: string, value: unknown, negative = value == null): void {
  if (!active) return;
  const digest = createHash('sha256').update(JSON.stringify(value ?? (value === null ? null : ['undefined']))).digest('base64url');
  e1Key(key, negative, [view, negative ? 0 : 1, digest]);
}

const nodeDigests = new WeakMap<readonly Node[], { digest: string; nonGo: number }>();

function e1Candidates(key: string[], view: string, nodes: readonly Node[]): void {
  let evidence = nodeDigests.get(nodes);
  if (!evidence) {
    const hash = createHash('sha256');
    let nonGo = 0;
    for (const node of nodes) {
      if (node.language !== 'go') nonGo++;
      const signature = view === 'package-candidates' && (node.kind === 'variable' || node.kind === 'constant')
        ? undefined : node.signature;
      hash.update(JSON.stringify([node.filePath, node.language, node.kind, node.name, node.qualifiedName, node.isExported, signature]));
      hash.update('\n');
    }
    evidence = { digest: hash.digest('base64url'), nonGo };
    nodeDigests.set(nodes, evidence);
  }
  if (active && evidence.nonGo > 0) add(active.counts, 'non-go-candidates', evidence.nonGo);
  e1Key(key, nodes.length === 0, [view, nodes.length, evidence.digest]);
}
/** Raw reads post their file even on a memo hit or a failed probe. */
export function e1Escape(file: string, kind: 'source' | 'position' = 'source'): void {
  if (!active) return;
  const normalized = fileKey(file);
  if (active.sourceAs === normalized) return;
  if (normalized !== active.file) add(active.counts, `cross-file:${kind}`);
  active.reads.escape(normalized);
  active.memo?.escape(normalized);
}

export function e1SourceAs<T>(file: string, read: () => T): T {
  if (!active) return read();
  const previous = active.sourceAs;
  active.sourceAs = fileKey(file);
  try { return read(); } finally { active.sourceAs = previous; }
}

/** A stock global lookup filtered immediately to one package by its caller. */
export function e1InPackage<T extends Node | readonly Node[] | undefined>(folder: string, name: string, read: () => T): T {
  if (!active) return read();
  const previous = active.nameAs;
  active.nameAs = name;
  try {
    const answer = read();
    const members = answer === undefined ? [] : Array.isArray(answer) ? answer as readonly Node[] : [answer as Node];
    e1Candidates(['go-name', fileKey(folder), name], 'package-candidates', members);
    return answer;
  } finally {
    active.nameAs = previous;
  }
}

export function e1PackageFileInventory<T>(read: () => T): T {
  if (!active) return read();
  const previous = active.filesAs;
  active.filesAs = true;
  try { return read(); } finally { active.filesAs = previous; }
}

export function e1MemoAnswer(family: string, hit: boolean, key: string[], negative: boolean): void {
  if (!active) return;
  add(active.counts, `${family}:${hit ? 'hit' : 'miss'}`);
  if (negative) add(active.counts, `${family}:negative`);
  e1Key(key, negative);
}

// Composite memo reads spill to Job scratch. Stock may reuse a memo long
// after its original reader, so a bounded memory cache alone loses readers.
const MAX_MEMO_READS = 512;
const memoOwnerIds = new WeakMap<object, number>();
const memoReads = new Map<string, Reads>();
let nextOwner = 0;
let memoSpill: SqliteDatabase | undefined;

function openMemoSpill(): SqliteDatabase {
  if (memoSpill) return memoSpill;
  const file = `${E1_OUTPUT}.memos-${threadId}.sqlite`;
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  memoSpill = createDatabase(file).db;
  memoSpill.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; CREATE TABLE reads (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  return memoSpill;
}

export function e1RememberReads<T>(owner: object, key: string, read: () => T): T {
  if (!active) return read();
  const outer = active.memo;
  const reads = new Reads();
  active.memo = reads;
  try {
    const answer = read();
    let ownerId = memoOwnerIds.get(owner);
    if (ownerId === undefined) memoOwnerIds.set(owner, (ownerId = ++nextOwner));
    const entry = `${ownerId}:${key}`;
    if (memoReads.size >= MAX_MEMO_READS && !memoReads.has(entry)) {
      const oldest = memoReads.keys().next().value!;
      const evicted = memoReads.get(oldest)!;
      openMemoSpill().prepare('INSERT OR REPLACE INTO reads VALUES (?, ?)').run(oldest,
        JSON.stringify({ keys: [...evicted.keys.values()], escapes: [...evicted.escapes] }));
      memoReads.delete(oldest);
    }
    memoReads.set(entry, reads);
    outer?.merge(reads);
    return answer;
  } finally {
    active.memo = outer;
  }
}

export function e1ReplayReads(owner: object, key: string): void {
  if (!active) return;
  const entry = `${memoOwnerIds.get(owner)}:${key}`;
  let reads = memoReads.get(entry);
  if (!reads && memoSpill) {
    const stored = memoSpill.prepare('SELECT body FROM reads WHERE id = ?').get(entry);
    if (stored) {
      const decoded = JSON.parse(stored.body) as { keys: Array<{ key: string[]; negative: boolean; answers?: Answer[] }>; escapes: string[] };
      reads = new Reads();
      for (const item of decoded.keys) {
        reads.key(item.key, item.negative);
        if (item.answers) for (const answer of item.answers) reads.key(item.key, item.negative, answer);
      }
      for (const file of decoded.escapes) reads.escape(file);
    }
  }
  if (!reads) {
    add(active.counts, 'unsupported:memo-hit-without-capture');
    return;
  }
  add(active.counts, 'memo:reads-replayed');
  active.reads.merge(reads);
  active.memo?.merge(reads);
}

export function e1NameProbe(name: string, present: boolean): boolean {
  if (active) {
    add(active.counts, 'name-prefilter');
    e1Key(['go-name-any', name], !present);
  }
  return present;
}

const observedNodes = new WeakSet<Node>();
const observedLists = new WeakSet<Node[]>();

/** Observe the use of coordinates while preserving stock object identity. */
function observePositions(node: Node): void {
  if (observedNodes.has(node)) return;
  observedNodes.add(node);
  for (const coordinate of ['startLine', 'endLine', 'startColumn', 'endColumn'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(node, coordinate);
    if (descriptor?.configurable !== true || !('value' in descriptor)) continue;
    let value = descriptor.value as number;
    Object.defineProperty(node, coordinate, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: () => { e1Escape(node.filePath, 'position'); return value; },
      set: (next: number) => { value = next; },
    });
  }
}

function observeNodeList(nodes: Node[]): void {
  if (observedLists.has(nodes)) return;
  observedLists.add(nodes);
  for (const node of nodes) observePositions(node);
}

/** Also called for coordinator gates that use the direct node-by-ID cache. */
export function e1NodeById(id: string, node: Node | null): Node | null {
  if (!active) return node;
  if (!node) {
    if (id) e1Key(['node-id', id], true);
  } else {
    observePositions(node);
    if (node.language !== 'go') {
      add(active.counts, 'non-go-node');
      e1Key(['non-go-node', node.language, fileKey(node.filePath), node.name]);
    } else if (node.kind === 'file') {
      e1Key(['go-file-exists', fileKey(node.filePath)]);
    } else {
      e1Key(['go-name', e1Folder(node.filePath), node.name]);
    }
  }
  return node;
}

/** Wrap answers after capability-local caches, as in the shared-sync observer. */
export function observeE1Context(context: ResolutionContext): ResolutionContext {
  const wrappers = new Map<keyof ResolutionContext, (...args: never[]) => unknown>();
  return new Proxy(context, {
    get(target, property, receiver) {
      const method = property as keyof ResolutionContext;
      const original = Reflect.get(target, property, receiver);
      if (typeof original !== 'function') return original;
      let wrapper = wrappers.get(method);
      if (!wrapper) {
        wrapper = (...args: never[]) => {
          if (!active) return original(...args);
          if (method === 'getImportMappings' && args[1] === 'go') {
            return e1SourceAs(String(args[0]), () => observe(method, args, original(...args)));
          }
          return observe(method, args, original(...args));
        };
        wrappers.set(method, wrapper);
      }
      return wrapper;
    },
  });
}

function* observeNodeIterator(nodes: IterableIterator<Node>): IterableIterator<Node> {
  for (const node of nodes) {
    if (active) observePositions(node);
    yield node;
  }
}

function observe(method: keyof ResolutionContext, args: unknown[], answer: unknown): unknown {
  if (!active) return answer;
  add(active.counts, `context:${method}`);
  const first = typeof args[0] === 'string' ? args[0] : '';
  const missing = answer == null || answer === false || (Array.isArray(answer) && answer.length === 0);
  const key = (parts: string[], negative = missing): void => e1Key(parts, negative);
  switch (method) {
    case 'getNodeById':
      // nodeById already records this, including direct calls by gates.
      break;
    case 'getNodesByName':
      if (active.nameAs !== first) e1Candidates(['go-name-any', first], method, answer as Node[]);
      observeNodeList(answer as Node[]);
      break;
    case 'isAbsentName':
      key(['go-name-any', first], answer === true);
      break;
    case 'getNodesByLowerName':
      e1Candidates(['go-name-lower', first.replace(/[A-Z]/g, (letter) => letter.toLowerCase())], method, answer as Node[]);
      observeNodeList(answer as Node[]);
      break;
    case 'getNodesByQualifiedName':
      e1Candidates(['qualified-name', first], method, answer as Node[]);
      key(['go-name-any', first.split('::').pop()!.split('.').pop()!]);
      observeNodeList(answer as Node[]);
      break;
    case 'getMethodMatches':
      e1Candidates(['go-name-any', String(args[1])], method, answer as Node[]);
      observeNodeList(answer as Node[]);
      break;
    case 'getNodesInFileNamed':
      e1Candidates(['go-name', e1Folder(first), String(args[1])], method, answer as Node[]);
      key(['go-file-exists', fileKey(first)]);
      observeNodeList(answer as Node[]);
      break;
    case 'getNodesInFile':
    case 'getExportedNodesInFile':
    case 'fileHasExportedNode':
      if (Array.isArray(answer)) {
        e1Candidates(['go-declarations', fileKey(first)], method, answer);
        observeNodeList(answer);
      } else e1Value(['go-declarations', fileKey(first)], method, answer, missing);
      break;
    case 'getGoPackageDir':
      e1Value(['go-import-path', first], method, typeof answer === 'string' ? fileKey(answer) : answer);
      break;
    case 'getImportMappings':
      if (args[1] === 'go') key(['go-imports', fileKey(first)]);
      else e1Escape(first);
      break;
    case 'getReExports':
    case 'scanFile':
    case 'readFile':
    case 'getFileLines':
    case 'fileContains':
      e1Escape(first);
      if (missing && active.sourceAs !== fileKey(first)) key(['go-file-exists', fileKey(first)]);
      break;
    case 'fileExists':
    case 'isIndexedFile':
      key(['go-file-exists', fileKey(first)]);
      break;
    case 'getSuperclassNodes':
    case 'getSupertypeNodes':
      e1Candidates(['hierarchy-node', first], method, answer as Node[]);
      observeNodeList(answer as Node[]);
      break;
    case 'getSupertypes':
      key(['go-name-any', first]);
      key(['hierarchy-name', first, String(args[1])]);
      break;
    case 'getNodesByKind':
      e1Candidates(['node-kind', first], method, answer as Node[]);
      observeNodeList(answer as Node[]);
      break;
    case 'iterateNodesByKind':
      key(['node-kind', first]);
      return observeNodeIterator(answer as IterableIterator<Node>);
    case 'getNodeNamesOfKinds':
      for (const kind of args[1] as readonly string[]) key(['language-kind', first, kind]);
      break;
    case 'getAllFiles':
      if (!active.filesAs) key(['file-inventory']);
      break;
    case 'listDirectories':
      key(['directory-inventory', fileKey(first)]);
      break;
    case 'resolveImport':
      key(['go-imports', fileKey((args[0] as UnresolvedRef).filePath)]);
      break;
    case 'isOutOfRepoImport':
    case 'resolveModuleFile':
    case 'isDeclaredPackage':
      key(['go-import-path', first]);
      key(['go-imports', fileKey(String(args[1]))]);
      break;
    case 'rememberNode':
      observePositions(args[0] as Node);
      break;
    case 'getProjectRoot':
    case 'noteModuleConfigFile':
    case 'observeAbsolutePhpInclude':
      break;
    case 'getNearestAliases':
    case 'getPhpWebRoot':
    case 'getProjectAliases':
    case 'getWorkspacePackages':
    case 'getCppIncludeDirs':
    case 'getCargoCrates':
    case 'getCppIncludeNodes':
      key(['context', method, first]);
      break;
    default: {
      const unmatched: never = method;
      throw new Error(`Unexpected E1 context capability ${String(unmatched)}`);
    }
  }
  return answer;
}

export function e1Edge(edge: Edge): E1Edge {
  return { targetId: edge.target, kind: edge.kind, line: edge.line ?? null, column: edge.column ?? null };
}

/** The main thread writes only admitted batches. Deferred rows stay on disk. */
export class E1Writer {
  private deferred: SqliteDatabase | undefined;
  private counts: Counts = {};
  private totals = {
    rows: 0, failed: 0, resolved: 0, edges: 0, keys: 0, negativeKeys: 0,
    escapeRows: 0, mainRows: 0, workerRows: 0, deferredRows: 0, bytes: 0,
    answerObservations: 0,
  };

  constructor(private readonly file: string, private readonly inventory: number) {
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  }

  accept(batch: E1Batch, worker: boolean, isDeferred: (id: number) => boolean): void {
    mergeE1Counts(this.counts, batch.counts);
    this.totals[worker ? 'workerRows' : 'mainRows'] += batch.rows.length;
    const deferred = batch.rows.filter((row) => isDeferred(row.id));
    if (deferred.length > 0) this.stageDeferred(deferred);
    this.append(batch.rows.filter((row) => !isDeferred(row.id)));
  }

  private stageDeferred(rows: E1Row[]): void {
    if (!this.deferred) {
      const file = `${this.file}.deferred.sqlite`;
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      this.deferred = createDatabase(file).db;
      this.deferred.exec('CREATE TABLE deferred (id INTEGER PRIMARY KEY, row TEXT NOT NULL, revisited INTEGER NOT NULL DEFAULT 0)');
    }
    const insert = this.deferred.prepare('INSERT INTO deferred(id, row) VALUES (?, ?)');
    this.deferred.transaction(() => {
      for (const row of rows) insert.run(row.id, JSON.stringify(row));
    })();
    this.totals.deferredRows += rows.length;
  }

  revisit(ref: UnresolvedRef, resolve: () => ResolvedRef | null): ResolvedRef | null {
    if (ref.language !== 'go') return resolve();
    const id = ref.rowId;
    const db = this.deferred;
    const staged = db?.prepare('SELECT row FROM deferred WHERE id = ?').get(id);
    if (!staged || !db) throw new Error('E1 deferred Go reference was not staged');
    const batch: E1Batch = { rows: [], counts: {} };
    const outcome = e1Attempt(batch, ref, ref, resolve);
    const row = JSON.parse(staged.row) as E1Row;
    const reads = new Reads();
    for (const item of [row, batch.rows[0]!]) {
      const negative = new Set(item.negative);
      item.keys.forEach((key, i) => reads.key(key, negative.has(i)));
      for (const [index, ...answer] of item.answers ?? []) {
        const key = item.keys[index];
        if (key) reads.key(key, negative.has(index), answer);
      }
      for (const file of item.escapes) reads.escape(file);
    }
    Object.assign(row, reads.snapshot(row.file), { targetId: outcome?.targetNodeId ?? null });
    db.prepare('UPDATE deferred SET row = ?, revisited = 1 WHERE id = ?').run(JSON.stringify(row), id);
    mergeE1Counts(this.counts, batch.counts);
    return outcome;
  }

  deferredEdge(id: number, edge: Edge): void {
    const db = this.deferred;
    const staged = db?.prepare('SELECT row FROM deferred WHERE id = ? AND revisited = 1').get(id);
    if (!staged || !db) throw new Error('E1 deferred Go edge has no staged reference');
    const row = JSON.parse(staged.row) as E1Row;
    row.edges.push(e1Edge(edge));
    db.prepare('UPDATE deferred SET row = ? WHERE id = ?').run(JSON.stringify(row), id);
  }

  private append(rows: E1Row[]): void {
    if (rows.length === 0) return;
    const chunks: string[] = [];
    for (const row of rows) {
      chunks.push(`${JSON.stringify(row)}\n`);
      this.totals.rows++;
      this.totals[row.targetId === null ? 'failed' : 'resolved']++;
      this.totals.edges += row.edges.length;
      this.totals.keys += row.keys.length;
      this.totals.negativeKeys += row.negative.length;
      this.totals.answerObservations += row.answers?.length ?? 0;
      if (row.escapes.length > 0) this.totals.escapeRows++;
    }
    const text = chunks.join('');
    this.totals.bytes += Buffer.byteLength(text);
    fs.appendFileSync(this.file, text);
  }

  finish(): void {
    if (this.deferred) {
      const pending = this.deferred.prepare('SELECT count(*) AS n FROM deferred WHERE revisited = 0').get();
      if (pending.n !== 0) throw new Error('E1 deferred inventory was not fully revisited');
      const batch: E1Row[] = [];
      for (const row of this.deferred.prepare('SELECT row FROM deferred ORDER BY id').iterate()) {
        batch.push(JSON.parse(row.row) as E1Row);
        if (batch.length >= 256) this.append(batch.splice(0));
      }
      this.append(batch);
    }
    const complete = this.inventory > 0 && this.inventory === this.totals.rows;
    const unsupportedReads = Object.entries(this.counts)
      .filter(([key]) => key.startsWith('unsupported:')).reduce((sum, [, count]) => sum + count, 0);
    fs.writeFileSync(`${this.file}.stats.json`, `${JSON.stringify({
      version: 1, complete, inventory: this.inventory, ...this.totals, unsupportedReads, reads: this.counts,
    })}\n`, { flag: 'wx', mode: 0o600 });
    if (this.inventory !== this.totals.rows) throw new Error('E1 observed Go references differ from pre-resolution inventory');
  }

  close(): void {
    memoSpill?.close();
    memoSpill = undefined;
    memoReads.clear();
    this.deferred?.close();
  }
}

export function openE1Writer(file: string, dbPath: string): E1Writer {
  const { db } = createDatabase(dbPath, { readOnly: true });
  try {
    const count = db.prepare("SELECT count(*) AS n FROM unresolved_refs WHERE status = 'pending' AND language = 'go'").get();
    return new E1Writer(file, count.n as number);
  } finally {
    db.close();
  }
}
