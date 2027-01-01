import type { DerivedRead, HierarchyReadKind } from '../shared/resolution-dependencies';
import { observeResolutionContext, type ObservedContextMethod, type ResolutionReadCapture } from './dependency-reads';
import type { ResolutionContext } from './types';

type Read = [kind: string, key: string, empty: boolean];

/**
 * The context members the observer answers itself instead of observing a call
 * (dependency-reads.ts `ViewAnswered`). A plain view copies them by name, since the
 * resolver's context may lack them; the type fails to compile when the observer
 * answers one more.
 */
const OBSERVER_ANSWERED: Readonly<Record<Exclude<keyof ResolutionContext, ObservedContextMethod>, true>> = {
  input: true, observeDependency: true, captureDependencyMemo: true, replayDependencyMemo: true,
  getPythonModuleLayout: true, getDeclarationFiles: true, observePythonLookup: true, isOutOfRepoImport: true,
  isDeclaredPackage: true, narrowSourceRead: true,
};

/**
 * Members whose reads the resolver's capture posts as derived input operations (the
 * `workspace-fingerprint` and `alias-map` inputs; dependency-reads.ts posts no key for them).
 * The input reader posts those operations for the resolver's capture only, so a pass reading
 * through this view posts the whole-domain key instead, as the view did before the readers
 * were keyed by their answer. The change side still touches these keys for synthesis passes
 * (dependency-selection.ts: `workspace-set` for a workspace manifest, `alias-config` for a
 * read JSON config).
 */
const WHOLE_DOMAIN_READS: Readonly<Partial<Record<ObservedContextMethod, string>>> = {
  getWorkspacePackages: 'workspace-set',
  getProjectAliases: 'alias-config',
  getNearestAliases: 'alias-config',
};

/** A lookup made while computing a memo is also a read of every partition that uses it. */
export class SynthesisReads implements ResolutionReadCapture {
  private readonly partitions = new Map<string, Map<string, Read>>();
  private readonly memoReads = new WeakMap<object, Map<string, Map<string, Read>>>();
  private active?: Map<string, Read>;

  constructor(private readonly boundary: string, private readonly pass: string, private readonly enabled = true) {}

  private merge(reads: Map<string, Read>): void {
    for (const [address, read] of reads) {
      if (read[2] || !this.active?.has(address)) this.active?.set(address, read);
    }
  }

  inPartition<T>(partition: string, run: () => T): T {
    if (!this.enabled) return run();
    let reads = this.partitions.get(partition);
    if (!reads) this.partitions.set(partition, reads = new Map());
    const parent = this.active;
    this.active = reads;
    try { return run(); } finally { this.active = parent; }
  }

  /**
   * Run a look-up with no read recorded. The caller posts the reads that cover its
   * answer (`synthesis-key` keys, tail-synthesis/synthesis-keys.ts), since the key
   * that covers an answer can be known only after the look-up runs.
   */
  lookUp<T>(run: () => T): T {
    const parent = this.active;
    this.active = undefined;
    try { return run(); } finally { this.active = parent; }
  }

  /** True while a partition, or a memo fill outside every partition, records reads. */
  get recording(): boolean {
    return this.active !== undefined;
  }

  /**
   * `inPartition` for an async `run`: the partition stays active until the
   * promise settles, so a read made after an `await` in `run` lands in it. The
   * caller must not run another capture on this instance while it waits.
   */
  async inPartitionAsync<T>(partition: string, run: () => Promise<T>): Promise<T> {
    if (!this.enabled) return run();
    let reads = this.partitions.get(partition);
    if (!reads) this.partitions.set(partition, reads = new Map());
    const parent = this.active;
    this.active = reads;
    try { return await run(); } finally { this.active = parent; }
  }

  read(kind: string, key: string, empty = false): void {
    if (!this.active) return;
    const address = JSON.stringify([kind, key]);
    if (empty || !this.active.has(address)) this.active.set(address, [kind, key, empty]);
  }

  /**
   * A hierarchy read. Synthesis stores the lookup alone: its derived reads hold no
   * visibility role, which the resolver's capture adds for its producers.
   */
  readHierarchy(kind: HierarchyReadKind, key: string, empty: boolean): void {
    this.read(kind, key, empty);
  }

  /**
   * Fill a memo entry and save the reads the fill made under (memo, key). With no
   * partition recording reads the fill is detached: it records into a map of its
   * own, saved for the partitions that hit the entry (replayMemo) and merged into
   * none, as the resolver's capture does (resolution-dependencies.ts captureMemo).
   */
  captureMemo<T>(memo: object, key: string, run: () => T): T {
    if (!this.enabled) return run();
    const parent = this.active;
    const reads = new Map<string, Read>();
    this.active = reads;
    try {
      const result = run();
      let entries = this.memoReads.get(memo);
      if (!entries) this.memoReads.set(memo, entries = new Map());
      entries.set(key, reads);
      return result;
    } finally {
      this.active = parent;
      this.merge(reads);
    }
  }

  replayMemo(memo: object, key: string): void {
    const reads = this.memoReads.get(memo)?.get(key);
    if (!reads) {
      // No fill of this capture saved reads for the entry: it was filled through a
      // context without captureDependencyMemo, or by another capture. Its reads have
      // no key to record, so a hit while a partition (or a detached fill) records
      // reads fails loudly instead of recording nothing.
      if (!this.active) return;
      throw new Error(`Synthesis memo entry ${JSON.stringify(key)} of ${this.pass} was hit with no saved reads while reads are recorded`);
    }
    this.merge(reads);
  }

  memo<T>(memo: Map<string, T>, key: string, run: () => T): T {
    if (memo.has(key)) {
      this.replayMemo(memo, key);
      return memo.get(key)!;
    }
    const result = this.captureMemo(memo, key, run);
    memo.set(key, result);
    return result;
  }

  reads(partition: string): DerivedRead[] {
    return Array.from(this.partitions.get(partition)?.values() ?? [], ([lookupKind, lookupKey, empty]) => (
      { boundary: this.boundary, pass: this.pass, partition, lookupKind, lookupKey, empty }
    ));
  }

  /**
   * The context a pass reads through: every ResolutionContext member is keyed as
   * the resolver's reads are (resolution/dependency-reads.ts), or fails loudly.
   * The view is a plain object, not the observer's proxy: passes assign members on
   * their view (vuex, react-router, const-alias), and an assignment through the
   * proxy would land on the resolver's own context.
   */
  context(context: ResolutionContext): ResolutionContext {
    if (!this.enabled) return context;
    const observed = observeResolutionContext(context, this);
    const view: Record<string, unknown> = { ...observed };
    for (const member of Object.keys(OBSERVER_ANSWERED) as Array<keyof typeof OBSERVER_ANSWERED>) {
      const answer = observed[member];
      if (answer !== undefined) view[member] = answer;
    }
    for (const [member, kind] of Object.entries(WHOLE_DOMAIN_READS) as Array<[ObservedContextMethod, string]>) {
      const method = observed[member] as ((...args: never[]) => unknown) | undefined;
      if (typeof method !== 'function') continue;
      view[member] = (...args: never[]) => {
        const answer = method(...args);
        this.read(kind, '', answer == null || answer === false || Array.isArray(answer) && answer.length === 0);
        return answer;
      };
    }
    return view as unknown as ResolutionContext;
  }
}
