import type { DerivedRead } from '../shared/resolution-dependencies';
import { observeInputText } from './input-reader';
import type { ResolutionContext } from './types';

type Read = [kind: string, key: string, empty: boolean];

/** A lookup made while computing a memo is also a read of every partition that uses it. */
export class SynthesisReads {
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

  read(kind: string, key: string, empty = false): void {
    if (!this.active) return;
    const address = JSON.stringify([kind, key]);
    if (empty || !this.active.has(address)) this.active.set(address, [kind, key, empty]);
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

  context(context: ResolutionContext): ResolutionContext {
    if (!this.enabled) return context;
    const bind = <A extends unknown[], T>(kind: string, read: (...args: A) => T, key: (...args: A) => string) =>
      (...args: A): T => {
        const answer = read(...args);
        this.read(kind, key(...args), answer == null || answer === false || (Array.isArray(answer) && answer.length === 0));
        return answer;
      };
    const first = (key: string) => key;
    const global = () => '';
    return {
      ...context,
      input: observeInputText(context.input, (file, answer) => this.read('source', file, answer === null)),
      observeDependency: (kind, key, empty) => this.read(kind, key, empty),
      captureDependencyMemo: (memo, key, read) => this.captureMemo(memo, key, read),
      replayDependencyMemo: (memo, key) => this.replayMemo(memo, key),
      getNodesInFile: bind('graph-file', context.getNodesInFile, first),
      getNodesByName: bind('name', context.getNodesByName, first),
      getNodeById: context.getNodeById && bind('node', context.getNodeById, first),
      readFile: bind('source', context.readFile, first),
      fileExists: bind('path-exists', context.fileExists, first),
      isIndexedFile: context.isIndexedFile && bind('graph-file', context.isIndexedFile, first),
      getAllFiles: bind('source-order', context.getAllFiles, global),
      getImportMappings: bind('source', context.getImportMappings, first),
      getReExports: context.getReExports && bind('source', context.getReExports, first),
      getNearestAliases: context.getNearestAliases && bind('alias-config', context.getNearestAliases, global),
      getProjectAliases: context.getProjectAliases && bind('alias-config', context.getProjectAliases, global),
      getWorkspacePackages: context.getWorkspacePackages && bind('workspace-set', context.getWorkspacePackages, global),
      isDeclaredPackage: context.isDeclaredPackage && bind('declared-package', context.isDeclaredPackage, global),
      getSuperclassNodes: context.getSuperclassNodes && (id => {
        const parents = context.getSuperclassNodes!(id);
        this.read('extends', id, parents.length === 0);
        for (const parent of parents) this.read('node', parent.id);
        return parents;
      }),
    };
  }
}
