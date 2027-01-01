/**
 * A bare call through a name destructured from a store's state (`const {
 * reset } = useStore.getState(); reset()`) is eligible only in a file whose
 * text holds `.getState`. That answer was memoized per resolution context,
 * and a base build wraps the context anew for each witnessed reference, so
 * every bare call searched its whole file again: a CPU profile put 5% of a
 * base build on that search. Witnessed views share the answer for the same
 * text under their owner; each reader still reads the file through its own
 * view, so its witness and its dependency postings hold that read.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { matchJsStoreBindingCall } from '../src/resolution/name-matcher';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const STORE = "import { create } from 'zustand';\nexport const useStore = create((set) => ({ reset: () => set({}) }));\n";
const consumer = (state: string) => `import { useStore as current } from './store';
export function run() {
  const { reset } = ${state};
  reset();
  reset();
  reset();
  reset();
  reset();
}
`;
const BOUND = consumer('current.getState()');
const UNBOUND = consumer('external()');

it("searches a file's text for .getState once across witnessed references, for the same text only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-store-scan-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    fs.writeFileSync(path.join(root, 'store.ts'), STORE);
    fs.writeFileSync(path.join(root, 'consumer.ts'), BOUND);
    graph = await CodeGraph.init(root, { index: true });
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const dependencies = new ResolutionDependencyCapture(db);
    const resolver = new ReferenceResolver(root, graph.queries);
    resolver.initialize([]);
    resolver.clearCaches();
    // One owner whose consumer.ts reads as another text while `unbound` is set.
    const base = resolver.getResolutionContext();
    let unbound = false;
    const owner = new Proxy(base, {
      get(target, key) {
        if (key === 'readFile') return (file: string) => unbound && file === 'consumer.ts' ? UNBOUND : target.readFile(file);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const view = observeResolutionContext(owner, dependencies);
    const includes = String.prototype.includes;
    const scans = new Map<string, number>();
    String.prototype.includes = function (this: string, ...args: [string, number?]) {
      const text = String(this);
      if (args[0] === '.getState' && (text === BOUND || text === UNBOUND)) {
        const frame = new Error().stack!.split('\n').slice(2).find(line => /[\\/]src[\\/]/.test(line)) ?? '';
        if (['matchDestructuredStoreCall', 'holdsGetState'].some(name => includes.call(frame, `at ${name} `))) {
          const name = text === BOUND ? 'bound' : 'unbound';
          scans.set(name, (scans.get(name) ?? 0) + 1);
        }
      }
      return includes.apply(this, args);
    };
    const fromNodeId = graph.getNodesInFile('consumer.ts').find(node => node.name === 'run')!.id;
    const targets: Array<string | undefined> = [];
    try {
      // An unbound reader first: a shared "no" must not hide the binding from a reader of the bound text.
      for (const [producer, line, text] of [[1, 4, 'unbound'], [2, 5, 'bound'], [3, 6, 'bound'], [4, 7, 'bound'], [5, 8, 'unbound']] as const) {
        unbound = text === 'unbound';
        const ref: UnresolvedRef = { filePath: 'consumer.ts', line, column: 2, fromNodeId, language: 'typescript',
          referenceKind: 'calls', referenceName: 'reset' };
        dependencies.begin(producer, fromNodeId);
        const outcome = witnesses.capture(ref, undefined, view, () => undefined, v => ({ result: matchJsStoreBindingCall(ref, v as ResolutionContext) }));
        dependencies.end(true);
        const target = outcome.result?.targetNodeId;
        targets.push(target ? graph.getNode(target)?.filePath : undefined);
      }
    } finally {
      String.prototype.includes = includes;
    }
    dependencies.flush();
    witnesses.flush();
    expect(targets).toEqual([undefined, 'store.ts', 'store.ts', 'store.ts', undefined]);
    const probes = (db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>)
      .map(({ probes: list }) => (JSON.parse(list) as Array<[string, string]>).map(([key]) => key));
    expect(probes).toHaveLength(5);
    for (const keys of probes) expect(keys).toContain(JSON.stringify(['readFile', ['consumer.ts']]));
    for (const producer of [1, 2, 3, 4, 5]) {
      expect(db.prepare('SELECT kind, key FROM resolution_dependency_posting WHERE producer = ?').all(producer))
        .toContainEqual({ kind: 'source', key: 'consumer.ts' });
    }
    // At 5bb52cd8: each reader searched its text again (3 searches of the bound text, 2 of the unbound).
    expect(Object.fromEntries(scans)).toEqual({ bound: 1, unbound: 2 });
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
