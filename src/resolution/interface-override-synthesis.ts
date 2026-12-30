import type { QueryBuilder } from '../db/queries';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import type { Edge, Node, NodeKind } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { compareSynthesisPaths } from './event-emitter-synthesizer';
import { overrideFilter, PARAMETER_OVERRIDE_LANGUAGES } from './override-parameters';
import type { ResolutionContext } from './types';

export const IFACE_OVERRIDE_PASS = 'ifaceEdges';
export const IFACE_OVERRIDE_CONTENDER = 'contender';
const MAX_OVERRIDES_PER_SUPERTYPE = 40;
const languages = [
  'java', 'kotlin', 'csharp', 'typescript', 'tsx', 'javascript', 'jsx', 'swift', 'scala', 'go', 'rust', 'arkts',
] as const;
const overrideLanguages: readonly string[] = languages;
const staticSplitLanguages: readonly string[] = ['typescript', 'tsx', 'javascript', 'jsx'];
const concreteKinds = ['class', 'struct', 'union', 'type_alias'] as const;

export function interfaceOverrideGate(has: (...enabled: (typeof languages)[number][]) => boolean): boolean {
  return has(...languages);
}

function ownerRank(node: Node): number {
  return concreteKinds.findIndex(kind => kind === node.kind);
}

export function isInterfaceOverrideOwner(node: Node): boolean {
  return ownerRank(node) >= 0 && (node.kind !== 'type_alias' || node.language === 'go');
}

export function compareInterfaceOverrideOwners(a: Node, b: Node): number {
  return ownerRank(a) - ownerRank(b) || compareSynthesisPaths(a.filePath, b.filePath) ||
    a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id);
}

export const GO_EXPORTED_NAME = /^\p{Lu}/u;

/** An unexported Go method matches only another method in its declaring package. */
export function goMethodKey(method: Node): string {
  if (GO_EXPORTED_NAME.test(method.name)) return method.name;
  const file = method.filePath.replace(/\\/g, '/');
  return `${file.slice(0, Math.max(file.lastIndexOf('/'), 0))}\0${method.name}`;
}

/** Implicit implements edges dispatch, but do not declare embeddings. */
export function isGoEmbedding(edge: Edge, kindOf: (id: string) => NodeKind | null): boolean {
  if (edge.provenance === 'heuristic') return false;
  const target = kindOf(edge.target);
  return target !== null && (kindOf(edge.source) !== 'interface' || target === 'interface');
}

export interface InterfaceOverrideRead {
  kind: string;
  key: string;
  empty: boolean;
}

type Observe = (kind: string, key: string, empty: boolean) => void;

function readCollector() {
  const reads = new Map<string, InterfaceOverrideRead>();
  const observe: Observe = (kind, key, empty) => {
    reads.set(JSON.stringify([kind, key]), { kind, key, empty });
  };
  return { reads, observe };
}

/** Every owner using a cached answer still reads its dependencies, including misses. */
function memoizeRead<Key, Value>(compute: (key: Key, observe?: Observe) => Value, capture: boolean) {
  const memo = new Map<Key, { value: Value; reads: readonly InterfaceOverrideRead[] }>();
  return (key: Key, observe?: Observe): Value => {
    let hit = memo.get(key);
    if (!hit) {
      const collector = capture ? readCollector() : undefined;
      const value = compute(key, collector?.observe);
      hit = { value, reads: collector ? [...collector.reads.values()] : [] };
      memo.set(key, hit);
    }
    if (observe) for (const { kind, key, empty } of hit.reads) observe(kind, key, empty);
    return hit.value;
  };
}

interface OverrideCohort {
  ordinary: Iterable<Edge>;
  promoted?: () => Iterable<Edge> | undefined;
}

export interface InterfaceOverrideOwner {
  node: Node;
  cohorts: Iterable<OverrideCohort>;
}

export type InterfaceOverrideEvaluator = (node: Node, observe?: Observe) => InterfaceOverrideOwner;

export interface InterfaceOverrideProposal extends SynthesisProposal {
  order: NonNullable<SynthesisProposal['order']> & { tie: string; priority: number };
}

export interface InterfaceOverrideCapture {
  owner(id: string, reads: readonly InterfaceOverrideRead[]): void;
  proposal(proposal: InterfaceOverrideProposal): void;
}

/** Keep the existing pass's first-seen key. The receipt also records winning endpoint pairs. */
function contenderKey(edge: Edge): string {
  return `${edge.source}>${edge.target}`;
}

interface GoPromotion {
  methods: Node[];
  line: number;
}

/** Match Go selector precedence, including ambiguity along multiple paths and embedded interfaces. */
function goPromotions(
  kindOf: (id: string, observe?: Observe) => NodeKind | null,
  embeds: (id: string, observe?: Observe) => Edge[],
  methodsOf: (id: string, observe?: Observe) => Node[],
  capture: boolean,
) {
  const ifaceMethods = memoizeRead((id: string, observe) => {
    const names = new Set<string>();
    const reached = new Set<string>([id]);
    const pending = [id];
    while (pending.length > 0) {
      const at = pending.pop()!;
      for (const method of methodsOf(at, observe)) names.add(goMethodKey(method));
      for (const edge of embeds(at, observe)) {
        if (reached.has(edge.target)) continue;
        reached.add(edge.target);
        pending.push(edge.target);
      }
    }
    return names;
  }, capture);
  const provides = (id: string, key: string, observe?: Observe): boolean => kindOf(id, observe) === 'interface'
    ? ifaceMethods(id, observe).has(key)
    : methodsOf(id, observe).some(method => goMethodKey(method) === key);

  return memoizeRead((address: string, observe): GoPromotion | null => {
    const [structId, key] = JSON.parse(address) as [string, string];
    // Keep the first embedding's line and the multiplicity at each depth.
    let level = new Map([[structId, { paths: 1, line: 0 }]]);
    const met = new Set<string>([structId]);
    for (let depth = 0; level.size > 0; depth++) {
      const next = new Map<string, { paths: number; line: number }>();
      for (const [id, at] of level) {
        if (kindOf(id, observe) === 'interface') continue;
        for (const edge of embeds(id, observe)) {
          if (met.has(edge.target)) continue;
          const to = next.get(edge.target);
          if (to) to.paths += at.paths;
          else next.set(edge.target, { paths: at.paths, line: depth === 0 ? (edge.line ?? 0) : at.line });
        }
      }
      let paths = 0;
      let provider: string | undefined;
      for (const [id, at] of next) {
        met.add(id);
        if (!provides(id, key, observe)) continue;
        paths += at.paths;
        provider = id;
      }
      if (provider !== undefined) {
        if (paths !== 1 || kindOf(provider, observe) === 'interface') return null;
        return { methods: methodsOf(provider, observe).filter(method => goMethodKey(method) === key), line: next.get(provider)!.line };
      }
      level = next;
    }
    return null;
  }, capture);
}

export function createInterfaceOverrideEvaluator(
  queries: QueryBuilder, ctx: ResolutionContext, capture: boolean,
): InterfaceOverrideEvaluator {
  function node(id: string, observe?: Observe): Node | null {
    const result = queries.getNodeById(id);
    observe?.('node', id, result === null);
    return result;
  }

  function supertypes(id: string, observe?: Observe): Edge[] {
    const edges = queries.getOutgoingEdges(id, ['implements', 'extends']);
    if (observe) for (const kind of ['extends', 'implements']) {
      observe('outgoing', JSON.stringify([id, kind]), !edges.some(edge => edge.kind === kind));
    }
    return edges;
  }

  const methodsOf = memoizeRead((id: string, observe) => {
    const edges = queries.getOutgoingEdges(id, ['contains']);
    observe?.('outgoing', JSON.stringify([id, 'contains']), edges.length === 0);
    const methods: Node[] = [];
    for (const edge of edges) {
      const method = node(edge.target, observe);
      if (method?.kind === 'method') methods.push(method);
    }
    return methods;
  }, capture);

  const protocolMethods = memoizeRead((id: string, observe) => {
    const base = node(id, observe)!;
    const extensions = queries.getNodesByName(base.name).filter(n => n.language === 'swift' && n.kind === 'class');
    observe?.('name', base.name, extensions.length === 0);
    const methods = [...methodsOf(id, observe)];
    for (const extension of extensions) for (const method of methodsOf(extension.id, observe)) methods.push(method);
    return methods;
  }, capture);
  const baseMethodsOf = (base: Node, observe?: Observe) => base.language === 'swift' && base.kind === 'interface'
    ? protocolMethods(base.id, observe) : methodsOf(base.id, observe);
  const nameCounts = new Map<string, Map<string, number>>();
  function declaredNamed(owner: Node, methods: readonly Node[], name: string): number {
    let counts = nameCounts.get(owner.id);
    if (!counts) {
      counts = new Map();
      for (const method of methods) counts.set(method.name, (counts.get(method.name) ?? 0) + 1);
      nameCounts.set(owner.id, counts);
    }
    return counts.get(name) ?? 0;
  }

  const overridesOf = overrideFilter(ctx);
  const sourceEmpty = new Map<string, boolean>();
  const graphEmpty = new Map<string, boolean>();
  function sourceRead(file: string, observe: Observe): void {
    let empty = sourceEmpty.get(file);
    if (empty === undefined) {
      empty = (ctx.getFileLines?.(file) ?? ctx.readFile(file)) === null;
      sourceEmpty.set(file, empty);
    }
    observe('source', file, empty);
  }
  function overloads(base: Node, candidates: Node[], observe?: Observe): Node[] {
    if (observe && PARAMETER_OVERRIDE_LANGUAGES.has(base.language)) {
      // The filter may parse C# heads and look up the base method's enclosing
      // generic declarations. Record those file inputs even on a filter cache hit.
      sourceRead(base.filePath, observe);
      let empty = graphEmpty.get(base.filePath);
      if (empty === undefined) {
        empty = ctx.getNodesInFile(base.filePath).length === 0;
        graphEmpty.set(base.filePath, empty);
      }
      observe('graph-file', base.filePath, empty);
      for (const candidate of candidates) if (candidate.language === 'csharp') sourceRead(candidate.filePath, observe);
    }
    return overridesOf(base, candidates);
  }

  const kindOf = memoizeRead((id: string, observe): NodeKind | null => {
    const n = node(id, observe);
    return n?.language === 'go' && (n.kind === 'struct' || n.kind === 'interface' || n.kind === 'type_alias') ? n.kind : null;
  }, capture);
  const embeds = memoizeRead((id: string, observe) => {
    const targets = new Set<string>();
    return supertypes(id, observe).filter(edge => {
      if (!isGoEmbedding(edge, target => kindOf(target, observe)) || targets.has(edge.target)) return false;
      targets.add(edge.target);
      return true;
    });
  }, capture);
  const goPromotion = goPromotions(kindOf, embeds, methodsOf, capture);

  return function evaluate(cls: Node, observe?: Observe): InterfaceOverrideOwner {
    observe?.('node', cls.id, false);
    return { node: cls, cohorts: cohorts() };

    function* cohorts(): IterableIterator<OverrideCohort> {
      const sups = supertypes(cls.id, observe);
      if (sups.length === 0) return;
      const implMethods = methodsOf(cls.id, observe).filter(method => overrideLanguages.includes(method.language));
      const goStruct = cls.language === 'go' && cls.kind === 'struct';
      if (implMethods.length === 0 && !(goStruct && sups.some(sup => sup.provenance === 'heuristic'))) return;
      const ordinaryNames = new Map<string, Node[]>();
      const goNames = new Map<string, Node[]>();
      for (const sup of sups) {
        const base = node(sup.target, observe);
        if (!base || !overrideLanguages.includes(base.language) || base.id === cls.id) continue;
        if (cls.language === 'go' && base.kind !== 'interface') continue;
        const promotes = goStruct && sup.provenance === 'heuristic' && base.kind === 'interface';
        const goKeys = base.language === 'go' && base.kind === 'interface';
        const keyOf = goKeys ? goMethodKey : (method: Node) => method.name;
        const implsByKey = goKeys ? goNames : ordinaryNames;
        if (implsByKey.size === 0) for (const method of implMethods) {
          const key = keyOf(method);
          const same = implsByKey.get(key);
          if (same) same.push(method);
          else implsByKey.set(key, [method]);
        }
        const baseMethods = baseMethodsOf(base, observe);
        const unmatched: Node[] | undefined = promotes ? [] : undefined;
        yield {
          ordinary: ordinary(base, baseMethods, implsByKey, keyOf, unmatched),
          promoted: () => unmatched?.length ? promoted(unmatched) : undefined,
        };
      }
    }

    function* ordinary(
      baseOwner: Node, baseMethods: Node[], implsByKey: Map<string, Node[]>, keyOf: (method: Node) => string,
      unmatched?: Node[],
    ): IterableIterator<Edge> {
      for (const base of baseMethods) {
        const impls = implsByKey.get(keyOf(base));
        if (!impls) {
          unmatched?.push(base);
          continue;
        }
        const overloaded = impls.length > 1 || declaredNamed(baseOwner, baseMethods, base.name) > 1;
        for (const method of overloaded ? overloads(base, impls, observe) : impls) {
          if (base.id === method.id) continue;
          if (staticSplitLanguages.includes(method.language) && (base.isStatic === true) !== (method.isStatic === true)) continue;
          yield {
            source: base.id, target: method.id, kind: 'calls', line: base.startLine, provenance: 'heuristic',
            metadata: { synthesizedBy: 'interface-impl', via: method.name, registeredAt: `${method.filePath}:${method.startLine}` },
          };
        }
      }
    }

    function* promoted(unmatched: Node[]): IterableIterator<Edge> {
      for (const base of unmatched) {
        const promotion = goPromotion(JSON.stringify([cls.id, goMethodKey(base)]), observe);
        if (!promotion) continue;
        for (const method of promotion.methods) yield {
          source: base.id, target: method.id, kind: 'calls', line: base.startLine, provenance: 'heuristic',
          metadata: { synthesizedBy: 'interface-impl', via: method.name, promotedInto: cls.name,
            registeredAt: `${cls.filePath}:${promotion.line || cls.startLine}` },
        };
      }
    }
  };
}

/** Capture all cap contenders. A previous duplicate can make a candidate past the cap win. */
export function captureInterfaceOverrideOwner(
  evaluate: InterfaceOverrideEvaluator, node: Node, capture: InterfaceOverrideCapture,
): InterfaceOverrideOwner {
  const { reads, observe } = readCollector();
  const cohorts: OverrideCohort[] = [];
  function collect(edges: Iterable<Edge>): Edge[] {
    const contenders: Edge[] = [];
    for (const edge of edges) {
      observe(IFACE_OVERRIDE_CONTENDER, contenderKey(edge), false);
      contenders.push(edge);
    }
    return contenders;
  }
  for (const { ordinary, promoted } of evaluate(node, observe).cohorts) {
    // Fill the ordinary generator's unmatched list before asking for promotions.
    const candidates = collect(ordinary);
    const pending = promoted?.();
    const promotions = pending ? collect(pending) : [];
    cohorts.push({ ordinary: candidates, promoted: promotions.length ? () => promotions : undefined });
  }
  capture.owner(node.id, [...reads.values()]);
  return { node, cohorts };
}

/** Replay owners in canonical order and spend each supertype's cap only on first-seen pairs. */
export async function settleInterfaceOverrideOwners(
  owners: Iterable<InterfaceOverrideOwner>, onYield: MaybeYield, active: boolean, capture?: InterfaceOverrideCapture,
): Promise<Edge[]> {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const deferred: { node: Node; candidates: Iterable<Edge>; left: number }[] = [];
  let scanned = 0;
  function spend(node: Node, candidates: Iterable<Edge>, cap: number, phase: number, ordinal: number) {
    let left = cap;
    for (const edge of candidates) {
      const key = contenderKey(edge);
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(edge);
      capture?.proposal({
        pass: IFACE_OVERRIDE_PASS, ordinal, edge,
        order: { partition: node.id, file: node.filePath, offset: node.startLine, tie: node.id,
          priority: phase * concreteKinds.length + ownerRank(node), ordinal },
      });
      ordinal++;
      if (--left === 0) break;
    }
    return { left, ordinal };
  }
  for (const { node, cohorts } of owners) {
    if ((++scanned & 63) === 0) await onYield();
    if (!active) continue;
    let ordinal = 0;
    for (const { ordinary, promoted } of cohorts) {
      const remaining = spend(node, ordinary, MAX_OVERRIDES_PER_SUPERTYPE, 0, ordinal);
      ordinal = remaining.ordinal;
      const candidates = remaining.left > 0 ? promoted?.() : undefined;
      if (candidates) deferred.push({ node, candidates, left: remaining.left });
    }
  }
  let previousOwner: Node | undefined;
  let ordinal = 0;
  for (const { node, candidates, left } of deferred) {
    if ((++scanned & 63) === 0) await onYield();
    if (node !== previousOwner) ordinal = 0;
    ordinal = spend(node, candidates, left, 1, ordinal).ordinal;
    previousOwner = node;
  }
  return edges;
}

/** The full pass alone enumerates the concrete population. */
export async function interfaceOverrideEdges(
  queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield, capture?: InterfaceOverrideCapture, active = true,
): Promise<Edge[]> {
  if (!active && !capture) return [];
  const evaluate = createInterfaceOverrideEvaluator(queries, ctx, capture !== undefined);
  function* owners(): IterableIterator<InterfaceOverrideOwner> {
    for (const kind of concreteKinds) {
      const nodes = kind === 'type_alias' ? queries.iterateNodesByKindIn(kind, ['go']) : queries.iterateNodesByKind(kind);
      for (const node of nodes) yield capture ? captureInterfaceOverrideOwner(evaluate, node, capture) : evaluate(node);
    }
  }
  return settleInterfaceOverrideOwners(owners(), onYield, active, capture);
}
