import { createHash } from 'node:crypto';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { ambientDeclarationFileIndex } from '../resolution/ambient-modules';
import { isPythonLookupProbe, observeResolutionView, type ObservePythonLookup, type ResolutionContext, type ResolvedRef, type UnresolvedRef } from '../resolution/types';
import { AMBIGUOUS_NAME_CEILING } from '../resolution/semantic-settings';
import { safeJsonParse } from '../utils';

const LEGACY_VERSION = 5;
const LEGACY_PYTHON_LAYOUT_VERSION = 6;
const VERSION = 7;
export const FRAMEWORK_NOOP_VERSION = 1;
const MAX_REF_PROBES = 256;
const MAX_MEMO = 65_536;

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

function fingerprint(value: unknown): string {
  const text = JSON.stringify(value, (key, entry) => key === 'updatedAt' ? undefined : entry);
  return createHash('sha256').update(text ?? 'undefined').digest('hex');
}

export { fingerprint as fingerprintReferenceProbe };

export class ReferenceWitnesses {
  readonly stats: ReferenceReuseStats = { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 };
  readonly canReusePython: boolean = false;
  private active: Capture | undefined;
  private readonly memo = new Map<string, string>();
  private readonly textDigests = new Map<string, { answer: string; digest: string }>();
  private readonly immutableDigests = new WeakMap<readonly unknown[], string>();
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
    if ((method !== 'getFileLines' && method !== 'getImportMappings' && method !== 'getReExports') ||
      !Array.isArray(answer)) return fingerprint(answer);
    const immutable = Object.isFrozen(answer);
    const saved = immutable ? this.immutableDigests.get(answer) : undefined;
    if (saved !== undefined) return saved;
    const digest = fingerprint(answer);
    if (method === 'getFileLines') this.stats.lineInputsDigested++;
    if (immutable) this.immutableDigests.set(answer, digest);
    return digest;
  }

  private reject(): undefined {
    this.stats.invalidated++;
    return undefined;
  }

  observe(method: string, args: unknown[], answer: unknown): void {
    const current = this.active;
    if (!current?.complete) return;
    const key = JSON.stringify([method, args]);
    let digest: string;
    if (typeof answer === 'string') {
      const prior = this.textDigests.get(key);
      if (prior?.answer === answer) {
        digest = prior.digest;
      } else {
        digest = fingerprint(answer);
        if (this.textDigests.size >= 256) this.textDigests.clear();
        this.textDigests.set(key, { answer, digest });
      }
    } else {
      digest = this.digestAnswer(method, answer);
    }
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
              key === 'observeDependency' || key === 'captureDependencyMemo' || key === 'replayDependencyMemo') {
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
