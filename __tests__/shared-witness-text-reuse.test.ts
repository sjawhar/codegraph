/**
 * A base build wraps the resolution context anew for each witnessed
 * reference, and the memos of a file's comment-stripped lines (Python) and of
 * a class's declaration lines (TypeScript) were kept per context: each
 * reference read the other file's whole text again. Witnessed views share
 * what is read from the same text; each reader still reads the file through
 * its own view, so its witness and its dependency postings hold that read.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { matchFunctionRef } from '../src/resolution/name-matcher';
import { observeResolutionView, type ResolutionContext, type ResolvedRef, type UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

interface Reader {
  producer: number;
  file: string;
  caller: string;
  line: number;
  column: number;
  name: string;
  kind?: UnresolvedRef['referenceKind'];
  /** Text the reader's view reads for a file in place of the file's own. */
  reads?: { file: string; text: string };
}

/** A view over `view`'s owner whose readFile answers `text` for `file`. */
function readingAs(view: ResolutionContext, file: string, text: string): ResolutionContext {
  return observeResolutionView(view, {
    get: (context, property) => property === 'readFile'
      ? (read: string) => read === file ? text : context.readFile(read)
      : Reflect.get(context, property),
  }, 'dependencies');
}

/**
 * Captures each reader's reference through its own witness view, counting the
 * splits of `shared`'s text made by `scanners`, and returns each reader's
 * target name, witness probes and dependency postings.
 */
async function captureReaders(files: Record<string, string>, language: UnresolvedRef['language'], shared: string,
  scanners: readonly string[], readers: readonly Reader[],
  match?: (ref: UnresolvedRef, context: ResolutionContext) => ResolvedRef | null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-text-reuse-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
    graph = await CodeGraph.init(root, { index: true });
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const dependencies = new ResolutionDependencyCapture(db);
    const resolver = new ReferenceResolver(root, graph.queries);
    resolver.initialize([]);
    resolver.clearCaches();
    const view = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const text = files[shared]!;
    const split = String.prototype.split;
    let scans = 0;
    String.prototype.split = function (this: string, ...args: [never, never]) {
      if (this.length >= text.length * 0.9 && this.length <= text.length * 1.1 && this.includes('MARKER_SHARED')) {
        const frame = new Error().stack!.split('\n').slice(2).find(line => /[\\/]src[\\/]/.test(line)) ?? '';
        if (scanners.some(name => frame.includes(`at ${name} `))) scans++;
      }
      return split.apply(this, args);
    };
    const targets: Array<string | undefined> = [];
    try {
      for (const reader of readers) {
        const fromNodeId = graph.getNodesInFile(reader.file).find(node => node.name === reader.caller)!.id;
        const ref: UnresolvedRef = { filePath: reader.file, line: reader.line, column: reader.column, fromNodeId,
          language, referenceKind: reader.kind ?? 'calls', referenceName: reader.name };
        const reading = reader.reads ? readingAs(view, reader.reads.file, reader.reads.text) : view;
        dependencies.begin(reader.producer, fromNodeId);
        const outcome = witnesses.capture(ref, undefined, reading, () => undefined, v => ({ result: match ? match(ref, v) : resolver.resolveOne(ref, v) }));
        dependencies.end(true);
        const target = outcome.result?.targetNodeId;
        targets.push(target ? graph.getNode(target)?.qualifiedName : undefined);
      }
    } finally {
      String.prototype.split = split;
    }
    dependencies.flush();
    witnesses.flush();
    const probes = (db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>)
      .map(({ probes: list }) => (JSON.parse(list) as Array<[string, string]>).map(([key]) => key));
    const postings = new Map(readers.map(({ producer }) => [producer, db.prepare(
      'SELECT kind, key FROM resolution_dependency_posting WHERE producer = ? ORDER BY kind, key').all(producer) as Array<{ kind: string; key: string }>]));
    return { targets, probes, posted: (producer: number) => postings.get(producer) ?? [], scans };
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

it("reads a Python class file's lines once across witnessed references, each reader posting its own read", async () => {
  const run = await captureReaders({
    'lib.py': 'MARKER_SHARED = 1\n\nclass Store:\n    def get(self):\n        return 1\n',
    // A method passed as a value is judged by its class's members (pythonMembers).
    'app.py': 'from lib import Store\n\ndef register(f):\n    return f\n\ndef drive():\n    s = Store()\n    register(s.get)\n    register(s.get)\n',
    'other.py': 'from lib import Store\n\ndef register(f):\n    return f\n\ndef run():\n    t = Store()\n    register(t.get)\n',
  }, 'python', 'lib.py', ['pythonMemberLines', 'witnessedPythonSource'], [
    { producer: 8, file: 'app.py', caller: 'drive', line: 8, column: 13, name: 's.get', kind: 'function_ref' },
    { producer: 9, file: 'app.py', caller: 'drive', line: 9, column: 13, name: 's.get', kind: 'function_ref' },
    // A reader in another file hits what the first file's readers filled.
    { producer: 108, file: 'other.py', caller: 'run', line: 8, column: 13, name: 't.get', kind: 'function_ref' },
  ], matchFunctionRef);
  expect(run.targets).toEqual(['Store::get', 'Store::get', 'Store::get']);
  expect(run.probes).toHaveLength(3);
  for (const keys of run.probes) expect(keys).toContain(JSON.stringify(['readFile', ['lib.py']]));
  expect(run.posted(108)).toContainEqual({ kind: 'source', key: 'lib.py' });
  expect(run.posted(108)).not.toContainEqual({ kind: 'scope', key: 'project' });
  expect(run.scans).toBe(1);
}, 60_000);

it("reads an inherited TypeScript class's declaration once across witnessed references, each reader posting its own read", async () => {
  const run = await captureReaders({
    'lib.ts': [
      'export const MARKER_SHARED = 1;',
      'export class Service { run(): number { return 1; } }',
      'export class Base { protected svc = new Service(); }',
    ].join('\n'),
    'app.ts': "import { Base } from './lib';\nexport class App extends Base {\n  go(): void {\n    this.svc.run();\n    this.svc.run();\n  }\n}\n",
    'other.ts': "import { Base } from './lib';\nexport class Other extends Base {\n  go(): void {\n    this.svc.run();\n  }\n}\n",
  }, 'typescript', 'lib.ts', ['tsClassDecl'], [
    { producer: 4, file: 'app.ts', caller: 'go', line: 4, column: 4, name: 'this.svc.run' },
    { producer: 5, file: 'app.ts', caller: 'go', line: 5, column: 4, name: 'this.svc.run' },
    { producer: 104, file: 'other.ts', caller: 'go', line: 4, column: 4, name: 'this.svc.run' },
  ]);
  expect(run.targets).toEqual(['Service::run', 'Service::run', 'Service::run']);
  expect(run.probes).toHaveLength(3);
  for (const keys of run.probes) expect(keys).toContain(JSON.stringify(['readFile', ['lib.ts']]));
  expect(run.posted(104)).toContainEqual({ kind: 'source', key: 'lib.ts' });
  expect(run.posted(104)).not.toContainEqual({ kind: 'scope', key: 'project' });
  expect(run.scans).toBe(1);
}, 60_000);

// Witnessed views share a Python file's lines under their owner. A reader whose
// view reads other text for the file must get that text's lines.
it("reads a Python file's lines again when a witnessed view reads different text for it", async () => {
  const app = 'from lib import Store, Other\n\ndef register(f):\n    return f\n\ndef drive():\n    s = Store()\n    register(s.get)\n    register(s.get)\n';
  // The same lines, with the local built from the other class.
  const edited = 'from lib import Store, Other\n\ndef register(f):\n    return f\n\ndef drive():\n    s = Other()\n    register(s.get)\n    register(s.get)\n';
  const run = await captureReaders({
    'lib.py': 'MARKER_SHARED = 1\n\nclass Store:\n    def get(self):\n        return 1\n\nclass Other:\n    def get(self):\n        return 2\n',
    'app.py': app,
  }, 'python', 'lib.py', [], [
    { producer: 8, file: 'app.py', caller: 'drive', line: 8, column: 13, name: 's.get', kind: 'function_ref' },
    { producer: 9, file: 'app.py', caller: 'drive', line: 9, column: 13, name: 's.get', kind: 'function_ref', reads: { file: 'app.py', text: edited } },
  ], matchFunctionRef);
  // The first text builds `s` from `Store`; the second from `Other`.
  expect(run.targets).toEqual(['Store::get', 'Other::get']);
}, 60_000);

// Witnessed views share a TypeScript class's declaration under their owner,
// by its span. A reader whose view reads other text for the class's file, the
// class on the same lines, must get the field type that text declares.
it("reads an inherited TypeScript class's declaration again when a witnessed view reads different text for its file", async () => {
  const lib = [
    'export const MARKER_SHARED = 1;',
    'export class Service { run(): number { return 1; } }',
    'export class Base { protected svc = new Service(); }',
    'export class Engine { run(): number { return 2; } }',
  ].join('\n');
  // The same lines and spans, with the field built from the other class.
  const edited = [
    'export const MARKER_SHARED = 1;',
    'export class Service { run(): number { return 1; } }',
    'export class Base { protected svc = new Engine(); }',
    'export class Engine { run(): number { return 2; } }',
  ].join('\n');
  const run = await captureReaders({
    'lib.ts': lib,
    'app.ts': "import { Base } from './lib';\nexport class App extends Base {\n  go(): void {\n    this.svc.run();\n    this.svc.run();\n  }\n}\n",
  }, 'typescript', 'lib.ts', [], [
    { producer: 4, file: 'app.ts', caller: 'go', line: 4, column: 4, name: 'this.svc.run' },
    { producer: 5, file: 'app.ts', caller: 'go', line: 5, column: 4, name: 'this.svc.run', reads: { file: 'lib.ts', text: edited } },
  ]);
  // The first text builds `svc` from `Service`; the second from `Engine`.
  expect(run.targets).toEqual(['Service::run', 'Engine::run']);
}, 60_000);
