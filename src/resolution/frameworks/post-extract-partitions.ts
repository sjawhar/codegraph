import { posix } from 'node:path';
import type { DerivedPartitionUpdate } from '../../shared/replay-derived-dependencies';
import type { DerivedRead } from '../../shared/resolution-dependencies';
import type { Node } from '../../types';
import type { ResolutionContext } from '../types';

export interface PostExtractReads {
  byLookup(boundary: string, pass: string, lookupKind: string, lookupKey: string): Iterable<DerivedRead>;
  byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead>;
}

export interface PostExtractScope {
  previous: PostExtractReads;
  changedPaths: readonly string[];
  changedNodePaths?: ReadonlySet<string>;
  changedNodeIds?: ReadonlySet<string>;
  changedInputPaths?: readonly string[];
  previousFrameworks: readonly string[];
  orderedPaths?: readonly string[];
  readRawNodes?(file: string): Node[];
}

export interface PostExtractWork {
  visits: number;
  postingReads: number;
}

const BOUNDARY = 'post-extract';
const PATH_METHODS: Partial<Record<keyof ResolutionContext, true>> = {
  fileContains: true, fileExists: true, fileHasExportedNode: true, getExportedNodesInFile: true,
  getFileLines: true, getImportMappings: true, getNodesInFile: true, getNodesInFileNamed: true,
  getReExports: true, isIndexedFile: true, noteModuleConfigFile: true, readFile: true, scanFile: true,
};
const OTHER_METHODS: Partial<Record<keyof ResolutionContext, string>> = {
  getNodesByName: 'name', getNodesByLowerName: 'name-folded', getNodesByQualifiedName: 'qualified-name',
  getNodeById: 'node', getNodesByKind: 'kind', getAllFiles: 'file-order', listDirectories: 'directory',
};

function empty(answer: unknown): boolean {
  return answer === null || answer === undefined || answer === false ||
    (Array.isArray(answer) && answer.length === 0);
}

/** Record the keys read by one invocation without replacing the underlying source witnesses. */
export function observePostExtract(context: ResolutionContext,
  record: (kind: string, key: string, empty?: boolean) => void): ResolutionContext {
  const methods = new Map<PropertyKey, unknown>();
  return new Proxy(context, {
    get(target, property, receiver) {
      if (methods.has(property)) return methods.get(property);
      const value: unknown = Reflect.get(target, property, receiver);
      if (property === 'observeDependency' && typeof value !== 'function') return record;
      if (property === 'observePythonLookup') {
        const observe: ResolutionContext['observePythonLookup'] = (probe, args, answer) => {
          if (typeof value === 'function') Reflect.apply(value, target, [probe, args, answer]);
          const kind = probe === 'pythonModuleFile' || probe === 'pythonPackageInit' ? 'path' :
            probe === 'pythonModuleDirectory' ? 'directory' : probe;
          record(kind, args[0] ?? '', answer === false);
        };
        methods.set(property, observe);
        return observe;
      }
      if (typeof value !== 'function') return value;
      const method = property as keyof ResolutionContext;
      const call = (...args: unknown[]) => {
        const answer: unknown = Reflect.apply(value, target, args);
        const key = args[0];
        if (PATH_METHODS[method] && typeof key === 'string') {
          const kind = method === 'fileContains' && answer === false ? 'file-content-hint' : 'path';
          record(kind, key, empty(answer));
        }
        const kind = OTHER_METHODS[method];
        if (kind) record(kind, typeof key === 'string' ? key : '', empty(answer));
        if (method === 'getNearestAliases' || method === 'isDeclaredPackage' || method === 'resolveModuleFile') {
          const from = method === 'getNearestAliases' ? key : args[1];
          if (typeof from === 'string') {
            for (let dir = posix.dirname(from); ; dir = posix.dirname(dir)) {
              for (const config of ['package.json', 'tsconfig.json', 'jsconfig.json']) {
                record('path', posix.join(dir, config));
              }
              if (dir === '.' || dir === '/') break;
            }
          }
          if (method === 'resolveModuleFile' && typeof answer === 'string') record('path', answer);
        }
        if (method === 'getNearestAliases' || method === 'getProjectAliases' || method === 'getWorkspacePackages' ||
          method === 'resolveModuleFile' || method === 'getPythonModuleLayout') record('module-config', '', empty(answer));
        if (method === 'observeDependency' && typeof key === 'string' && typeof args[1] === 'string') {
          record(key, args[1], args[2] === true);
        }
        return answer;
      };
      methods.set(property, call);
      return call;
    },
  });
}

export class PostExtractPartitions {
  private readonly reads = new Map<string, Map<string, DerivedRead>>();

  constructor(readonly pass: string, private readonly context: ResolutionContext,
    readonly scope: PostExtractScope | undefined, private readonly work: PostExtractWork) {}

  *lookup(kind: string, key: string): IterableIterator<DerivedRead> {
    if (!this.scope) return;
    for (const read of this.scope.previous.byLookup(BOUNDARY, this.pass, kind, key)) {
      this.work.postingReads++;
      yield read;
    }
  }

  *prior(partition: string): IterableIterator<DerivedRead> {
    if (!this.scope) return;
    for (const read of this.scope.previous.byPartition(BOUNDARY, this.pass, partition)) {
      this.work.postingReads++;
      yield read;
    }
  }

  dirtyPaths(accepts: (file: string) => boolean): Set<string> {
    const files = [...(this.scope?.changedPaths ?? []), ...(this.scope?.changedNodePaths ?? [])];
    const selected = new Set(files.filter(accepts));
    const paths = new Set([...files, ...(this.scope?.changedInputPaths ?? [])]);
    const directories = new Set<string>();
    for (const file of paths) {
      for (const read of this.lookup('path', file)) selected.add(read.partition);
      // A partition that found the file without a needle (observePostExtract
      // records a false fileContains as a content hint) reads it again.
      for (const read of this.lookup('file-content-hint', file)) selected.add(read.partition);
      if (this.pass === 'fastapi' && file.endsWith('.py')) {
        for (const part of file.slice(0, -3).split('/')) {
          for (const read of this.lookup('pythonRootHeads', part)) selected.add(read.partition);
        }
        if (posix.basename(file) === '__init__.py') {
          for (const read of this.lookup('pythonSearchRoots', '')) selected.add(read.partition);
        }
      }
      for (let dir = posix.dirname(file); !directories.has(dir); dir = posix.dirname(dir)) {
        directories.add(dir);
        if (dir === '.' || dir === '/') break;
      }
    }
    for (const dir of directories) for (const read of this.lookup('directory', dir)) selected.add(read.partition);
    if (this.scope?.changedInputPaths?.some(file => /\.(?:json|toml|cfg|ini)$/.test(file))) {
      for (const read of this.lookup('module-config', '')) selected.add(read.partition);
    }
    return selected;
  }

  record(partition: string, lookupKind: string, lookupKey: string, empty = false): void {
    let reads = this.reads.get(partition);
    if (!reads) this.reads.set(partition, (reads = new Map()));
    const key = JSON.stringify([lookupKind, lookupKey]);
    reads.set(key, { boundary: BOUNDARY, pass: this.pass, lookupKind, lookupKey, partition,
      empty: empty || (reads.get(key)?.empty ?? false) });
  }

  evaluate<T>(partition: string, evaluate: (context: ResolutionContext) => T,
    mode: 'partition' | 'seek' | 'cohort' = 'partition'): T {
    this.work.visits++;
    if (mode === 'seek') return evaluate(this.context);
    if (!this.reads.has(partition)) this.reads.set(partition, new Map());
    const visited = mode === 'cohort' ? new Set<string>() : undefined;
    return evaluate(observePostExtract(this.context, (kind, key, missing) => {
      if (visited && (kind === 'path' || kind === 'file-content-hint') && !visited.has(key)) {
        visited.add(key);
        this.work.visits++;
      }
      this.record(partition, kind, key, missing);
    }));
  }

  /** Replace the predecessor partition with an empty receipt. */
  clear(partition: string): void {
    this.reads.set(partition, new Map());
  }

  updates(): DerivedPartitionUpdate[] {
    return [...this.reads].map(([partition, reads]) => ({
      boundary: BOUNDARY, pass: this.pass, partition, reads: [...reads.values()],
    }));
  }
}

/** Match the binary order of SQLite's file and node queries. */
export function compareSourcePaths(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a), Buffer.from(b));
}

type RouteNameChange = [id: string, before: string, after: string];

/** Rebuild one writer's route names from the payload it received before its previous write. */
export function reconcileRouteNames(partitions: PostExtractPartitions, file: string, routes: readonly Node[],
  evaluate: (original: Node[], context: ResolutionContext) => readonly Node[]): Node[] {
  const previous = new Map<string, RouteNameChange>();
  for (const read of partitions.prior(file)) {
    if (read.lookupKind !== 'route-name') continue;
    const entry = JSON.parse(read.lookupKey) as RouteNameChange;
    previous.set(entry[0], entry);
  }
  const replaced = partitions.scope?.changedPaths.includes(file);
  const original = routes.map(route => {
    const record = previous.get(route.id);
    if (!record || replaced || partitions.scope?.changedNodeIds?.has(route.id) || route.name !== record[2]) return route;
    return { ...route, name: record[1] };
  });
  const wanted = partitions.evaluate(file, view => evaluate(original, view));
  const byId = new Map(wanted.map(node => [node.id, node]));
  const changed: Node[] = [];
  for (const [index, node] of original.entries()) {
    const next = byId.get(node.id) ?? node;
    if (next.name !== node.name) {
      partitions.record(file, 'route-name', JSON.stringify([node.id, node.name, next.name]));
      partitions.record(file, 'written-routes', '');
    }
    if (next.name !== routes[index]!.name) changed.push(next);
  }
  return changed;
}
