/**
 * goframeEdges' fan-out cap holds per partition (INFRA-6812 R9, PR c3, D6 step 3):
 * the pass is partitioned by bare request type, so FANOUT_CAP bounds the edges of
 * one request type, and a request type past the cap no longer starves the others
 * of their edges, as the whole-run cap did. The graph is a stub QueryBuilder of
 * route and method rows, run through `goframeRouteEdges` with nothing recorded.
 */
import { describe, expect, it } from 'vitest';
import type { QueryBuilder } from '../src/db/queries';
import { GOFRAME_ROUTE_MARKER } from '../src/resolution/frameworks/goframe';
import { FANOUT_CAP, goframeRouteEdges } from '../src/resolution/goframe-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import type { Node, NodeKind } from '../src/types';

function node(id: string, kind: NodeKind, name: string, filePath: string, line: number, extra: Partial<Node> = {}): Node {
  return {
    id, kind, name, qualifiedName: name, filePath, language: 'go', startLine: line, endLine: line, startColumn: 0, endColumn: 0,
    updatedAt: 0, ...extra,
  } as Node;
}

function route(i: number, requestType: string): Node {
  return node(`route:api/${requestType}/${i}`, 'route', `GET /${requestType}/${i}`, `api/${requestType}.go`, i + 1,
    { qualifiedName: `GET /${requestType}/${i}${GOFRAME_ROUTE_MARKER}api.${requestType}` });
}

function handler(requestType: string): Node {
  return node(`method:controller/${requestType}`, 'method', `Serve${requestType}`, `internal/controller/${requestType}.go`, 1,
    { signature: `(ctx context.Context, req *api.${requestType}) (res *api.${requestType}Res, err error)` });
}

function stubQueries(nodes: readonly Node[]): QueryBuilder {
  const byId = new Map(nodes.map(n => [n.id, n]));
  return {
    *iterateNodesByKindIn(kind: NodeKind | readonly NodeKind[], languages: readonly string[]) {
      const kinds = typeof kind === 'string' ? [kind] : kind;
      for (const n of nodes) if (kinds.includes(n.kind) && languages.includes(n.language)) yield n;
    },
    getNodeById: (id: string) => byId.get(id) ?? null,
  } as unknown as QueryBuilder;
}

describe('goframeEdges fan-out cap', () => {
  it('caps each request type at FANOUT_CAP and keeps the edges of the others', async () => {
    // AReq sorts before BReq, so a whole-run cap spent on AReq would leave BReq's route without its edge.
    const crowded = Array.from({ length: FANOUT_CAP + 1 }, (_, i) => route(i, 'AReq'));
    const nodes = [...crowded, handler('AReq'), route(0, 'BReq'), handler('BReq')];
    const edges = await goframeRouteEdges(stubQueries(nodes), {} as ResolutionContext, () => undefined);
    const byType = (type: string) => edges.filter(edge => edge.metadata?.requestType === type);
    expect(byType('AReq')).toHaveLength(FANOUT_CAP);
    expect(byType('BReq').map(edge => [edge.source, edge.target])).toEqual([['route:api/BReq/0', 'method:controller/BReq']]);
  });
});
