import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { jsReceiverTypeFile } from '../src/resolution/name-matcher';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

it('scans receiver candidates, bindings and awaited declarations once in each witnessed graph view', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-js-scans-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    fs.writeFileSync(path.join(root, 'factory.ts'), [
      'export async function makeAsync(): Promise<Engine> { return new Engine(); }',
      'export class Engine { run(): void {} }',
      'export function make(): Engine { return new Engine(); }',
    ].join('\n'));
    const filePath = 'caller.ts';
    fs.writeFileSync(path.join(root, filePath), [
      "import { make, makeAsync } from './factory';",
      'export function drive() {',
      '  const engine = make();',
      '  engine.run();',
      '  engine.run();',
      '}',
      'export async function driveAsync() {',
      '  const pending = await makeAsync();',
      '  pending.run();',
      '  pending.run();',
      '}',
    ].join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const asyncCaller = graph.getNodesInFile(filePath).find(node => node.name === 'driveAsync')!;
    const caller = graph.getNodesInFile(filePath).find(node => node.name === 'drive')!;
    const target = graph.getNodesInFile('factory.ts').find(node => node.name === 'run')!;
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const dependencies = new ResolutionDependencyCapture(db);
    const resolvers = [new ReferenceResolver(root, graph.queries), new ReferenceResolver(root, graph.queries)];
    const views = resolvers.map(resolver => observeResolutionContext(resolver.getResolutionContext(), dependencies));
    const scans = views.map(() => ({ receiver: 0, bindings: 0, awaited: 0 }));
    let viewIndex = 0;
    const matchAll = String.prototype.matchAll;
    const spy = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && this.includes('const engine = make();')) {
        if (pattern.source === String.raw`\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]`) scans[viewIndex]!.receiver++;
        if (pattern.source === String.raw`\b(?:const|let|var)\s`) scans[viewIndex]!.bindings++;
        if (pattern.source === String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+[\w$]+\s*\(` &&
            this.includes("'./factory'")) scans[viewIndex]!.awaited++;
      }
      return matchAll.call(this, pattern);
    });
    try {
      for (const line of [4, 5, 9, 10]) {
        for (viewIndex = 0; viewIndex < views.length; viewIndex++) {
          const current = line < 9 ? caller : asyncCaller;
          const ref: UnresolvedRef = { filePath, line, column: 2, fromNodeId: current.id,
            language: 'typescript', referenceKind: 'calls', referenceName: line < 9 ? 'engine.run' : 'pending.run' };
          dependencies.begin(line * views.length + viewIndex, current.id);
          const outcome = witnesses.capture(ref, undefined, views[viewIndex]!, () => undefined, view => ({
            result: resolvers[viewIndex]!.resolveOne(ref, view),
          }));
          expect(outcome.result?.targetNodeId).toBe(target.id);
          dependencies.end(true);
        }
      }
    } finally {
      spy.mockRestore();
    }
    dependencies.flush();
    witnesses.flush();
    expect(db.prepare('SELECT count(*) AS count FROM reference_witness').get()).toEqual({ count: 4 });
    expect(db.prepare("SELECT producer FROM resolution_dependency_posting WHERE kind = 'source' AND key = ? ORDER BY producer").all(filePath))
      .toEqual([8, 9, 10, 11, 18, 19, 20, 21].map(producer => ({ producer })));
    expect(scans).toEqual([
      { receiver: 1, bindings: 2, awaited: 1 },
      { receiver: 1, bindings: 2, awaited: 1 },
    ]);
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('reads updated line values from a frozen array with a getter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-line-getter-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    const filePath = 'caller.ts';
    const source = [
      "import { make } from './factory';",
      'export function drive() {',
      '  const engine = skip();',
      '  engine.run();',
      '  engine.run();',
      '}',
    ];
    fs.writeFileSync(path.join(root, filePath), source.join('\n'));
    fs.writeFileSync(path.join(root, 'factory.ts'), [
      'export class Engine { run(): void {} }',
      'export function make(): Engine { return new Engine(); }',
    ].join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const caller = graph.getNodesInFile(filePath).find(node => node.name === 'drive')!;
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const lines = source.slice();
    Object.defineProperty(lines, 2, { enumerable: true, get: () => source[2] });
    Object.freeze(lines);
    const queries = graph.queries;
    const view = () => {
      const context = new ReferenceResolver(root, queries).getResolutionContext();
      const { readFile, getFileLines } = context;
      context.readFile = file => file === filePath ? source.join('\n') : readFile(file);
      context.getFileLines = file => file === filePath ? lines : getFileLines?.(file) ?? null;
      return context;
    };
    const typeFile = (context: ResolutionContext, line: number) => {
      const ref: UnresolvedRef = { filePath, line, column: 2, fromNodeId: caller.id,
        language: 'typescript', referenceKind: 'calls', referenceName: 'engine.run' };
      let target: string | undefined;
      witnesses.capture(ref, undefined, context, () => undefined, observed => {
        target = jsReceiverTypeFile('engine', ref, observed);
        return { result: null };
      });
      return target;
    };
    const retained = view();
    expect(typeFile(retained, 4)).toBeUndefined();
    source[2] = '  const engine = make();';
    expect(typeFile(view(), 5)).toBe('factory.ts');
    expect(typeFile(retained, 5)).toBe('factory.ts');
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
