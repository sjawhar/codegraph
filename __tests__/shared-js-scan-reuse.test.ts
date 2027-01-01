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

it('scans receiver candidates, bindings, and imported declarations once in each witnessed graph view', async () => {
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
    const scans = views.map(() => ({ receiver: 0, bindings: 0, awaited: 0, factoryDeclarations: 0 }));
    let viewIndex = 0;
    const matchAll = String.prototype.matchAll;
    const spy = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern instanceof RegExp && this.includes('const engine = make();')) {
        if (pattern.source === String.raw`\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]`) scans[viewIndex]!.receiver++;
        if (pattern.source === String.raw`\b(?:const|let|var)\s`) scans[viewIndex]!.bindings++;
        // The parse's scan for awaited declarations; a raw-text scan would count too.
        if (pattern.source === String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+[\w$]+\s*\(`) scans[viewIndex]!.awaited++;
      }
      if (pattern instanceof RegExp && this.includes('export function make(): Engine') &&
          pattern.source === String.raw`(?<![\w$.])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]`) {
        scans[viewIndex]!.factoryDeclarations++;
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
      { receiver: 1, bindings: 2, awaited: 1, factoryDeclarations: 1 },
      { receiver: 1, bindings: 2, awaited: 1, factoryDeclarations: 1 },
    ]);
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['annotated', 'inferred', 'large', 'many-overloads'])('keeps callers and imported factories cached (%s)', async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-factory-cache-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    const annotation = kind === 'inferred' ? '' : ': Engine';
    const declarations = kind === 'large' || kind === 'many-overloads'
      ? Array.from({ length: 60_000 }, (_, index) =>
        `// function f${String(index).padStart(5, '0')}()\n`.repeat(kind === 'many-overloads' ? 2 : 1)).join('')
      : '';
    fs.writeFileSync(path.join(root, 'factory.ts'), [
      'export class Engine { run(): void {} }',
      `export function make()${annotation} { return new Engine(); }`,
    ].join('\n') + '\n' + declarations);
    const files = Array.from({ length: 16 }, (_, index) => `caller${index}.ts`);
    for (const file of files) {
      fs.writeFileSync(path.join(root, file), [
        "import { make } from './factory';",
        'export function drive() {',
        '  const engine = make();',
        '  engine.run();',
        '  engine.run();',
        `} // ${file}`,
      ].join('\n'));
    }
    graph = await CodeGraph.init(root, { index: true });
    const target = graph.getNodesInFile('factory.ts').find(node => node.name === 'run')!;
    const callers = files.map(file => graph!.getNodesInFile(file).find(node => node.name === 'drive')!);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const dependencies = new ResolutionDependencyCapture(db);
    const resolver = new ReferenceResolver(root, graph.queries);
    resolver.referenceWitnesses = witnesses;
    const view = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const scanned: string[] = [];
    let factoryScans = 0;
    const matchAll = String.prototype.matchAll;
    const spy = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern.source === String.raw`\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]` &&
          this.includes('const engine = make();')) {
        scanned.push(this.slice(this.lastIndexOf('} // ') + 5));
      }
      if (pattern.source === String.raw`(?<![\w$.])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]` &&
          this.includes('export function make()')) {
        factoryScans++;
      }
      return matchAll.call(this, pattern);
    });
    try {
      for (const line of [4, 5]) {
        for (const [index, filePath] of files.entries()) {
          const fromNodeId = callers[index]!.id;
          const ref: UnresolvedRef = { filePath, line, column: 2, fromNodeId,
            language: 'typescript', referenceKind: 'calls', referenceName: 'engine.run' };
          dependencies.begin(line * files.length + index, fromNodeId);
          const outcome = witnesses.capture(ref, undefined, view, () => undefined, context => ({
            result: resolver.resolveOne(ref, context),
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
    expect(db.prepare('SELECT count(*) AS count FROM reference_witness').get()).toEqual({ count: 32 });
    expect(db.prepare("SELECT count(*) AS count FROM resolution_dependency_posting WHERE kind = 'source' AND key = 'factory.ts'").get())
      .toEqual({ count: 32 });
    expect(scanned).toEqual(files);
    expect(factoryScans).toBe(1);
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

it.each(['sparse hole', 'custom iterator'])('keeps import witness probes when the mapping projection has a %s', async shape => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-import-projection-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    const filePath = 'caller.ts';
    fs.writeFileSync(path.join(root, filePath), [
      "import { make } from './factory';",
      'export function drive() {',
      '  const engine = make();',
      '  engine.run();',
      '  engine.run();',
      '  engine.run();',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'factory.ts'), [
      'export class Engine { run(): void {} }',
      'export function make(): Engine { return new Engine(); }',
    ].join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const caller = graph.getNodesInFile(filePath).find(node => node.name === 'drive')!;
    const recorder = new ReferenceWitnesses(db, 'capture');
    const context = new ReferenceResolver(root, graph.queries).getResolutionContext();
    const original = context.getImportMappings!;
    const mappings = original(filePath, 'typescript').slice();
    expect(mappings.map(mapping => mapping.localName)).toEqual(['make']);
    context.getImportMappings = (file, language) => file === filePath ? mappings : original(file, language);
    const capture = (view: ResolutionContext, line: number) => {
      const ref: UnresolvedRef = { filePath, referenceName: 'engine.run', fromNodeId: caller.id,
        line, column: 2, language: 'typescript', referenceKind: 'calls' };
      let target: string | undefined;
      recorder.capture(ref, undefined, view, () => undefined, observed => {
        target = jsReceiverTypeFile('engine', ref, observed);
        return { result: null };
      });
      return target;
    };

    expect(capture(context, 4)).toBe('factory.ts');
    if (shape === 'sparse hole') {
      delete mappings[0];
    } else {
      class EmptyIteratorArray<T> extends Array<T> {
        override [Symbol.iterator](): ArrayIterator<T> { return [][Symbol.iterator](); }
      }
      Object.defineProperty(mappings, 'constructor', { value: { [Symbol.species]: EmptyIteratorArray } });
      const names = mappings.map(mapping => mapping.localName);
      expect(names[0]).toBe('make');
      expect([...names]).toEqual([]);
    }
    expect(capture({ ...context }, 5)).toBeUndefined();
    expect(capture(context, 6)).toBeUndefined();
    recorder.flush();

    const rows = db.prepare("SELECT probes FROM reference_witness ORDER BY json_extract(key, '$[5]')").all();
    expect(rows).toHaveLength(3);
    expect(rows[2]!.probes).toBe(rows[1]!.probes);
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('types each witnessed occurrence from the parsed names, whether or not views share the parsed file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-await-eligibility-'));
  let graph: CodeGraph | undefined;
  try {
    const filePath = 'caller.ts';
    fs.writeFileSync(path.join(root, filePath), [
      "import { makeAsync } from './factory';",
      'export async function drive() {',
      '  const first = await makeAsync();',
      '  const client =',
      '    // Retain this comment in the raw source.',
      '    await makeAsync();',
      '  first.run();',
      '  client.run();',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'factory.ts'), [
      'export class Engine { run(): void {} }',
      // A second `run`, so a receiver left untyped does not resolve by its name alone.
      'export class Decoy { run(): void {} }',
      'export async function makeAsync(): Promise<Engine> { return new Engine(); }',
    ].join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const caller = graph.getNodesInFile(filePath).find(node => node.name === 'drive')!;
    const target = graph.getNodesInFile('factory.ts').find(node => node.name === 'run' && /Engine/.test(node.qualifiedName))!;
    const { queries } = graph;
    const capture = (shareView: boolean) => {
      const { db } = createDatabase(':memory:');
      try {
        const dependencies = new ResolutionDependencyCapture(db);
        const witnesses = new ReferenceWitnesses(db, 'capture');
        const resolver = new ReferenceResolver(root, queries);
        const context = resolver.getResolutionContext();
        const refs: UnresolvedRef[] = ['first.run', 'client.run'].map((referenceName, i) => ({
          filePath, referenceName, fromNodeId: caller.id, line: 7 + i, column: 2,
          language: 'typescript', referenceKind: 'calls',
        }));
        const targets = refs.map((ref, i) => {
          const view = observeResolutionContext(shareView ? context : { ...context }, dependencies);
          dependencies.begin(i + 1, caller.id);
          const { result } = witnesses.capture(ref, undefined, view, () => undefined, observed => ({
            result: resolver.resolveOne(ref, observed),
          }));
          dependencies.end(true);
          return result?.targetNodeId ?? null;
        });
        witnesses.flush();
        dependencies.flush();
        const witnessRows = db.prepare('SELECT key, outcome, probes FROM reference_witness ORDER BY key').all();
        const postings = db.prepare('SELECT kind, key, producer, empty FROM resolution_dependency_posting ORDER BY kind, key, producer').all();
        return { targets, witnessRows, postings };
      } finally {
        db.close();
      }
    };
    const cold = capture(false);
    expect(cold.targets).toEqual([target.id, target.id]);
    expect(cold.witnessRows).toHaveLength(2);
    expect(new Set(cold.postings.map(row => row.producer))).toEqual(new Set([1, 2]));
    expect(capture(true)).toEqual(cold);
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
