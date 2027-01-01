/**
 * GoFrame route → controller-method dispatch synthesis (#747).
 *
 * GoFrame binds routes reflectively (`group.Bind(user.NewV1())`), so the route
 * declared in a request type's `g.Meta` tag has no static edge to the method
 * that serves it. The `goframeResolver` extract pass turns each `g.Meta` into a
 * `route` node carrying its request type in the qualifiedName; this whole-graph
 * pass closes the loop by joining each route to its handler.
 *
 * The join key is the REQUEST TYPE, not the method name — GoFrame method names
 * are free (`DeptSearchReq` is served by `List`, `DeptAddReq` by `Add`), so the
 * only reliable link is the request type appearing in the handler's parameter
 * signature:
 *
 *   func (c *sysDeptController) Add(ctx context.Context, req *system.DeptAddReq) (…)
 *                                                              ^^^^^^^^^^^^^^^^  the join
 *
 * Go method nodes already carry that signature, so no source re-read is needed.
 * Each synthesized edge is `kind:'calls'`, `provenance:'heuristic'`,
 * `metadata.synthesizedBy:'goframe-route'` — a reflective-dispatch bridge, so
 * `codegraph_explore` surfaces it as a dynamic hop rather than a literal call,
 * and the handler's callers list the route that reaches it. A project with no
 * GoFrame routes is a no-op.
 */

import type { QueryBuilder } from '../db/queries';
import type { Edge, Node } from '../types';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { GOFRAME_ROUTE_MARKER } from './frameworks/goframe';
import { DOMAIN_PARTITION, SYNTH_PASS_BOUNDARY } from './synthesis-pass-constants';
import type { CapturedView, SynthesisEmit, SynthPassEvaluator } from './synthesis-pass-evaluators';
import { keyedEmitter, PARTITIONED_PASS_VERSION, storedKeys, uncapturedEdges, yieldEvery } from './synthesis-partitions';

export const FANOUT_CAP = 2000; // backstop only; real apps are 1 route → 1 method, per request type (partition).

/**
 * Pointer-parameter types in a Go method signature, in both qualified and bare
 * forms: `(ctx context.Context, req *cash.ListReq)` → `["cash.ListReq",
 * "ListReq"]`. The qualified form disambiguates the many identical bare names a
 * large app defines (one `ListReq` per module); the bare form is the fallback
 * for a same-package (unqualified) handler. The response pointer (`*cash.ListRes`)
 * is captured too but never matches a request type, so it drops out of the join.
 */
function pointerParamTypes(sig: string): string[] {
  const out: string[] = [];
  const re = /\*\s*(?:(\w+)\.)?([A-Z]\w*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sig)) !== null) {
    if (m[1]) out.push(`${m[1]}.${m[2]}`);
    out.push(m[2]!);
  }
  return out;
}

/** The addon/plugin module a path lives under (`addons/hgexample/…` → `hgexample`),
 *  or `''` for the core app. Large GoFrame apps ship demo addons that CLONE the
 *  whole module tree — identical package names and request types — so the package
 *  qualifier can't tell an addon's `config.GetReq` from core's. The addon root can. */
function addonRoot(p: string): string {
  return /(?:^|\/)addons\/([^/]+)\//.exec(p)?.[1] ?? '';
}

/**
 * Pick the one handler for a route from same-request-type candidates. Usually a
 * single candidate. When several share the request type (a cloned addon module),
 * keep controller-dir methods, then the one in the route's own module (core route
 * → core handler, addon route → that addon's handler). Ambiguity left over ⇒ no
 * edge (silent beats wrong).
 */
function selectHandler(candidates: Node[], routeFile: string): Node | null {
  if (candidates.length === 1) return candidates[0]!;
  let cands = candidates.filter((h) => /\/controller(s)?\//.test(h.filePath));
  if (cands.length === 0) cands = candidates;
  if (cands.length === 1) return cands[0]!;
  const ar = addonRoot(routeFile);
  const sameModule = cands.filter((h) => addonRoot(h.filePath) === ar);
  return sameModule.length === 1 ? sameModule[0]! : null;
}

export const GOFRAME_PASS = 'goframeEdges';

/** A GoFrame route's package-qualified request type (`cash.ListReq`), from its qualifiedName; undefined for any other node. */
function goframeJoinKey(route: Node): string | undefined {
  if (route.kind !== 'route' || route.language !== 'go') return undefined;
  const marker = route.qualifiedName.indexOf(GOFRAME_ROUTE_MARKER);
  if (marker < 0) return undefined;
  return route.qualifiedName.slice(marker + GOFRAME_ROUTE_MARKER.length) || undefined;
}

/** A request type's bare name: `cash.ListReq` → `ListReq`. */
function bareRequestType(joinKey: string): string {
  return joinKey.includes('.') ? joinKey.slice(joinKey.lastIndexOf('.') + 1) : joinKey;
}

/** The bare types a Go method takes (or returns) by pointer: the request types it can serve. */
function goframeHandlerTypes(method: Node): Set<string> {
  if (method.kind !== 'method' || method.language !== 'go' || !method.signature) return new Set();
  return new Set(pointerParamTypes(method.signature).map(bareRequestType));
}

/**
 * One bare request type's edges (the pass's partition): its routes onto their
 * handlers. Re-reads each route and handler candidate by id, so an edit to any
 * of them meets the partition. Keeps the whole-graph join: routes keyed by their
 * package-qualified request type, handlers indexed by every matching (qualified +
 * bare) form so a route can match precisely on `pkg.Type` and fall back to the
 * bare `Type`. FANOUT_CAP is the partition's.
 */
function goframeRequestTypeEdges(queries: QueryBuilder, routeIds: readonly string[], handlerIds: readonly string[]): Edge[] {
  const routesByReqType = new Map<string, Node[]>();
  const wanted = new Set<string>();
  for (const id of routeIds) {
    const route = queries.getNodeById(id);
    const joinKey = route && goframeJoinKey(route);
    if (!route || !joinKey) continue;
    let arr = routesByReqType.get(joinKey);
    if (!arr) { arr = []; routesByReqType.set(joinKey, arr); }
    arr.push(route);
    wanted.add(joinKey);
    const dot = joinKey.lastIndexOf('.');
    if (dot >= 0) wanted.add(joinKey.slice(dot + 1)); // bare fallback
  }
  if (routesByReqType.size === 0) return [];

  const handlersByKey = new Map<string, Node[]>();
  for (const id of handlerIds) {
    const method = queries.getNodeById(id);
    if (!method || method.kind !== 'method' || method.language !== 'go' || !method.signature) continue;
    for (const t of pointerParamTypes(method.signature)) {
      if (!wanted.has(t)) continue;
      let arr = handlersByKey.get(t);
      if (!arr) { arr = []; handlersByKey.set(t, arr); }
      arr.push(method);
    }
  }

  const edges: Edge[] = [];
  const seen = new Set<string>();
  let added = 0;
  for (const [joinKey, routes] of routesByReqType) {
    const bare = bareRequestType(joinKey);
    // Precise package-qualified match first; bare type only as a fallback (covers
    // a same-package handler or an aliased import where the bare name is unique).
    const candidates = handlersByKey.get(joinKey) ?? handlersByKey.get(bare);
    if (!candidates || candidates.length === 0) continue;
    const requestType = bare;
    for (const route of routes) {
      const handler = selectHandler(candidates, route.filePath);
      if (!handler || route.id === handler.id) continue;
      const key = `${route.id}>${handler.id}`;
      if (seen.has(key) || added >= FANOUT_CAP) continue;
      seen.add(key);
      edges.push({
        source: route.id,
        target: handler.id,
        kind: 'calls',
        line: route.startLine,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'goframe-route',
          route: route.name,
          requestType,
          registeredAt: `${handler.filePath}:${handler.startLine}`,
        },
      });
      added++;
    }
  }
  return edges;
}

interface RequestTypeMembers { routes: string[]; handlers: string[] }

/**
 * GoFrame routes, partitioned by bare request type (INFRA-6812 R9, D6): a route
 * joins only handlers whose pointer types share its bare type, so each bare type
 * is a partition, and each edge's source is a route of exactly one. The domain is
 * the Go routes and methods, read in `DOMAIN_PARTITION` as `language-kind` keys;
 * which nodes belong to a bare type is found with no partition active. A scoped
 * run takes the partition's stored nodes plus the changed rows (and searches the
 * domain's methods once when the partition had none stored); `candidates` are
 * the bare types of changed routes and of the pointer types of changed methods.
 */
export function goframeEvaluator(): SynthPassEvaluator {
  const routesOf = (queries: QueryBuilder) => queries.iterateNodesByKindIn('route', ['go']);
  const methodsOf = (queries: QueryBuilder) => queries.iterateNodesByKindIn('method', ['go']);
  const member = (members: Map<string, RequestTypeMembers>, bare: string) => {
    let found = members.get(bare);
    if (!found) members.set(bare, found = { routes: [], handlers: [] });
    return found;
  };
  /** File each node as a route or handler of the bare types in `members` (as a route of any bare type when `open`). */
  function file(members: Map<string, RequestTypeMembers>, nodes: Iterable<Node>, open: boolean): void {
    for (const n of nodes) {
      const joinKey = goframeJoinKey(n);
      const bare = joinKey && bareRequestType(joinKey);
      if (bare && (open || members.has(bare))) member(members, bare).routes.push(n.id);
      for (const t of goframeHandlerTypes(n)) members.get(t)?.handlers.push(n.id);
    }
  }
  function partitions(view: CapturedView, members: Map<string, RequestTypeMembers>, emit: SynthesisEmit): void {
    const out = keyedEmitter(emit);
    for (const bare of [...members.keys()].sort()) {
      const { routes, handlers } = members.get(bare)!;
      if (routes.length === 0) continue; // no route, no edge: nothing to read
      const edges = view.reads.inPartition(bare, () =>
        goframeRequestTypeEdges(view.queries, [...new Set(routes)], [...new Set(handlers)]));
      for (const edge of edges) out(bare, edge);
    }
    out.flush();
  }
  async function fileMethods(view: CapturedView, members: Map<string, RequestTypeMembers>, onYield: MaybeYield): Promise<void> {
    const pause = yieldEvery(onYield);
    for (const method of methodsOf(view.queries)) {
      const paused = pause();
      if (paused) await paused;
      file(members, [method], false);
    }
  }
  return {
    pass: GOFRAME_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      view.reads.inPartition(DOMAIN_PARTITION, () => { routesOf(view.queries); methodsOf(view.queries); });
      const members = new Map<string, RequestTypeMembers>();
      const pause = yieldEvery(onYield);
      for (const route of routesOf(view.queries)) {
        const paused = pause();
        if (paused) await paused;
        file(members, [route], true);
      }
      if (members.size === 0) return;
      await fileMethods(view, members, onYield);
      partitions(view, members, emit);
    },
    partitioner: {
      candidates(change) {
        const bares = new Set<string>();
        for (const row of change.changedNodes) {
          const joinKey = goframeJoinKey(row);
          if (joinKey) bares.add(bareRequestType(joinKey));
          for (const t of goframeHandlerTypes(row)) bares.add(t);
        }
        bares.delete('');
        return bares;
      },
      async evaluate(selection, view, emit, onYield) {
        const members = new Map<string, RequestTypeMembers>();
        const ids = new Set(selection.change.changedNodes.map((n) => n.id));
        const fresh: string[] = [];
        for (const bare of selection.partitions) {
          member(members, bare);
          const stored = storedKeys(selection.priorReads(bare), 'node');
          if (stored.length === 0) fresh.push(bare);
          for (const id of stored) ids.add(id);
        }
        // A selected bare type's members are its stored nodes and the changed rows, as they are now.
        file(members, [...ids].map((id) => view.queries.getNodeById(id)).filter((n): n is Node => !!n), false);
        // A bare type with nothing stored had no route when it last ran: with a
        // route now, its handlers are found in the domain's methods, once for all.
        const searched = new Map(fresh.filter((bare) => members.get(bare)!.routes.length > 0)
          .map((bare): [string, RequestTypeMembers] => [bare, { routes: [], handlers: [] }]));
        if (searched.size) {
          await fileMethods(view, searched, onYield);
          for (const [bare, found] of searched) members.get(bare)!.handlers.push(...found.handlers);
        }
        partitions(view, members, emit);
      },
    },
  };
}

export async function goframeRouteEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(goframeEvaluator(), queries, ctx, onYield);
}
