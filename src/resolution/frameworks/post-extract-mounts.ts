import type { Node } from '../../types';
import type { ResolutionContext } from '../types';
import type { PostExtractPartitions } from './post-extract-partitions';

export interface RouteMount {
  from: string;
  to: string;
  prefix: string;
  ignorePrefix?: boolean;
}

interface MountPass {
  accepts(file: string): boolean;
  readMounts(file: string, context: ResolutionContext): readonly RouteMount[];
  fileOf(key: string): string;
  join(prefix: string, path: string): string;
  routes(file: string, prefix: (key: string) => string | undefined,
    context: ResolutionContext, restore: boolean): readonly Node[];
  /** Express changes only mounted files. Elysia also restores its own names in unmounted files. */
  visitUnmounted?: boolean;
  seedPrefix?(key: string, incoming: (target: string) => readonly RouteMount[]): string | undefined;
  additionalSources?(dirty: ReadonlySet<string>, readMounts: (file: string) => readonly RouteMount[]): Iterable<string>;
}

const ROUNDS = 8;

/** The old round-by-round rule: two different names for an instance cancel its prefix. */
function mountPrefixes(incoming: (target: string) => readonly RouteMount[], join: MountPass['join'],
  seed?: MountPass['seedPrefix']) {
  const memo = Array.from({ length: ROUNDS + 1 }, () => new Map<string, string | undefined>());
  const prefix = (key: string, round = ROUNDS): string | undefined => {
    if (!round) return seed?.(key, incoming);
    const layer = memo[round]!;
    if (layer.has(key)) return layer.get(key);
    let value = seed?.(key, incoming);
    for (const mount of incoming(key)) {
      if (mount.ignorePrefix) continue;
      const candidate = join(prefix(mount.from, round - 1) ?? '', mount.prefix);
      if (value !== undefined && value !== candidate) {
        value = undefined;
        break;
      }
      value = candidate;
    }
    layer.set(key, value);
    return value;
  };
  return prefix;
}

/** Evaluate only the files whose routes can read one of the changed mount answers. */
export function evaluateRouteMounts(context: ResolutionContext, pass: MountPass,
  partitions?: PostExtractPartitions, active = true): Node[] {
  const scoped = partitions?.scope !== undefined;
  const mountsByFile = new Map<string, readonly RouteMount[]>();
  const mountsByTarget = new Map<string, RouteMount[]>();
  const incomingRead = new Set<string>();
  const readMounts = (file: string, capture = true): readonly RouteMount[] => {
    const cached = mountsByFile.get(file);
    if (cached !== undefined) return cached;
    const evaluate = (view: ResolutionContext) => active && pass.accepts(file) ? pass.readMounts(file, view) : [];
    const mounts = partitions ? partitions.evaluate(file, evaluate, capture ? 'partition' : 'seek') : evaluate(context);
    mountsByFile.set(file, mounts);
    for (const mount of mounts) {
      if (capture) partitions?.record(file, 'mount-target', mount.to);
      const bucket = mountsByTarget.get(mount.to);
      if (bucket) bucket.push(mount);
      else mountsByTarget.set(mount.to, [mount]);
    }
    if (capture && mounts.length) partitions?.record(file, 'mount-source', '');
    return mounts;
  };
  const oldTargets = new Map<string, string[]>();
  function destinations(file: string): string[] {
    let cached = oldTargets.get(file);
    if (!cached) {
      cached = [];
      for (const read of partitions?.prior(file) ?? []) {
        if (read.lookupKind === 'mount-target') cached.push(read.lookupKey);
      }
      oldTargets.set(file, cached);
    }
    return cached;
  }
  const routeFiles = new Set<string>();
  const wasActive = partitions?.scope?.previousFrameworks.includes(partitions.pass);
  if (!scoped || (active && !wasActive)) {
    for (const file of context.getAllFiles()) {
      if (!pass.accepts(file)) continue;
      const mounts = readMounts(file);
      if (pass.visitUnmounted) routeFiles.add(file);
      for (const { to } of mounts) routeFiles.add(pass.fileOf(to));
    }
  } else if (partitions) {
    const dirty = active ? partitions.dirtyPaths(pass.accepts) : new Set([
      ...Array.from(partitions.lookup('mount-source', ''), read => read.partition),
      ...Array.from(partitions.lookup('mount-route-output', ''), read => read.partition),
    ]);
    if (pass.additionalSources) for (const file of pass.additionalSources(dirty, readMounts)) dirty.add(file);
    const propagated = new Set<string>();
    let next = dirty;
    for (let distance = 0; distance <= ROUNDS && next.size > 0; distance++) {
      const wave = new Set<string>();
      for (const file of next) {
        if (propagated.has(file)) continue;
        propagated.add(file);
        // Any resolved destination may own routes, even if it cannot declare a mount.
        routeFiles.add(file);
        const mounts = readMounts(file);
        if (distance === ROUNDS) continue;
        for (const target of destinations(file)) wave.add(pass.fileOf(target));
        for (const mount of mounts) wave.add(pass.fileOf(mount.to));
      }
      next = wave;
    }
  }
  function incoming(target: string): readonly RouteMount[] {
    if (active && scoped && wasActive && !incomingRead.has(target)) {
      incomingRead.add(target);
      for (const read of partitions?.lookup('mount-target', target) ?? []) readMounts(read.partition, false);
    }
    return mountsByTarget.get(target) ?? [];
  }
  const prefix = mountPrefixes(incoming, pass.join, pass.seedPrefix);
  const updates: Node[] = [];
  for (const file of routeFiles) {
    // The mount lookup can enter its own producer. Keep its reads and the route
    // reads in the same file partition so replacing either preserves both.
    readMounts(file);
    const nodes = partitions
      ? partitions.evaluate(file, view => pass.routes(file, prefix, view, scoped))
      : pass.routes(file, prefix, context, scoped);
    for (const node of nodes) updates.push(node);
  }
  return updates;
}
