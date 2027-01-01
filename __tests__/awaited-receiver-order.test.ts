import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import type { ResolutionResult } from '../src/resolution/types';
import type { UnresolvedReference } from '../src/types';

// inferEsmAwaitedCallType types a receiver bound by `const x = await f()`.
// The answer must not depend on which receivers of the file were looked up
// before it: a comment inside the declaration used to hide the name from the
// raw-text gate until another receiver made the context parse the file, and a
// witnessed base build (one view per reference) then disagreed with a plain
// index of the same tree. INFRA-6812, found by part a's R5 review.

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-awaited-order-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const head = [
  'class Decoy { run() {} split() {} }',
  'class Engine { run() {} }',
  'class Pane { split() {} }',
  'async function load(): Promise<Engine> { return new Engine(); }',
  'async function pane(): Promise<Pane> { return new Pane(); }',
];
const first = ['export async function first() { const p = await pane(); p.split(); }'];
const commented = ['export async function drive() {', '  const value =', '    // the engine for this run', '    await load();', '  value.run();', '}'];
const afterAwait = ['export async function drive() {', '  const value = await /* the engine for this run */ load();', '  value.run();', '}'];
const plain = ['export async function drive() {', '  const value = await load();', '  value.run();', '}'];

async function indexed(name: string, lines: string[], witnesses = false): Promise<string> {
  const checkout = path.join(root, name);
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'caller.ts'), lines.join('\n') + '\n');
  const graph = await CodeGraph.init(checkout);
  try { expect((await graph.indexAll({ captureRawFacts: true, ...(witnesses ? { captureReferenceWitnesses: true } : {}) })).success).toBe(true); }
  finally { graph.close(); }
  return checkout;
}

/** The target of `value.run()`, resolving either every call of caller.ts in order or that call alone. */
async function runTarget(checkout: string, alone: boolean): Promise<string | null> {
  const { db } = createDatabase(getDatabasePath(checkout));
  try {
    const refs = db.prepare(`SELECT id AS rowId, from_node_id AS fromNodeId, reference_name AS referenceName,
      reference_kind AS referenceKind, line, col AS column, file_path AS filePath, language
      FROM raw_unresolved_refs WHERE reference_kind = 'calls' AND file_path = 'caller.ts' ORDER BY id`
    ).all() as unknown as UnresolvedReference[];
    const runs = refs.filter(r => r.referenceName.endsWith('run') && r.referenceName.includes('value'));
    expect(runs).toHaveLength(1);
    const resolver = new ReferenceResolver(checkout, new QueryBuilder(db));
    const result: ResolutionResult = await resolver['resolveBatchYielding'](alone ? runs : refs, () => undefined);
    const hit = result.resolved.find(r => r.original.rowId === runs[0]!.rowId);
    if (!hit) return null;
    return resolver.getResolutionContext().getNodeById?.(hit.targetNodeId)?.qualifiedName ?? hit.targetNodeId;
  } finally { db.close(); }
}

function driveCalls(cg: CodeGraph): string[] {
  const node = cg.getNodesByKind('function').find(n => n.name === 'drive' && n.filePath === 'caller.ts');
  expect(node).toBeDefined();
  return cg.getCallees(node!.id).filter(({ edge }) => edge.kind === 'calls').map(({ node: n }) => n.qualifiedName).sort();
}

it('control: a plain awaited receiver resolves the same alone and after the file\'s other calls', async () => {
  const checkout = await indexed('plain', [...head, ...first, ...plain]);
  const all = await runTarget(checkout, false);
  const alone = await runTarget(checkout, true);
  expect(all).toMatch(/Engine::run$/);
  expect({ alone }).toEqual({ alone: all });
});

it('a receiver whose declaration has a comment before `await` resolves the same alone and after the file\'s other calls', async () => {
  const checkout = await indexed('commented', [...head, ...first, ...commented]);
  const all = await runTarget(checkout, false);
  const alone = await runTarget(checkout, true);
  expect({ alone, all }).toEqual({ alone: all, all });
  expect(all).toMatch(/Engine::run$/);
});

it('a fresh index gives drive() the same calls whether or not an earlier function awaits another factory', async () => {
  const withFirst = await indexed('with-first', [...head, ...first, ...commented]);
  const without = await indexed('without-first', [...head, ...commented]);
  const read = async (checkout: string) => {
    const cg = await CodeGraph.open(checkout);
    try { return driveCalls(cg); } finally { cg.close(); }
  };
  const expected = await read(withFirst);
  expect({ without: await read(without) }).toEqual({ without: expected });
  expect(expected).toContainEqual(expect.stringMatching(/Engine::run$/));
});

it('a receiver whose declaration has a comment after `await` resolves the same alone and after the file\'s other calls', async () => {
  const checkout = await indexed('after-await', [...head, ...first, ...afterAwait]);
  const all = await runTarget(checkout, false);
  const alone = await runTarget(checkout, true);
  expect({ alone, all }).toEqual({ alone: all, all });
  expect(all).toMatch(/Engine::run$/);
});

it('a witnessed base build gives drive() the same calls as a plain index (comment after `await`)', async () => {
  const lines = [...head, ...first, ...afterAwait];
  const plainIndex = await indexed('after-await-plain', lines);
  const witnessed = await indexed('after-await-witnessed', lines, true);
  const read = async (checkout: string) => {
    const cg = await CodeGraph.open(checkout);
    try { return driveCalls(cg); } finally { cg.close(); }
  };
  const expected = await read(plainIndex);
  expect({ witnessed: await read(witnessed) }).toEqual({ witnessed: expected });
  expect(expected).toContainEqual(expect.stringMatching(/Engine::run$/));
});
