import { posix } from 'node:path';
import type { DerivedPartitionUpdate } from '../../shared/replay-derived-dependencies';
import { UnprovedOverlayPatch } from '../../shared/replay-patch-proof';
import type { DerivedRead } from '../../shared/resolution-dependencies';
import { NODE_KINDS, type Node } from '../../types';
import { isDeclarationFile } from '../ambient-modules';
import { contentClassesOfBytes, contentClassesReadText, mayBeInContentClass } from '../content-classes';
import { changesPythonRootInput } from '../import-resolver';
import { observeInputText, type InputReader } from '../input-reader';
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
  /**
   * The source file list differs from the predecessor's in membership or order, so getAllFiles
   * answers differently. Absent means unknown: the partitions that read the list are selected.
   */
  sourceOrderChanged?: boolean;
  /**
   * The sources that entered or left the indexed list: each changes its directory's listing
   * (ruling 206), and a Python one can move a root (ruling 202). Absent: every changed path,
   * unless sourceOrderChanged is false.
   */
  enteredOrLeftPaths?: readonly string[];
  /**
   * Whether the change can move the Python root set (ruling 202): the keyed patch's decision, a root
   * input changed (changesPythonRootInput) or a folder gained its first Python source or lost its last
   * (the selection's probe, replay-dependency-selection.ts movesPythonFolders), the test by which it
   * stages the roots before this pass (C2Review3 finding 1). Absent: a root input changed, or any
   * Python source entered or left.
   */
  pythonRootsMayMove?: boolean;
  /**
   * The content classes (resolution/content-classes.ts) a changed source indexed now is in, as the
   * reference selection touches ('content-class', id). Absent: read from each changed source's text.
   */
  changedContentClasses?: readonly string[];
  orderedPaths?: readonly string[];
  readRawNodes?(file: string): Node[];
}

export interface PostExtractWork {
  visits: number;
  postingReads: number;
}

const BOUNDARY = 'post-extract';
/** The node-keyed lookup kinds. A partition that reads one also records ('read-kind', kind). */
const NODE_KEY_KINDS = ['name', 'name-folded', 'qualified-name', 'node', 'kind'] as const;
type NodeKeyKind = (typeof NODE_KEY_KINDS)[number];
const NODE_KEY_KIND = new Set<string>(NODE_KEY_KINDS);
const READ_KIND = 'read-kind';
const KNOWN_NODE_KINDS = new Set<string>(NODE_KINDS);

type Recorder = (kind: string, key: string, empty?: boolean) => void;

/** Context properties the post-extract view answers itself; every other method goes through `recordRead`. */
type ViewAnswered = 'input' | 'observeDependency' | 'observePythonLookup' | 'captureDependencyMemo' |
  'replayDependencyMemo' | 'isOutOfRepoImport';

/**
 * Every ResolutionContext method a post-extract pass reads through the observed view. `recordRead`
 * has a case for each, so a method added to the context does not compile until it records a key
 * that `dirtyPaths` looks up or throws. dependency-reads.ts's ObservedContextMethod has the same
 * shape over that view's own answered set.
 */
export type PostExtractContextMethod = Exclude<keyof ResolutionContext, ViewAnswered>;

function empty(answer: unknown): boolean {
  return answer === null || answer === undefined || answer === false ||
    (Array.isArray(answer) && answer.length === 0);
}

/**
 * A read no lookup can select: its partition would keep a stale answer, so the pass stops instead. The
 * refusal is the keyed patch's own (requirePatch), so a keyed sync takes its recorded fallback with this
 * reason rather than crash (C2Review M2).
 */
function unkeyed(read: string): never {
  throw new UnprovedOverlayPatch(`post-extract read ${read} is unkeyed: no dirtyPaths lookup selects its partition when the answer changes`);
}

/** Record the keys one call read, each a key `dirtyPaths` looks up when the answer can change. */
function recordRead(method: PostExtractContextMethod, args: readonly unknown[], answer: unknown,
  target: ResolutionContext, record: Recorder): void {
  const first = typeof args[0] === 'string' ? args[0] : '';
  const missing = empty(answer);
  // A by-name answer also records each answer node's file, so a change that removes the node
  // selects the reader without the predecessor's names.
  const answerFiles = (nodes: readonly Node[] | null | undefined) => {
    for (const node of nodes ?? []) record('path', node.filePath);
  };
  switch (method) {
    case 'fileContains':
      record(answer === false ? 'file-content-hint' : 'path', first, missing);
      break;
    case 'fileExists':
    case 'fileHasExportedNode':
    case 'getExportedNodesInFile':
    case 'getFileLines':
    case 'getImportMappings':
    case 'getNodesInFile':
    case 'getNodesInFileNamed':
    case 'getReExports':
    case 'isIndexedFile':
    case 'noteModuleConfigFile':
    case 'readFile':
    case 'scanFile':
      record('path', first, missing);
      break;
    case 'getNodesByName':
      record('name', first, missing);
      answerFiles(answer as Node[]);
      break;
    case 'getMethodMatches': {
      // A filter of getNodesByName(methodName).
      record('name', typeof args[1] === 'string' ? args[1] : '', missing);
      answerFiles(answer as Node[]);
      break;
    }
    case 'isAbsentName':
      record('name', first, answer === true);
      if (answer === false) answerFiles(target.getNodesByName(first));
      break;
    case 'getNodesByLowerName':
      record('name-folded', first.toLowerCase(), missing);
      answerFiles(answer as Node[]);
      break;
    case 'getNodesByQualifiedName':
      record('qualified-name', first, missing);
      answerFiles(answer as Node[]);
      break;
    case 'getNodeById':
      record('node', first, missing);
      break;
    case 'getNodesByKind':
    case 'iterateNodesByKind':
      record('kind', first, missing);
      break;
    case 'getNodeNamesOfKinds':
      for (const kind of (args[1] ?? []) as readonly string[]) record('kind', kind, missing);
      break;
    case 'getCppIncludeNodes':
      record('kind', 'import', missing);
      break;
    case 'getAllFiles':
      record('file-order', '', missing);
      break;
    case 'listDirectories':
      record('directory', first, missing);
      break;
    case 'getAmbientDeclaration':
      record('node', first);
      record('ambient', '', missing);
      break;
    case 'getDeclarationFiles':
    case 'getWitnessedAmbientModuleScan':
      record('ambient', '', missing);
      break;
    case 'getPythonModuleLayout':
      // Its index is built from the file list and the services' config files.
      record('file-order', '');
      record('module-config', '', missing);
      break;
    case 'getNearestAliases':
    case 'getProjectAliases':
    case 'getWorkspacePackages':
    case 'resolveModuleFile':
    case 'isDeclaredPackage': {
      if (method === 'getNearestAliases' || method === 'isDeclaredPackage' || method === 'resolveModuleFile') {
        const from = method === 'getNearestAliases' ? args[0] : args[1];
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
      // pnpm lists its workspace packages in YAML, which the module-config lookup does not match.
      if (method === 'getWorkspacePackages') record('path', 'pnpm-workspace.yaml');
      if (method !== 'isDeclaredPackage') record('module-config', '', missing);
      break;
    }
    case 'getProjectRoot':
    case 'rememberNode':
      // A constant and a cache write: neither reads the graph.
      break;
    case 'resolveImport':
    case 'getSupertypes':
    case 'getSupertypeNodes':
    case 'getSuperclassNodes':
    case 'getGoPackageDir':
    case 'goUnreadMethod':
    case 'getPhpWebRoot':
    case 'readCSharpProjectFiles':
    case 'readVbProjectInfo':
    case 'getCppIncludeDirs':
    case 'getCargoCrates':
      // Resolution edges, module layouts and derived project inputs: no post-extract lookup
      // vocabulary covers them, and no post-extract pass reads them.
      return unkeyed(method);
    case 'filesInContentClass':
    case 'filesInContentClassAmong':
      // A file that joins the class is in it now, which the class's key selects; a member that
      // leaves is selected through its own source, which its reader read (ruling 199).
      record('content-class', first, missing);
      break;
    case 'getFilesInDirectory':
      // The indexed files directly in the directory ('' is the root), not those of its
      // subdirectories (QueryBuilder.getFilesInDirectory): selected when a source enters or leaves
      // that directory, not by an edit in place (ruling 206).
      record('directory-files', first, missing);
      break;
    case 'stagedPythonRoots':
      // The Python root set a keyed sync proved unchanged (ruling 202), selected as the module
      // search's own root-set read is: when a change can move a root. No staged set is not an
      // empty root set: the layout then builds the whole index through this view.
      record('pythonSearchRoots', '');
      break;
    default: {
      const unhandled: never = method;
      unkeyed(String(unhandled));
    }
  }
}

/** Direct input reads, keyed as the paths and directories they name. */
function observeInput(input: InputReader, root: string, record: Recorder): InputReader {
  const relative = (file: string) => file === root ? '.' : file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
  const reader = observeInputText(input, (file, answer) => record('path', relative(file), answer === null));
  return Object.assign(reader, {
    kind(file: string, options?: Parameters<InputReader['kind']>[1]) {
      const answer = input.kind(file, options);
      record('path', relative(file), answer === 'absent');
      return answer;
    },
    list(directory: string, options: Parameters<InputReader['list']>[1]) {
      const answer = input.list(directory, options);
      record('directory', relative(directory), answer.length === 0);
      return answer;
    },
    derived(name: string): never {
      return unkeyed(`input.derived(${name})`);
    },
  });
}

type MemoRead = readonly [kind: string, key: string, empty: boolean];

/**
 * The reads each dependency-memo fill made through a post-extract view, by memo and key. A memo can
 * outlive the view that filled it, so a hit in another partition records the fill's reads there.
 */
const memoReads = new WeakMap<object, Map<string, readonly MemoRead[]>>();

/** Record the keys read by one invocation without replacing the underlying source witnesses. */
export function observePostExtract(context: ResolutionContext, recordPartition: Recorder): ResolutionContext {
  const methods = new Map<PropertyKey, unknown>();
  // The reads of each memo fill in progress, innermost last.
  const fills: MemoRead[][] = [];
  const record: Recorder = (kind, key, missing = false) => {
    for (const fill of fills) fill.push([kind, key, missing]);
    recordPartition(kind, key, missing);
  };
  return new Proxy(context, {
    get(target, property, receiver) {
      if (methods.has(property)) return methods.get(property);
      const value: unknown = Reflect.get(target, property, receiver);
      let answered: unknown;
      switch (property) {
        case 'input':
          if (value === undefined) return value;
          answered = observeInput(value as InputReader, target.getProjectRoot(), record);
          break;
        case 'captureDependencyMemo': {
          const capture: NonNullable<ResolutionContext['captureDependencyMemo']> = <T>(memo: object, key: string, read: () => T): T => {
            const reads: MemoRead[] = [];
            fills.push(reads);
            try {
              const answer = typeof value === 'function' ? Reflect.apply(value, target, [memo, key, read]) as T : read();
              let saved = memoReads.get(memo);
              if (!saved) memoReads.set(memo, (saved = new Map()));
              saved.set(key, reads);
              return answer;
            } finally {
              fills.pop();
            }
          };
          answered = capture;
          break;
        }
        case 'replayDependencyMemo': {
          const replay: NonNullable<ResolutionContext['replayDependencyMemo']> = (memo, key) => {
            if (typeof value === 'function') Reflect.apply(value, target, [memo, key]);
            const reads = memoReads.get(memo)?.get(key);
            if (!reads) {
              // Refused as unkeyed() is: a keyed sync takes its recorded fallback (C2Review M2).
              throw new UnprovedOverlayPatch(`post-extract memo hit on ${JSON.stringify(key)} has no fill recorded through a ` +
                'post-extract view, so its reads cannot be recorded for this partition');
            }
            for (const [kind, readKey, missing] of reads) record(kind, readKey, missing);
          };
          answered = replay;
          break;
        }
        case 'observeDependency': {
          const observe: NonNullable<ResolutionContext['observeDependency']> = (kind, key, missing) => {
            if (typeof value === 'function') Reflect.apply(value, target, [kind, key, missing]);
            record(kind, key, missing === true);
          };
          answered = observe;
          break;
        }
        case 'observePythonLookup': {
          const observe: ResolutionContext['observePythonLookup'] = (probe, args, answer) => {
            if (typeof value === 'function') Reflect.apply(value, target, [probe, args, answer]);
            const kind = probe === 'pythonModuleFile' || probe === 'pythonPackageInit' ? 'path' :
              probe === 'pythonModuleDirectory' ? 'directory' : probe;
            record(kind, args[0] ?? '', answer === false);
          };
          answered = observe;
          break;
        }
        case 'isOutOfRepoImport': {
          if (typeof value !== 'function') return value;
          // Its reads go through the view it is handed.
          const classify: NonNullable<ResolutionContext['isOutOfRepoImport']> = (source, fromFile, language, observed) =>
            Reflect.apply(value, target, [source, fromFile, language, observed ?? receiver]) as boolean;
          answered = classify;
          break;
        }
        default: {
          // Object's own methods (toString, hasOwnProperty) read nothing.
          if (typeof value !== 'function' || typeof property === 'symbol' || Object.hasOwn(Object.prototype, property)) return value;
          const method = property as PostExtractContextMethod;
          answered = (...args: unknown[]) => {
            const answer: unknown = Reflect.apply(value, target, args);
            recordRead(method, args, answer, target, record);
            return answer;
          };
        }
      }
      methods.set(property, answered);
      return answered;
    },
  });
}

export class PostExtractPartitions {
  private readonly reads = new Map<string, Map<string, DerivedRead>>();
  private nodeKeys?: Map<NodeKeyKind, Set<string>>;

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
    if (this.scope && this.scope.sourceOrderChanged !== false) for (const read of this.lookup('file-order', '')) selected.add(read.partition);
    // A declaration file as ambient-modules.ts reads one, in any letter case (C2Review M3).
    if ([...paths].some(isDeclarationFile)) {
      for (const read of this.lookup('ambient', '')) selected.add(read.partition);
    }
    for (const id of this.changedContentClasses()) {
      for (const read of this.lookup('content-class', id)) selected.add(read.partition);
    }
    const enteredOrLeft = this.enteredOrLeft();
    // A listing holds a directory's direct children, so a source that entered or left changes
    // its parent's listing and no other (ruling 206 item 2).
    const listed = new Set(enteredOrLeft.map(file => posix.dirname(file)));
    for (const dir of listed) for (const read of this.lookup('directory-files', dir === '.' ? '' : dir)) selected.add(read.partition);
    // The Python root set (ruling 202) can move when a root input changes (a config by its text, an
    // `__init__.py` or `setup.py` by entering or leaving the list), or when a folder gains or loses
    // its first Python file, which only a Python source entering or leaving can do. The keyed patch
    // tells which, by the selection's probe; without it, any Python source that entered or left.
    const sources = [...(this.scope?.changedPaths ?? []), ...(this.scope?.changedInputPaths ?? [])];
    if (this.scope?.pythonRootsMayMove ??
      (changesPythonRootInput(sources, enteredOrLeft) || enteredOrLeft.some(file => file.endsWith('.py')))) {
      for (const read of this.lookup('pythonSearchRoots', '')) selected.add(read.partition);
    }
    for (const [kind, keys] of this.touchedNodeKeys()) {
      for (const key of keys) for (const read of this.lookup(kind, key)) selected.add(read.partition);
    }
    return selected;
  }

  /** The sources that entered or left the indexed list: the patch's, else every changed path unless the order held. */
  private enteredOrLeft(): readonly string[] {
    const scope = this.scope;
    if (!scope) return [];
    return scope.enteredOrLeftPaths ?? (scope.sourceOrderChanged === false ? [] : scope.changedPaths);
  }

  /**
   * The content classes a changed source is in now: the patch's, read through the checks its
   * selection uses, else each changed source's classes from its text as the context reads it.
   */
  private changedContentClasses(): Iterable<string> {
    const scope = this.scope;
    if (!scope) return [];
    if (scope.changedContentClasses) return scope.changedContentClasses;
    const classes = new Set<string>();
    for (const file of scope.changedPaths) {
      if (!mayBeInContentClass(file)) continue;
      const text = contentClassesReadText(file) ? this.context.readFile(file) : null;
      for (const id of contentClassesOfBytes(file, text === null ? null : Buffer.from(text))) classes.add(id);
    }
    return classes;
  }

  /**
   * The node keys the change can answer differently, as replay-dependency-selection.ts touches them
   * (putNode): after the change from the nodes the graph now holds in each changed file, an earlier
   * writer's renames included; before it from the changed node ids. A by-name read also recorded
   * its answer nodes' files, which covers a removed name. Only the kinds some partition of this
   * pass read are looked up, one seek each, so a pass that reads no node keys costs five seeks.
   */
  private touchedNodeKeys(): Map<NodeKeyKind, Set<string>> {
    if (this.nodeKeys) return this.nodeKeys;
    const keys = new Map<NodeKeyKind, Set<string>>();
    for (const kind of NODE_KEY_KINDS) if (!this.lookup(READ_KIND, kind).next().done) keys.set(kind, new Set());
    const scope = this.scope;
    if (scope && keys.size) {
      const add = (kind: NodeKeyKind, key: string) => keys.get(kind)?.add(key);
      for (const file of new Set([...scope.changedPaths, ...(scope.changedNodePaths ?? [])])) {
        for (const node of this.context.getNodesInFile(file)) {
          add('name', node.name);
          add('name-folded', node.name.toLowerCase());
          add('qualified-name', node.qualifiedName);
          add('node', node.id);
          add('kind', node.kind);
        }
      }
      // A node id begins with its kind (generateNodeId); one that names no known kind can be any.
      for (const id of scope.changedNodeIds ?? []) {
        add('node', id);
        const kind = id.slice(0, Math.max(0, id.indexOf(':')));
        if (KNOWN_NODE_KINDS.has(kind)) add('kind', kind);
        else for (const known of NODE_KINDS) add('kind', known);
      }
    }
    return (this.nodeKeys = keys);
  }

  record(partition: string, lookupKind: string, lookupKey: string, empty = false): void {
    let reads = this.reads.get(partition);
    if (!reads) this.reads.set(partition, (reads = new Map()));
    const key = JSON.stringify([lookupKind, lookupKey]);
    reads.set(key, { boundary: BOUNDARY, pass: this.pass, lookupKind, lookupKey, partition,
      empty: empty || (reads.get(key)?.empty ?? false) });
    if (NODE_KEY_KIND.has(lookupKind)) this.record(partition, READ_KIND, lookupKind);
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
