import type { Node, UnresolvedReference } from '../types';
import { isAngularRoute } from '../resolution/frameworks/angular-router';
import { elysiaMountRoutes } from '../resolution/frameworks/elysia';
import { expressMountRoutes } from '../resolution/frameworks/express';
import { fastapiMountRoutes } from '../resolution/frameworks/python';
import { getAllFrameworkResolvers } from '../resolution/frameworks';
import { laravelMountRoutes } from '../resolution/frameworks/laravel';
import { reactConstantRouteNames, reactRouteTableNodes, readsReactRouteTable } from '../resolution/frameworks/react';
import { PostExtractPartitions, type PostExtractScope, type PostExtractWork } from '../resolution/frameworks/post-extract-partitions';
import type { CrossFileNodes, FrameworkResolver, ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';

export type { PostExtractScope } from '../resolution/frameworks/post-extract-partitions';

export interface PostExtractReferenceChanges {
  appended: UnresolvedReference[];
  removed: UnresolvedReference[];
  removedNodeIds: string[];
}

export interface ScopedPostExtractResult extends PostExtractWork {
  detectorVisits: number;
  nodes: Node[];
  crossFile: Array<{ result: CrossFileNodes; paths?: ReadonlySet<string>; changes: PostExtractReferenceChanges }>;
  updates: DerivedPartitionUpdate[];
}

interface PostExtractHooks {
  applyNodes?: (nodes: readonly Node[]) => void;
  reconcile?: (result: CrossFileNodes, paths?: ReadonlySet<string>, changes?: PostExtractReferenceChanges) => void;
}

const GLOBAL = '\0';
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/;
const COHORT_INPUTS: Partial<Record<string, RegExp>> = {
  'angular-router': SCRIPT, aspnet: /\.cs$/i, nestjs: SCRIPT,
};

type RenameEvaluator = (context: ResolutionContext, partitions: PostExtractPartitions, active: boolean) => Node[];
const RENAME_BY_PARTITION: Record<string, RenameEvaluator> = {
  express: expressMountRoutes,
  elysia: elysiaMountRoutes,
  react: reactConstantRouteNames,
  fastapi: fastapiMountRoutes,
  laravel: laravelMountRoutes,
};

/** Evaluate writers in resolver order, with cross-file node generation after route renames. */
export function runScopedPostExtract(frameworks: readonly FrameworkResolver[], context: ResolutionContext,
  scope?: PostExtractScope, hooks?: PostExtractHooks): ScopedPostExtractResult {
  const work: ScopedPostExtractResult = { nodes: [], crossFile: [], updates: [], visits: 0, postingReads: 0, detectorVisits: 0 };
  const active = new Set(frameworks.map(framework => framework.name));
  const previous = new Set(scope?.previousFrameworks);
  const registry = getAllFrameworkResolvers().filter(framework => framework.postExtract || framework.crossFileNodes);
  const ordered = new Map(frameworks.map(framework => [framework.name, framework]));
  for (const framework of registry) {
    if (previous.has(framework.name) && !ordered.has(framework.name)) ordered.set(framework.name, framework);
  }
  const detectorWork: PostExtractWork = { visits: 0, postingReads: 0 };
  for (const framework of registry) {
    const detector = new PostExtractPartitions(`${framework.name}:detector`, context, scope, detectorWork);
    if (!scope || active.has(framework.name) !== previous.has(framework.name) || detector.dirtyPaths(() => false).size) {
      detector.evaluate(GLOBAL, view => framework.detect(view));
      for (const update of detector.updates()) work.updates.push(update);
    }
  }
  work.detectorVisits = detectorWork.visits;
  work.postingReads += detectorWork.postingReads;
  for (const framework of ordered.values()) {
    if (!framework.postExtract) continue;
    const partitions = new PostExtractPartitions(framework.name, context, scope, work);
    const evaluate = RENAME_BY_PARTITION[framework.name];
    const enabled = active.has(framework.name);
    const changes = evaluate
      ? evaluate(context, partitions, enabled)
      : evaluateCohortRename(framework, context, partitions, enabled, previous.has(framework.name));
    for (const node of changes) work.nodes.push(node);
    hooks?.applyNodes?.(changes);
    for (const update of partitions.updates()) work.updates.push(update);
  }
  for (const framework of ordered.values()) {
    if (!framework.crossFileNodes) continue;
    const partitions = new PostExtractPartitions(`${framework.name}:cross-file`, context, scope, work);
    const enabled = active.has(framework.name);
    const edit = scope && partitions.dirtyPaths(() => false).size > 0;
    const react = framework.name === 'react';
    const newConsumer = scope?.changedPaths.some(file => react ? readsReactRouteTable(file, context) : SCRIPT.test(file));
    if (scope && enabled === previous.has(framework.name) && !edit && !newConsumer) continue;
    const evaluated = partitions.evaluate(GLOBAL, view => {
      if (react) return reactRouteTableNodes(view, enabled);
      const result = framework.crossFileNodes!(view);
      return enabled ? result : { ...result, nodes: [], references: [] };
    }, 'cohort');
    const { paths, changes } = crossFileChanges(partitions, evaluated);
    work.crossFile.push({ result: evaluated, paths, changes });
    hooks?.reconcile?.(evaluated, paths, changes);
    for (const update of partitions.updates()) work.updates.push(update);
  }
  return work;
}


type Renamed = [id: string, file: string, original: string, derived: string];

/** Preserve passes whose current winner or cap uses an ordered app-wide candidate set. */
function evaluateCohortRename(framework: FrameworkResolver, context: ResolutionContext, partitions: PostExtractPartitions,
  active: boolean, wasActive: boolean): Node[] {
  const scope = partitions.scope;
  if (scope && active === wasActive && !partitions.dirtyPaths(() => false).size &&
      !scope.changedPaths.some(file => changesCohort(framework.name, file, context, partitions))) return [];
  const old = new Map<string, Renamed>();
  for (const read of partitions.prior(GLOBAL)) {
    if (read.lookupKind === 'renamed-route') {
      const route = JSON.parse(read.lookupKey) as Renamed;
      old.set(route[0], route);
    }
  }
  const rawCache = new Map<string, Map<string, Node>>();
  const renames = (nodes: Node[]) => nodes.map(node => {
    const record = old.get(node.id);
    if (!record || node.name !== record[3]) return node;
    let raw = rawCache.get(node.filePath);
    if (!raw && scope?.readRawNodes) {
      raw = new Map(scope.readRawNodes(node.filePath).map(row => [row.id, row]));
      rawCache.set(node.filePath, raw);
    }
    return { ...node, name: raw?.get(node.id)?.name ?? record[2] };
  });
  const desired = partitions.evaluate(GLOBAL, view => {
    if (!active) return [];
    return framework.postExtract!({
      ...view,
      getNodesByKind: kind => renames(view.getNodesByKind(kind)),
      getNodesInFile: file => renames(view.getNodesInFile(file)),
    });
  }, 'cohort');
  const actualByFile = new Map<string, Map<string, Node>>();
  const work: Node[] = [];
  for (const node of desired) {
    const actual = current(node.id, node.filePath);
    if (!actual) continue;
    const original = renames([actual])[0]!;
    if (node.name !== original.name) {
      partitions.record(GLOBAL, 'renamed-route', JSON.stringify([node.id, node.filePath, original.name, node.name]));
    }
    if (node.name !== actual.name || node.qualifiedName !== actual.qualifiedName) work.push(node);
    old.delete(node.id);
  }
  for (const [id, file, original, derived] of old.values()) {
    const actual = current(id, file);
    if (actual?.name === derived && original !== derived) work.push({ ...actual, name: original });
  }
  return work;

  function current(id: string, file: string): Node | undefined {
    let nodes = actualByFile.get(file);
    if (!nodes) {
      nodes = new Map(context.getNodesInFile(file).map(node => [node.id, node]));
      actualByFile.set(file, nodes);
    }
    return nodes.get(id);
  }
}

function changesCohort(pass: string, file: string, context: ResolutionContext, partitions: PostExtractPartitions): boolean {
  if (!COHORT_INPUTS[pass]?.test(file)) return false;
  const contains = (word: string) => context.fileContains?.(file, word) ?? context.readFile(file)?.includes(word) ?? false;
  switch (pass) {
    case 'angular-router':
      return contains('loadChildren') || context.getNodesInFile(file).some(isAngularRoute);
    case 'aspnet':
      if (contains('MapGroup')) return true;
      break;
    case 'nestjs':
      if (/\.module\.(m?[jt]s|cjs)$/.test(file) || contains('NestFactory') || contains('@Controller')) return true;
      break;
  }
  // A missing class can become the first matching declaration when the file
  // adds it. Existing candidates have path reads from their inspection.
  for (const node of context.getNodesInFile(file)) {
    if (node.kind === 'route') return true;
    if ((node.kind === 'class' || node.kind === 'struct') && !partitions.lookup('name', node.name).next().done) return true;
  }
  return false;
}

function crossFileChanges(partitions: PostExtractPartitions, result: CrossFileNodes) {
  const scope = partitions.scope;
  const removed = new Map<string, UnresolvedReference[]>();
  const oldNodes = new Map<string, string>();
  const paths = new Set<string>();
  const previousRefs: Array<[number, UnresolvedReference]> = [];
  for (const read of partitions.prior(GLOBAL)) {
    if (read.lookupKind === 'node-output') {
      const [id, file] = JSON.parse(read.lookupKey) as [string, string];
      oldNodes.set(id, file);
      paths.add(file);
    } else if (read.lookupKind === 'reference-output') {
      previousRefs.push(JSON.parse(read.lookupKey) as [number, UnresolvedReference]);
    }
  }
  previousRefs.sort(([left], [right]) => left - right);
  for (const [, ref] of previousRefs) {
    const bucket = removed.get(ref.fromNodeId);
    if (bucket) bucket.push(ref);
    else removed.set(ref.fromNodeId, [ref]);
  }
  for (const node of result.nodes) {
    if (!result.owns(node)) continue;
    partitions.record(GLOBAL, 'node-output', JSON.stringify([node.id, node.filePath]));
    oldNodes.delete(node.id);
    paths.add(node.filePath);
  }
  const changedFiles = new Set(scope?.changedPaths);
  const unchangedById = new Set<string>();
  const nextById = new Map<string, CrossFileNodes['references']>();
  for (const [index, ref] of result.references.entries()) {
    partitions.record(GLOBAL, 'reference-output', JSON.stringify([index, ref]));
    const bucket = nextById.get(ref.fromNodeId);
    if (bucket) bucket.push(ref);
    else nextById.set(ref.fromNodeId, [ref]);
  }
  for (const [id, refs] of nextById) {
    if (changedFiles.has(refs[0]!.filePath)) continue;
    if (JSON.stringify(refs) === JSON.stringify(removed.get(id))) {
      unchangedById.add(id);
      removed.delete(id);
    }
  }
  const changes: PostExtractReferenceChanges = {
    appended: result.references.filter(ref => !unchangedById.has(ref.fromNodeId)),
    removed: previousRefs.flatMap(([, ref]) => removed.has(ref.fromNodeId) ? [ref] : []),
    removedNodeIds: [...oldNodes.keys()],
  };
  return { paths: scope ? paths : undefined, changes };
}
