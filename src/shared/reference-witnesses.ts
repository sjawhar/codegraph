import { createHash } from 'node:crypto';
import { types } from 'node:util';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { ambientDeclarationFileIndex } from '../resolution/ambient-modules';
import { LRUCache } from '../resolution/lru-cache';
import { isPythonLookupProbe, observeResolutionView, type ObservePythonLookup, type ResolutionContext, type ResolvedRef, type UnresolvedRef } from '../resolution/types';
import { AMBIGUOUS_NAME_CEILING } from '../resolution/semantic-settings';
import { safeJsonParse } from '../utils';
import { ownedString } from './resolution-dependencies';

const LEGACY_VERSION = 5;
const LEGACY_PYTHON_LAYOUT_VERSION = 6;
const VERSION = 7;
export const FRAMEWORK_NOOP_VERSION = 1;
const MAX_REF_PROBES = 256;
const MAX_MEMO = 65_536;
const MAX_PRIMITIVE_DIGESTS = 256;
const MAX_PRIMITIVE_TEXT_LENGTH = 512;
const MAX_TEXT_DIGESTS = 256;
const MAX_TEXT_DIGEST_BYTES = 16 * 1024 * 1024;
const MAX_GRAPH_DIGEST_BUCKETS = 4096;
const MAX_GRAPH_DIGEST_BYTES = 64 * 1024 * 1024;
const MAX_GRAPH_SNAPSHOT_DEPTH = 32;
const MAX_GRAPH_SNAPSHOT_ROWS = 65_536;
const SNAPSHOT_VALUE_BYTES = 32;
const MAX_PROBE_KEYS = 32_768;

const CONTEXT_PROBES: Readonly<Record<string, true>> = {
  getNodesInFile: true, getNodesInFileNamed: true, getNodesByName: true, getNodesByLowerName: true,
  getNodesByQualifiedName: true, getNodeById: true, getNodesByKind: true, getNodeNamesOfKinds: true,
  getMethodMatches: true, isAbsentName: true, getExportedNodesInFile: true, fileHasExportedNode: true,
  getGoPackageDir: true,
  getSuperclassNodes: true,
  getProjectRoot: true,
  isOutOfRepoImport: true,
  isIndexedFile: true, fileExists: true, readFile: true, getFileLines: true, scanFile: true, fileContains: true,
  getImportMappings: true, getReExports: true, getWorkspacePackages: true,
};

export interface ReferenceReuseStats {
  reused: number;
  invalidated: number;
  resolved: number;
  lineInputsDigested: number;
}

export interface ReferenceOutcome {
  result: ResolvedRef | null;
  nameTail?: string;
}

export interface ReplayWitnessCapture {
  accepts(ref: UnresolvedRef): boolean;
  record(ref: UnresolvedRef, outcome: ReferenceOutcome, probes: string, matchesBase: boolean): void;
  flush(): void;
}

type Probe = readonly [method: string, args: unknown[]];
interface Capture {
  probes: Map<string, string>;
  complete: boolean;
  unsupported?: string;
}
interface StoredOutcome {
  result: ResolvedRef | null;
  nameTail?: string;
}

function refKey(ref: UnresolvedRef, candidates: readonly string[] | undefined): string {
  return JSON.stringify([ref.filePath, ref.language, ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column, candidates ?? null]);
}

function normalizeProbeEntry(key: string, entry: unknown): unknown {
  return key === 'updatedAt' ? undefined : entry;
}

function fingerprint(value: unknown): string {
  const text = JSON.stringify(value, normalizeProbeEntry);
  return createHash('sha256').update(text ?? 'undefined').digest('hex');
}

export { fingerprint as fingerprintReferenceProbe };

type PlainScalar = null | undefined | boolean | number | string;
type GraphSnapshot = PlainScalar
  | GraphSnapshot[]
  | { readonly keys: readonly string[]; readonly values: readonly GraphSnapshot[] };
interface GraphDigest {
  snapshot: GraphSnapshot;
  digest: string;
  estimatedBytes: number;
}
type GraphDigestBucket = readonly [GraphDigest, GraphDigest?];
interface SnapshotBudget {
  remainingBytes: number;
}
const NOT_PLAIN = Symbol('not a plain graph answer');
const isRawJSON = (JSON as JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;
const GRAPH_PROBES: Readonly<Record<string, true>> = {
  getNodesInFile: true, getNodesInFileNamed: true, getNodesByName: true, getNodesByLowerName: true,
  getNodesByQualifiedName: true, getNodeById: true, nodeById: true, getNodesByKind: true, getNodeNamesOfKinds: true,
  getMethodMatches: true, getExportedNodesInFile: true, getSuperclassNodes: true,
};

function graphProbe(method: string): boolean {
  if (method.startsWith('base:')) method = method.slice(5);
  return Object.hasOwn(GRAPH_PROBES, method);
}

function plainGraphObject(value: object): boolean {
  if (types.isProxy(value) || types.isBoxedPrimitive(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  // Raw JSON has a null prototype and data properties, but serializes as a literal.
  if (prototype === null && isRawJSON?.(value)) return false;
  return (Array.isArray(value) ? prototype === Array.prototype : prototype === Object.prototype || prototype === null)
    && !('toJSON' in value);
}

function dataProperty(value: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property && Object.hasOwn(property, 'value') ? property.value : NOT_PLAIN;
}

function plainScalar(value: unknown): value is PlainScalar {
  return value === null || value === undefined || typeof value === 'boolean' ||
    typeof value === 'number' || typeof value === 'string';
}

function graphProperty(value: object, key: string): unknown {
  const entry = dataProperty(value, key);
  const normalized = normalizeProbeEntry(key, entry);
  // JSON can call toJSON on an updatedAt value before the replacer drops it.
  if (normalized === undefined && !plainScalar(entry)) return NOT_PLAIN;
  return normalized;
}

function graphNodeHint(value: unknown): string {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return '';
  const id = dataProperty(value, 'id');
  return typeof id === 'string' ? id.slice(0, 256) : '';
}

function graphAnswerHint(value: object): string {
  if (!Array.isArray(value)) return `node:${graphNodeHint(value)}`;
  if (value.length === 0) return 'list:0';
  return `list:${value.length}:${graphNodeHint(dataProperty(value, 0))}:${graphNodeHint(dataProperty(value, value.length - 1))}`;
}

// Copy the ordered data without invoking accessors or serialization hooks.
// Charge estimated storage for the copied structure and retained strings.
function snapshotGraphAnswer(value: unknown, budget: SnapshotBudget, depth = 0): GraphSnapshot | typeof NOT_PLAIN {
  budget.remainingBytes -= SNAPSHOT_VALUE_BYTES + (typeof value === 'string' ? 2 * value.length : 0);
  if (budget.remainingBytes < 0) return NOT_PLAIN;
  if (value === null || typeof value !== 'object') return plainScalar(value) ? value : NOT_PLAIN;
  if (depth >= MAX_GRAPH_SNAPSHOT_DEPTH || !plainGraphObject(value)) return NOT_PLAIN;
  const keys = Array.isArray(value) ? undefined : Object.keys(value);
  const length = keys?.length ?? (value as unknown[]).length;
  const values: GraphSnapshot[] = [];
  for (let i = 0; i < length; i++) {
    const key = keys?.[i];
    const entry = key === undefined ? dataProperty(value, i) ?? null : graphProperty(value, key);
    if (key !== undefined) {
      if (entry === undefined) continue;
      budget.remainingBytes -= 2 * key.length;
      keys![values.length] = key;
    }
    const snapshot = snapshotGraphAnswer(entry, budget, depth + 1);
    if (snapshot === NOT_PLAIN) return NOT_PLAIN;
    values.push(snapshot);
  }
  if (!keys) return values;
  keys.length = values.length;
  return { keys, values };
}

function matchesGraphSnapshot(value: unknown, snapshot: GraphSnapshot): boolean {
  if (Object.is(value, snapshot)) return true;
  if (value === null || snapshot === null || typeof value !== 'object' || typeof snapshot !== 'object' ||
      !plainGraphObject(value)) return false;
  if (Array.isArray(snapshot)) {
    if (!Array.isArray(value) || value.length !== snapshot.length) return false;
    for (let i = 0; i < value.length; i++) {
      if (!matchesGraphSnapshot(dataProperty(value, i) ?? null, snapshot[i])) return false;
    }
    return true;
  }
  if (Array.isArray(value)) return false;
  let at = 0;
  for (const key of Object.keys(value)) {
    const entry = graphProperty(value, key);
    if (entry === undefined) continue;
    if (key !== snapshot.keys[at] || !matchesGraphSnapshot(entry, snapshot.values[at])) return false;
    at++;
  }
  return at === snapshot.keys.length;
}

function frozenProbeArray(value: readonly unknown[]): boolean {
  if (!plainGraphObject(value) || !Object.isFrozen(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const entry = dataProperty(value, i);
    if (entry === null || typeof entry !== 'object') {
      if (!plainScalar(entry)) return false;
      continue;
    }
    if (!plainGraphObject(entry) || Array.isArray(entry) || !Object.isFrozen(entry)) {
      return false;
    }
    for (const key of Object.keys(entry)) {
      if (!plainScalar(dataProperty(entry, key))) return false;
    }
  }
  return true;
}

export class ReferenceWitnesses {
  readonly stats: ReferenceReuseStats = { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 };
  readonly canReusePython: boolean = false;
  private active: Capture | undefined;
  private readonly memo = new Map<string, string>();
  private readonly textDigests = new LRUCache<string, { answer: string; digest: string }>(MAX_TEXT_DIGESTS, {
    max: MAX_TEXT_DIGEST_BYTES,
    measure: ({ answer }) => 2 * answer.length,
  });
  private readonly immutableDigests = new WeakMap<readonly unknown[], string>();
  private readonly primitiveDigests = new Map<PlainScalar, string>();
  private readonly uncacheableGraphAnswers = new WeakSet<object>();
  private readonly oversizedGraphLists = new LRUCache<string, WeakRef<object>>(256);
  private readonly graphDigests = new LRUCache<string, GraphDigestBucket>(MAX_GRAPH_DIGEST_BUCKETS, {
    max: MAX_GRAPH_DIGEST_BYTES,
    measure: ([recent, older]) => recent.estimatedBytes + (older?.estimatedBytes ?? 0),
  });
  /** Keys of probes with no argument by method, with one string argument by method and argument, and with two. */
  private readonly bareProbeKeys = new Map<string, string>();
  private readonly probeKeys = new Map<string, Map<string, string>>();
  private readonly pairProbeKeys = new Map<string, Map<string, Map<string, string>>>();
  private probeKeyCount = 0;
  private readonly rows: Array<[key: string, outcome: string, probes: string, groupOrdinal?: number]> = [];
  private readonly put?: SqliteStatement;
  private readonly putGroupOccurrence?: SqliteStatement;
  private readonly get?: SqliteStatement;
  private readonly diagnostics = process.env.CODEGRAPH_TRACE_REFERENCE_WITNESS === '1' ? new Map<string, number>() : undefined;
  private completedWrites = 0;
  private reportAfter = 50_000;

  constructor(private readonly db: SqliteDatabase, readonly mode: 'capture' | 'reuse', effectiveCeiling = AMBIGUOUS_NAME_CEILING,
    captureGroupOccurrences = false, private readonly replayCapture?: ReplayWitnessCapture) {
    if (mode === 'capture') {
      db.exec(`CREATE TABLE reference_witness_version (version INTEGER PRIMARY KEY, ambiguity_ceiling TEXT NOT NULL);
        CREATE TABLE reference_witness (key TEXT PRIMARY KEY, outcome TEXT NOT NULL, probes TEXT NOT NULL) WITHOUT ROWID;`);
      db.prepare('INSERT INTO reference_witness_version VALUES (?, ?)').run(VERSION, String(effectiveCeiling));
      this.put = db.prepare('INSERT OR IGNORE INTO main.reference_witness VALUES (?, ?, ?)');
      if (captureGroupOccurrences) {
        db.exec(`CREATE TEMP TABLE reference_group_occurrence (raw_id INTEGER PRIMARY KEY, key TEXT NOT NULL);`);
        this.putGroupOccurrence = db.prepare('INSERT INTO temp.reference_group_occurrence VALUES (?, ?)');
      }
    } else if (db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'reference_witness_version'`).get() &&
      db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'reference_witness'`).get()) {
      const metadata = db.prepare('SELECT version, ambiguity_ceiling FROM base.reference_witness_version').get();
      if ((metadata?.version === LEGACY_VERSION || metadata?.version === LEGACY_PYTHON_LAYOUT_VERSION || metadata?.version === VERSION) &&
          metadata.ambiguity_ceiling === String(effectiveCeiling)) {
        this.get = db.prepare('SELECT outcome, probes FROM base.reference_witness WHERE key = ?');
        this.canReusePython = metadata.version !== LEGACY_VERSION;
      }
    }
  }

  get canReuse(): boolean {
    return this.get !== undefined;
  }

  get canCapturePhaseReferences(): boolean {
    return this.putGroupOccurrence !== undefined;
  }

  canCapture(ref: UnresolvedRef): boolean {
    return this.mode === 'capture' || this.replayCapture?.accepts(ref) === true;
  }
  note(reason: string): void {
    const counts = this.diagnostics;
    if (counts) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }

  reportDiagnostics(): void {
    if (this.diagnostics) console.error('[reference-witness]', JSON.stringify({
      mode: this.mode, ...this.stats, reasons: Object.fromEntries(this.diagnostics),
    }));
  }

  get observing(): boolean {
    return this.active?.complete === true;
  }

  beginBatch(): void {
    this.memo.clear();
  }

  invalidate(reason = 'deferred reference'): void {
    if (this.active) {
      this.active.complete = false;
      this.active.unsupported ??= reason;
    }
  }

  private digestAnswer(method: string, answer: unknown): string {
    if (typeof answer === 'string' && answer.length > MAX_PRIMITIVE_TEXT_LENGTH) {
      const saved = this.textDigests.get(answer);
      if (saved !== undefined) return saved.digest;
      const digest = fingerprint(answer);
      this.textDigests.set(answer, { answer, digest });
      return digest;
    }
    if (plainScalar(answer)) {
      const saved = this.primitiveDigests.get(answer);
      if (saved !== undefined) return saved;
      const digest = fingerprint(answer);
      if (this.primitiveDigests.size >= MAX_PRIMITIVE_DIGESTS) this.primitiveDigests.clear();
      this.primitiveDigests.set(answer, digest);
      return digest;
    }
    if (answer !== null && typeof answer === 'object' && graphProbe(method) && !types.isProxy(answer)) {
      return this.digestGraphAnswer(answer);
    }
    if ((method !== 'getFileLines' && method !== 'getImportMappings' && method !== 'getReExports') ||
      !Array.isArray(answer)) return fingerprint(answer);
    const standardPrototypes = !('toJSON' in Object.prototype) && !('toJSON' in Array.prototype);
    const saved = standardPrototypes ? this.immutableDigests.get(answer) : undefined;
    if (saved !== undefined) return saved;
    const immutable = standardPrototypes && frozenProbeArray(answer);
    const digest = fingerprint(answer);
    if (method === 'getFileLines') this.stats.lineInputsDigested++;
    if (immutable) this.immutableDigests.set(answer, digest);
    return digest;
  }

  private digestGraphAnswer(answer: object): string {
    // Very wide lists are rematerialized by the resolver on each lookup.
    // Skip a partial snapshot that could not be reused from those arrays.
    const rowCount = Array.isArray(answer) ? answer.length : 0;
    if (rowCount > MAX_GRAPH_SNAPSHOT_ROWS) return fingerprint(answer);
    if (this.uncacheableGraphAnswers.has(answer)) return fingerprint(answer);
    const key = graphAnswerHint(answer);
    // The hint only selects candidates. Sharing a key never proves equality.
    const candidates = this.graphDigests.get(key);
    const recent = candidates?.[0];
    if (recent && matchesGraphSnapshot(answer, recent.snapshot)) return recent.digest;
    const older = candidates?.[1];
    if (older && matchesGraphSnapshot(answer, older.snapshot)) {
      this.graphDigests.set(key, [older, recent]);
      return older.digest;
    }
    // Filtered answers can use a new array while retaining the same nodes.
    // A prior budget miss can skip another snapshot of that shape.
    const priorMiddle = rowCount ? this.oversizedGraphLists.get(key)?.deref() : undefined;
    if (priorMiddle && priorMiddle === dataProperty(answer, Math.floor(rowCount / 2))) return fingerprint(answer);
    const budget = { remainingBytes: MAX_GRAPH_DIGEST_BYTES };
    const snapshot = snapshotGraphAnswer(answer, budget);
    const digest = fingerprint(answer);
    if (snapshot === NOT_PLAIN) {
      this.uncacheableGraphAnswers.add(answer);
      if (rowCount && budget.remainingBytes < 0) {
        const middle = dataProperty(answer, Math.floor(rowCount / 2));
        if (middle !== null && typeof middle === 'object') this.oversizedGraphLists.set(key, new WeakRef(middle));
      }
    } else {
      const estimatedBytes = MAX_GRAPH_DIGEST_BYTES - budget.remainingBytes;
      const saved = { snapshot, digest, estimatedBytes };
      this.graphDigests.set(key, recent && estimatedBytes + recent.estimatedBytes <= MAX_GRAPH_DIGEST_BYTES
        ? [saved, recent] : [saved]);
    }
    return digest;
  }

  private reject(): undefined {
    this.stats.invalidated++;
    return undefined;
  }

  /**
   * A probe's key, `JSON.stringify([method, args])`. Most probes repeat with
   * no argument or the same one or two strings, so their key is serialized once.
   * The store keeps copies of the arguments: a name read from a file's text is
   * a slice that holds the whole text, for as long as the build runs.
   */
  private probeKey(method: string, args: unknown[]): string {
    const [first, second] = args;
    if (args.length > 2 || (args.length > 0 && typeof first !== 'string') || (args.length === 2 && typeof second !== 'string')) {
      return JSON.stringify([method, args]);
    }
    let keys: Map<string, string> | undefined;
    let at = '';
    if (args.length === 0) {
      keys = this.bareProbeKeys;
      at = method;
    } else if (args.length === 1) {
      keys = this.probeKeys.get(method);
      if (!keys) this.probeKeys.set(method, (keys = new Map()));
      at = first as string;
    } else {
      let byFirst = this.pairProbeKeys.get(method);
      if (!byFirst) this.pairProbeKeys.set(method, (byFirst = new Map()));
      keys = byFirst.get(first as string);
      if (!keys) byFirst.set(ownedString(first as string), (keys = new Map()));
      at = second as string;
    }
    const saved = keys.get(at);
    if (saved !== undefined) return saved;
    const key = JSON.stringify([method, args]);
    if (this.probeKeyCount >= MAX_PROBE_KEYS) {
      this.bareProbeKeys.clear();
      this.probeKeys.clear();
      this.pairProbeKeys.clear();
      this.probeKeyCount = 0;
    } else {
      this.probeKeyCount++;
      keys.set(ownedString(at), key);
    }
    return key;
  }

  observe(method: string, args: unknown[], answer: unknown): void {
    const current = this.active;
    if (!current?.complete) return;
    const key = this.probeKey(method, args);
    const digest = this.digestAnswer(method, answer);
    const previous = current.probes.get(key);
    if ((previous !== undefined && previous !== digest) || current.probes.size >= MAX_REF_PROBES) {
      current.complete = false;
      return;
    }
    current.probes.set(key, digest);
  }

  capture(ref: UnresolvedRef, candidates: readonly string[] | undefined, context: ResolutionContext,
    ambientDeclaration: (id: string) => string | undefined, run: (context: ResolutionContext, unfiltered: ResolutionContext) => ReferenceOutcome,
    goUnreadMethod?: ResolutionContext['goUnreadMethod'], base?: ResolutionContext,
    pythonLayout?: ResolutionContext['getPythonModuleLayout']): ReferenceOutcome {
    const capture: Capture = { probes: new Map(), complete: true };
    this.active = capture;
    const observePythonLookup: ObservePythonLookup = (method, args, answer) => this.observe(method, args, answer);
    const wrap = (view: ResolutionContext, parkingBase: boolean) => observeResolutionView(view, {
      get: (target, property) => {
        if (property === 'getWitnessedAmbientModuleScan') return () => {
          // A project-wide file enumeration still requires exact resolution.
          this.invalidate('getAllFiles');
          return ambientDeclarationFileIndex(view);
        };
        if (!parkingBase && property === 'getAmbientDeclaration') return ambientDeclaration;
        if (!parkingBase && property === 'goUnreadMethod' && goUnreadMethod) return goUnreadMethod;
        if (pythonLayout) {
          if (property === 'getPythonModuleLayout') return pythonLayout;
          if (property === 'observePythonLookup') {
            const upstream = view.observePythonLookup;
            if (!upstream && !this.observing) return undefined;
            return (...[method, args, answer]: Parameters<ObservePythonLookup>) => {
              upstream?.(method, args, answer);
              observePythonLookup(method, args, answer);
            };
          }
        }
        const key = property as keyof ResolutionContext;
        const fn = target[key];
        if (typeof fn !== 'function') return fn;
        return (...args: never[]) => {
          // These forward through the current context; the leaf reads are
          // recorded there. Every other unknown capability fails closed.
          if (key === 'rememberNode' || key === 'resolveImport' || key === 'resolveModuleFile' ||
              key === 'observeDependency' || key === 'captureDependencyMemo' || key === 'replayDependencyMemo' ||
              key === 'narrowSourceRead') {
            return (fn as (...args: never[]) => unknown)(...args);
          }
          if (!Object.hasOwn(CONTEXT_PROBES, key) ||
              (key === 'getProjectRoot' || key === 'getSuperclassNodes' || key === 'isOutOfRepoImport') &&
                ref.language !== 'typescript') this.invalidate(key);
          const answer = (fn as (...args: never[]) => unknown)(...args);
          if (key === 'getWorkspacePackages' && answer !== null) this.invalidate();
          this.observe(parkingBase ? `base:${key}` : key, args, answer);
          return answer;
        };
      },
    }, 'witness');
    try {
      const lookup = wrap(context, false);
      const outcome = run(lookup, base ? wrap(base, true) : lookup);
      if (capture.complete) {
        const { result, nameTail } = outcome;
        const stored = result && { ...result, original: { ...result.original, rowId: undefined } };
        const key = refKey(ref, candidates);
        const serialized = JSON.stringify({ result: stored, nameTail });
        const probes = JSON.stringify([...capture.probes]);
        if (this.mode === 'capture') {
          this.rows.push([key, serialized, probes,
            this.putGroupOccurrence && (ref.language === 'go' || ref.language === 'typescript' ||
              ref.language === 'javascript' || ref.language === 'python') ? ref.rowId : undefined]);
        } else if (this.replayCapture) {
          const base = this.get?.get(key);
          this.replayCapture.record(ref, outcome, probes, base?.outcome === serialized && base?.probes === probes);
        }
      }
      this.note(capture.complete ? 'stored' : capture.unsupported ?? 'unstable probes');
      return outcome;
    } finally {
      this.active = undefined;
    }
  }

  reuse(ref: UnresolvedRef, candidates: readonly string[] | undefined, read: (method: string, args: unknown[]) => unknown,
    classExpressionView = false): ReferenceOutcome | undefined {
    const row = this.get?.get(refKey(ref, candidates));
    if (!row) {
      this.note('missing witness');
      return undefined;
    }
    const probes = safeJsonParse<unknown>(row.probes, null);
    const outcome = safeJsonParse<StoredOutcome | null>(row.outcome, null);
    if (!Array.isArray(probes) || probes.length === 0 || probes.length > MAX_REF_PROBES ||
      !outcome || (outcome.result !== null && (!outcome.result?.original || typeof outcome.result.targetNodeId !== 'string' ||
      !Number.isFinite(outcome.result.confidence) || typeof outcome.result.resolvedBy !== 'string')) ||
      (outcome.nameTail !== undefined && typeof outcome.nameTail !== 'string')) return this.reject();
    for (const probe of probes) {
      if (!Array.isArray(probe) || probe.length !== 2 || typeof probe[0] !== 'string' || typeof probe[1] !== 'string') return this.reject();
      const [key, expected] = probe;
      const memoKey = classExpressionView ? `c:${key}` : key;
      let digest = this.memo.get(memoKey);
      if (digest === undefined) {
        const step = safeJsonParse<Probe | null>(key, null);
        if (!Array.isArray(step) || step.length !== 2 || typeof step[0] !== 'string' || !Array.isArray(step[1])) return this.reject();
        const [method, args] = step;
        const contextMethod = method.startsWith('base:') ? method.slice(5) : method;
        if (contextMethod === 'getProjectRoot' || contextMethod === 'getSuperclassNodes' ||
            contextMethod === 'isOutOfRepoImport') return this.reject();
        if (!Object.hasOwn(CONTEXT_PROBES, contextMethod) &&
          method !== 'nodeById' && method !== 'knownName' && method !== 'ambientTarget' && method !== 'ambientInputs' &&
          method !== 'frameworkClaim' && method !== 'frameworkOrder' && method !== 'frameworkResult' &&
          method !== 'frameworkNoop' && method !== 'frameworkNoopOrder' &&
          method !== 'goUnreadMethod' && method !== 'classExpressionView' &&
          method !== 'plainTypeScriptScope' && method !== 'filteredTypeScriptScope' &&
          method !== 'plainJavaScriptScope' && method !== 'plainPythonScope' && method !== 'getPythonModuleLayout' &&
          !isPythonLookupProbe(method)) return this.reject();
        digest = this.digestAnswer(method, read(method, args));
        if (this.memo.size >= MAX_MEMO) this.memo.clear();
        this.memo.set(memoKey, digest);
      }
      if (digest !== expected) {
        if (this.diagnostics) this.note(`changed:${(JSON.parse(key) as Probe)[0]}`);
        return this.reject();
      }
    }
    const { result, nameTail } = outcome;
    this.stats.reused++;
    return { result: result && { ...result, original: { ...result.original, rowId: ref.rowId } }, nameTail };
  }

  flush(): void {
    this.replayCapture?.flush();
    if (this.put && this.rows.length > 0) {
      const put = this.put;
      this.db.transaction(() => {
        for (const [key, outcome, probes, groupOrdinal] of this.rows) {
          const stored = put.run(key, outcome, probes).changes;
          if (groupOrdinal !== undefined && stored === 1) this.putGroupOccurrence!.run(groupOrdinal, key);
          if (this.diagnostics) this.completedWrites += stored;
        }
      })();
      this.rows.length = 0;
    }
    if (this.diagnostics && this.mode === 'capture' && this.stats.resolved >= this.reportAfter) {
      this.reportAfter = this.stats.resolved + 50_000;
      console.error('[reference-witness-progress]', JSON.stringify({
        resolved: this.stats.resolved, witnessesWritten: this.completedWrites,
      }));
    }
  }
}
