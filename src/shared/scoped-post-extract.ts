import type { Node, UnresolvedReference } from '../types';
import { angularRouteNames } from '../resolution/frameworks/angular-router';
import { aspnetRouteNames } from '../resolution/frameworks/csharp';
import { elysiaMountRoutes } from '../resolution/frameworks/elysia';
import { expressMountRoutes } from '../resolution/frameworks/express';
import { fastapiMountRoutes } from '../resolution/frameworks/python';
import { getAllFrameworkResolvers } from '../resolution/frameworks';
import { laravelMountRoutes } from '../resolution/frameworks/laravel';
import { nestRouteNames } from '../resolution/frameworks/nestjs';
import { isTableRoute, planReactRouteTables, reactConstantRouteNames, readsReactRouteTable } from '../resolution/frameworks/react';
import { REACT_TABLE_PASS } from '../resolution/frameworks/react-table-order';
import { PostExtractPartitions, type PostExtractScope, type PostExtractWork } from '../resolution/frameworks/post-extract-partitions';
import { frameworkDetectionReads } from '../resolution/input-reader';
import type { CrossFileNodes, FrameworkResolver, ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';

export type { PostExtractScope } from '../resolution/frameworks/post-extract-partitions';
export { readReactReferenceOrder, type ReactOrderedReference } from '../resolution/frameworks/react-table-order';

export interface PostExtractReferenceChanges {
  appended: UnresolvedReference[];
  removed: UnresolvedReference[];
  removedNodeIds: string[];
  referenceOrder?: {
    pass: string;
    /** Coordinates align with the occurrence arrays above and use binary order. */
    appended: readonly string[];
    removed: readonly string[];
  };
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


type RenameEvaluator = (context: ResolutionContext, partitions: PostExtractPartitions, active: boolean) => Node[];
const RENAME_BY_PARTITION: Record<string, RenameEvaluator> = {
  express: expressMountRoutes,
  elysia: elysiaMountRoutes,
  react: reactConstantRouteNames,
  fastapi: fastapiMountRoutes,
  laravel: laravelMountRoutes,
  'angular-router': angularRouteNames,
  aspnet: aspnetRouteNames,
  nestjs: nestRouteNames,
};

/** Evaluate writers in resolver order, with cross-file node generation after route renames. */
export function runScopedPostExtract(frameworks: readonly FrameworkResolver[], context: ResolutionContext,
  scope?: PostExtractScope, hooks?: PostExtractHooks): ScopedPostExtractResult {
  const work: ScopedPostExtractResult = { nodes: [], crossFile: [], updates: [], visits: 0, postingReads: 0, detectorVisits: 0 };
  const active = new Set(frameworks.map(framework => framework.name));
  const previous = new Set(scope?.previousFrameworks);
  const registry = getAllFrameworkResolvers().filter(framework => framework.postExtract || framework.crossFileNodes);
  const activeFrameworks = new Map(frameworks.map(framework => [framework.name, framework]));
  const known = new Set(registry.map(framework => framework.name));
  const ordered = registry.flatMap(framework => {
    const current = activeFrameworks.get(framework.name);
    return current ? [current] : previous.has(framework.name) ? [framework] : [];
  });
  for (const framework of frameworks) if (!known.has(framework.name)) ordered.push(framework);
  const detectorWork: PostExtractWork = { visits: 0, postingReads: 0 };
  for (const framework of registry) {
    const detector = new PostExtractPartitions(`${framework.name}:detector`, context, scope, detectorWork);
    if (!scope || active.has(framework.name) !== previous.has(framework.name) || detector.dirtyPaths(() => false).size) {
      // The detector's derived reads re-run it (dirtyPaths); its input reads are framework detection's.
      frameworkDetectionReads(context.input, () => detector.evaluate(GLOBAL, view => framework.detect(view)));
      for (const update of detector.updates()) work.updates.push(update);
    }
  }
  work.detectorVisits = detectorWork.visits;
  work.postingReads += detectorWork.postingReads;
  const changedNodePaths = new Set(scope?.changedNodePaths);
  const changedNodeIds = new Set(scope?.changedNodeIds);
  const writerScope = scope && { ...scope, changedNodePaths, changedNodeIds };
  const latestNodes = new Map<string, Node>();
  let projected = new WeakMap<Node[], Node[]>();
  function project(nodes: Node[]): Node[] {
    let result = projected.get(nodes);
    if (!result) {
      result = nodes.map(node => latestNodes.get(node.id) ?? node);
      projected.set(nodes, result);
    }
    return result;
  }
  // Resolver caches can still contain the inputs from before the earlier
  // writer ran. The later writer needs the latest route payload at that ID.
  const writerContext: ResolutionContext = {
    ...context,
    getNodesInFile(file) {
      const nodes = context.getNodesInFile(file);
      return changedNodePaths.has(file) ? project(nodes) : nodes;
    },
    getNodesByKind(kind) {
      const nodes = context.getNodesByKind(kind);
      return kind === 'route' && latestNodes.size ? project(nodes) : nodes;
    },
  };
  for (const framework of ordered) {
    if (!framework.postExtract) continue;
    const partitions = new PostExtractPartitions(framework.name, writerContext, writerScope, work);
    const evaluate = RENAME_BY_PARTITION[framework.name];
    const enabled = active.has(framework.name);
    const changes = evaluate
      ? evaluate(writerContext, partitions, enabled)
      : evaluateCohortRename(framework, writerContext, partitions, enabled, previous.has(framework.name));
    if (changes.length) projected = new WeakMap();
    for (const node of changes) {
      work.nodes.push(node);
      latestNodes.set(node.id, node);
      changedNodePaths.add(node.filePath);
      changedNodeIds.add(node.id);
    }
    hooks?.applyNodes?.(changes);
    for (const update of partitions.updates()) work.updates.push(update);
  }
  for (const framework of ordered) {
    if (!framework.crossFileNodes) continue;
    const partitions = new PostExtractPartitions(`${framework.name}:cross-file`, writerContext, writerScope, work);
    const enabled = active.has(framework.name);
    const edit = scope && partitions.dirtyPaths(() => false).size > 0;
    const react = framework.name === 'react';
    const newConsumer = scope?.changedPaths.some(file => react ? readsReactRouteTable(file, context) : SCRIPT.test(file));
    if (scope && enabled === previous.has(framework.name) && !edit && !newConsumer) continue;
    if (react) {
      const plan = planReactRouteTables(writerContext, enabled, partitions);
      const result: CrossFileNodes = { kind: 'route', owns: isTableRoute, ...plan.result };
      const changes: PostExtractReferenceChanges = {
        appended: plan.appended.map(ref => ref.reference),
        removed: plan.removed.map(ref => ref.reference),
        removedNodeIds: plan.removedNodeIds,
        referenceOrder: {
          pass: REACT_TABLE_PASS,
          appended: plan.appended.map(ref => ref.coordinate),
          removed: plan.removed.map(ref => ref.coordinate),
        },
      };
      work.crossFile.push({ result, paths: plan.paths, changes });
      hooks?.reconcile?.(result, plan.paths, changes);
    } else {
      const evaluated = partitions.evaluate(GLOBAL, view => {
        const result = framework.crossFileNodes!(view);
        return enabled ? result : { ...result, nodes: [], references: [] };
      }, 'cohort');
      const { paths, changes } = crossFileChanges(partitions, evaluated);
      work.crossFile.push({ result: evaluated, paths, changes });
      hooks?.reconcile?.(evaluated, paths, changes);
    }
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
      ![...scope.changedPaths, ...(scope.changedNodePaths ?? [])].some(file => changesCohort(framework.name, file, context, partitions))) return [];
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
    // Object.create, not a spread: the view answers some methods itself (observeDependency and the
    // memo hooks) that the context it wraps has no own property for, and a spread copies only those.
    return framework.postExtract!(Object.create(view, {
      getNodesByKind: { value: (kind: Node['kind']) => renames(view.getNodesByKind(kind)) },
      getNodesInFile: { value: (file: string) => renames(view.getNodesInFile(file)) },
    }) as ResolutionContext);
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

function changesCohort(_pass: string, file: string, context: ResolutionContext, partitions: PostExtractPartitions): boolean {
  if (!SCRIPT.test(file)) return false;
  for (const node of context.getNodesInFile(file)) {
    if (node.kind === 'route') return true;
    if ((node.kind === 'class' || node.kind === 'struct') && !partitions.lookup('name', node.name).next().done) return true;
  }
  return false;
}

function crossFileChanges(partitions: PostExtractPartitions, result: CrossFileNodes) {
  const scope = partitions.scope;
  const previousById = new Map<string, UnresolvedReference[]>();
  const oldNodes = new Map<string, { file: string; payload: string }>();
  const paths = new Set<string>();
  const previousRefs: Array<[number, UnresolvedReference]> = [];
  for (const read of partitions.prior(GLOBAL)) {
    if (read.lookupKind === 'node-output') {
      const [id, file, payload] = JSON.parse(read.lookupKey) as [string, string, string];
      oldNodes.set(id, { file, payload });
    } else if (read.lookupKind === 'reference-output') {
      previousRefs.push(JSON.parse(read.lookupKey) as [number, UnresolvedReference]);
    }
  }
  previousRefs.sort(([left], [right]) => left - right);
  for (const [, ref] of previousRefs) {
    const bucket = previousById.get(ref.fromNodeId);
    if (bucket) bucket.push(ref);
    else previousById.set(ref.fromNodeId, [ref]);
  }
  partitions.evaluate(GLOBAL, () => {});
  const changedFiles = new Set(scope?.changedPaths);
  for (const node of result.nodes) {
    if (!result.owns(node)) continue;
    const { updatedAt: _updatedAt, ...semantic } = node;
    const payload = JSON.stringify(semantic);
    if (changedFiles.has(node.filePath) || oldNodes.get(node.id)?.payload !== payload) paths.add(node.filePath);
    partitions.record(GLOBAL, 'node-output', JSON.stringify([node.id, node.filePath, payload]));
    oldNodes.delete(node.id);
  }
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
    if (JSON.stringify(refs) === JSON.stringify(previousById.get(id))) unchangedById.add(id);
  }
  // Compare order among surviving occurrences. Additions or removals shift
  // positions but leave this sequence intact unless a survivor really moved.
  const retainedBefore = previousRefs.filter(([, ref]) => unchangedById.has(ref.fromNodeId));
  const retainedAfter = result.references.filter(ref => unchangedById.has(ref.fromNodeId));
  for (const [position, [, before]] of retainedBefore.entries()) {
    const after = retainedAfter[position]!;
    if (before.fromNodeId !== after.fromNodeId) {
      unchangedById.delete(before.fromNodeId);
      unchangedById.delete(after.fromNodeId);
    }
  }
  const changes: PostExtractReferenceChanges = {
    appended: result.references.filter(ref => !unchangedById.has(ref.fromNodeId)),
    removed: previousRefs.flatMap(([, ref]) => unchangedById.has(ref.fromNodeId) ? [] : [ref]),
    removedNodeIds: [...oldNodes.keys()],
  };
  for (const { file } of oldNodes.values()) paths.add(file);
  for (const ref of changes.removed) addReferencePath(ref);
  for (const ref of changes.appended) addReferencePath(ref);
  return { paths: scope ? paths : undefined, changes };

  function addReferencePath(ref: UnresolvedReference) {
    const file = ref.filePath ?? nextById.get(ref.fromNodeId)?.[0]?.filePath;
    if (file !== undefined) paths.add(file);
  }
}
