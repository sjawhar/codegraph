import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190 in PR c2's files (INFRA-6812 R9 repair plan 1.4 and 2.4): a memoized resolver read
// posts its dependency for every reader that uses it. Each case runs the posting check first, so a
// red names the reader that posts nothing for the memo it hit, then parity with a fresh index of
// the target through the keyed patch.

// src/resolution/index.ts razorUsingsCache (getRazorUsings). The key is the reader's own file, and
// the fill reads that file and every `_Imports.razor` above it, so only another producer in the same
// file can hit it (memoHit 'same-file-producer'). `CatalogBrand` comes first in source order and
// fills the usings; `Kind` hits them. The change edits only Pages/_Imports.razor, so `Kind` moves
// from App.Entities to App.Data. The C# fixture turns on the mediatrEdges gate, whose reads are not
// scoped (route `unproved-synthesis-passes: mediatrEdges`), so the pass is off.
const razorShared: MemoCase = {
  before: {
    'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
    'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
    'Data/Kind.cs': 'namespace App.Data { public class Kind { } }\n',
    'Pages/_Imports.razor': '@using App.Entities\n',
    'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
      '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
  },
  change: { 'Pages/_Imports.razor': '@using App.Data\n' },
};

describe.runIf(process.platform === 'linux')('PR c2 memo rows: every reader of a memoized read posts its reads', () => {
  test('index.ts razorUsingsCache: a later reader in the same file posts the _Imports.razor it took from the memo', async () => {
    const run = await runMemoCase(razorShared, { disabledPasses: ['mediatrEdges'] });
    expectSecondReaderPostings(run, razorShared, [], { memoHit: 'same-file-producer' });
    expectKeyedTargetParity(run);
  }, 120_000);
});

// A resolver lives as long as its CodeGraph, and a long-lived one (`serve --mcp`, a watcher) syncs
// on the same object again and again (see sync-memo-lifetime.test.ts). Each case indexes the first
// tree, edits it, syncs on that one object, and compares edges and unresolved references with a
// full index of the final tree in a folder of its own.
type Files = Record<string, string>;
let lifetimeRoots: string[] = [];
let lifetimeGraphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of lifetimeGraphs) graph.close();
  lifetimeGraphs = [];
  for (const root of lifetimeRoots) fs.rmSync(root, { recursive: true, force: true });
  lifetimeRoots = [];
});

function lifetimeRoot(files: Files): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-c2-memo-lifetime-'));
  lifetimeRoots.push(root);
  writeTree(root, files);
  return root;
}

function writeTree(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function indexed(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  lifetimeGraphs.push(graph);
  return graph;
}

/** Every edge by its ends' natural keys, and every reference left unresolved. */
function graphState(root: string, graph: CodeGraph): string[] {
  const keys = new Map(graph.getFiles()
    .flatMap((file) => graph.getNodesInFile(file.path))
    .map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`] as const));
  const edges = graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? e.target} @${e.line}:${e.column}`);
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const refs = (db.getDb()
      .prepare('SELECT reference_name, reference_kind, file_path, line, col, status FROM unresolved_refs')
      .all() as Array<Record<string, unknown>>)
      .map((r) => `ref ${r.file_path}:${r.line}:${r.col} ${r.reference_kind} ${r.reference_name} ${r.status}`);
    return [...edges, ...refs].sort();
  } finally {
    db.close();
  }
}

describe('PR c2 memo rows: a sync on one object drops what the memo read before the edit', () => {
  // index.ts razorUsingsCache: List.razor's usings are read into the cache by the first index. The
  // edit moves Pages/_Imports.razor from App.Entities to App.Data and touches List.razor so the sync
  // resolves its references again on the same resolver.
  test('index.ts razorUsingsCache: a sync after an _Imports.razor edit resolves Kind as a fresh index does', async () => {
    const before = { ...razorShared.before };
    const after: Files = {
      'Pages/_Imports.razor': '@using App.Data\n',
      'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
        '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n  // edited\n}\n',
    };
    const root = lifetimeRoot(before);
    const graph = await indexed(root);
    writeTree(root, after);
    await graph.sync();
    const fullRoot = lifetimeRoot({ ...before, ...after });
    const full = graphState(fullRoot, await indexed(fullRoot));
    expect(full.filter((line) => line.includes('Data/Kind.cs')), 'a fresh index resolves Kind to App.Data').not.toEqual([]);
    expect(graphState(root, graph)).toEqual(full);
  }, 120_000);
});
