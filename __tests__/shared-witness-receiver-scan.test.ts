/**
 * inferLocalReceiverType finds the function around a call (a table of the
 * file's lines to the functions holding them, latestAround) and scans back
 * from the call for the receiver's declaration, extending a scan state kept
 * per resolution context so each line is matched once per receiver. A base
 * build wraps the context anew for each witnessed reference, so each
 * reference built the file's table again, an array as long as the file, and
 * matched every line between its call and the declaration again: a CPU
 * profile put 5.6% of a base build there.
 *
 * Witnessed views share the table by the file's nodes, and the scan states by
 * the file's frozen lines where matching a line reads nothing through the
 * context (not Python's, Pascal's or Kotlin's). Each reader still reads the
 * file's nodes and lines through its own view.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { inferLocalReceiverType } from '../src/resolution/name-matcher';
import { observeResolutionView, type UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const CALLS = 6;
const repeat = (line: string) => Array.from({ length: CALLS }, () => line).join('\n');
const FILES: Record<string, string> = {
  'lib.ts': 'export class Service { run(): number { return 1; } }\n',
  'app.ts': [
    "import { Service } from './lib';",
    'export function before(): number { return 0; }',
    'export function drive(): void {',
    '  const svc = new Service();',
    repeat('  svc.run();'),
    '}',
    'export function after(): number { return 2; }',
    '',
  ].join('\n'),
  'Service.java': 'public class Service {\n  public int run() { return 1; }\n}\n',
  'App.java': [
    'public class App {',
    '  int before() { return 0; }',
    '  void drive() {',
    '    Service svc = new Service();',
    repeat('    svc.run();'),
    '  }',
    '  int after() { return 2; }',
    '}',
    '',
  ].join('\n'),
};
/** Each caller file's calls: its file, caller, receiver call and the 1-based line of the first. */
const READERS = [
  { file: 'app.ts', language: 'typescript', caller: 'drive', name: 'svc.run', line: 5, column: 2 },
  { file: 'App.java', language: 'java', caller: 'drive', name: 'svc.run', line: 5, column: 4 },
] as const;

type Counts = Record<string, { tables: number; matches: number }>;

it('builds the function table and matches each line once across witnessed references, as a plain build does', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-receiver-scan-'));
  let graph: CodeGraph | undefined;
  try {
    for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(root, file), text);
    graph = await CodeGraph.init(root, { index: true });
    const exec = RegExp.prototype.exec;
    const sort = Array.prototype.sort;
    let language = '';
    let counts: Counts = {};
    const frameOf = () => new Error().stack!.split('\n').slice(3).find(line => /[\\/]src[\\/]/.test(line)) ?? '';
    // latestAround sorts the file's functions once per table it builds.
    Array.prototype.sort = function (this: unknown[], ...args: [never]) {
      if (language && frameOf().includes('at latestAround ')) counts[language]!.tables++;
      return sort.apply(this, args);
    };
    // matchLine runs each pattern on `receiver\0line`.
    RegExp.prototype.exec = function (this: RegExp, subject: string) {
      if (language && typeof subject === 'string' && subject.includes('\0') && frameOf().includes('at matchLine ')) counts[language]!.matches++;
      return exec.call(this, subject);
    };
    // One pass resolves every call of each reader: plain, through the resolver's context, or each through its own witness view.
    const pass = (witnessed: boolean) => {
      const { db } = createDatabase(':memory:');
      const resolver = new ReferenceResolver(root, graph!.queries);
      const witnesses = new ReferenceWitnesses(db, 'capture');
      // A witnessed build's resolver holds its witnesses, and freezes the file lines it hands out.
      if (witnessed) resolver.referenceWitnesses = witnesses;
      resolver.initialize([]);
      resolver.clearCaches();
      const dependencies = new ResolutionDependencyCapture(db);
      const view = observeResolutionContext(resolver.getResolutionContext(), dependencies);
      counts = Object.fromEntries(READERS.map(reader => [reader.language, { tables: 0, matches: 0 }]));
      const targets: Array<string | undefined> = [];
      let producer = 0;
      try {
        for (const reader of READERS) {
          const fromNodeId = graph!.getNodesInFile(reader.file).find(node => node.name === reader.caller)!.id;
          language = reader.language;
          for (let i = 0; i < CALLS; i++) {
            const ref: UnresolvedRef = { filePath: reader.file, line: reader.line + i, column: reader.column, fromNodeId,
              language: reader.language, referenceKind: 'calls', referenceName: reader.name };
            let result;
            if (witnessed) {
              dependencies.begin(++producer, fromNodeId);
              result = witnesses.capture(ref, undefined, view, () => undefined, v => ({ result: resolver.resolveOne(ref, v) })).result;
              dependencies.end(true);
            } else {
              result = resolver.resolveOne(ref);
            }
            targets.push(result ? graph!.getNode(result.targetNodeId)?.qualifiedName : undefined);
          }
          language = '';
        }
        dependencies.flush();
        witnesses.flush();
        const probes = (db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>)
          .map(({ probes: list }) => (JSON.parse(list) as Array<[string, string]>).map(([key]) => key));
        return { counts, targets, probes };
      } finally {
        language = '';
        db.close();
      }
    };
    let plain, witnessed;
    try {
      plain = pass(false);
      witnessed = pass(true);
    } finally {
      RegExp.prototype.exec = exec;
      Array.prototype.sort = sort;
    }
    expect(plain.targets).toEqual([...Array(CALLS).fill('Service::run'), ...Array(CALLS).fill('Service::run')]);
    expect(witnessed.targets).toEqual(plain.targets);
    // Each reader reads its file's nodes and lines through its own view.
    expect(witnessed.probes).toHaveLength(READERS.length * CALLS);
    for (const keys of witnessed.probes) {
      const file = READERS.find(reader => keys.includes(JSON.stringify(['getNodesInFile', [reader.file]])))?.file;
      expect(keys).toContain(JSON.stringify(['getFileLines', [file]]));
    }
    // The instrument sees each table and match in a plain pass.
    expect(plain.counts.typescript!.tables).toBe(1);
    expect(plain.counts.java!.matches).toBeGreaterThan(CALLS);
    // At 5bb52cd8: { typescript: { tables: 6, matches: 90 }, java: { tables: 6, matches: 69 } }, where a plain pass made
    // { typescript: { tables: 1, matches: 25 }, java: { tables: 1, matches: 19 } }.
    expect(witnessed.counts).toEqual(plain.counts);
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

/**
 * Python's and Pascal's line match reads through the context: whether a `with`
 * item's class hands out itself (pythonPatternTypeHolds), and the type a Pascal
 * pointer type stands for (pascalPointee). A reader that took another view's
 * scan state would skip those reads, and its witness and dependency postings
 * would lose them, so these languages keep a scan state per view.
 */
const CONTEXT_READERS = [
  {
    file: 'pool.py', language: 'python', caller: 'drive', receiver: 'conn', column: 8, line: 10,
    read: ['getNodesByName', ['Pool']],
    text: [
      'class Pool:',
      '    def __enter__(self):',
      '        return self',
      '',
      '    def run(self):',
      '        return 1',
      '',
      'def drive():',
      '    with Pool() as conn:',
      repeat('        conn.run()'),
      '',
    ],
  },
  {
    file: 'Shapes.pas', language: 'pascal', caller: 'Drive', receiver: 'P', column: 2, line: 21,
    read: ['getNodesByLowerName', ['pfoo']],
    text: [
      'unit Shapes;',
      '',
      'interface',
      '',
      'type',
      '  TFoo = class',
      '    procedure Run;',
      '  end;',
      '  PFoo = ^TFoo;',
      '',
      'implementation',
      '',
      'procedure TFoo.Run;',
      'begin',
      'end;',
      '',
      'procedure Drive;',
      'var',
      '  P: PFoo;',
      'begin',
      repeat('  P.Run;'),
      'end;',
      '',
      'end.',
      '',
    ],
  },
] as const;

it('makes the reads of a line match that reads through the context for every witnessed reader', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-receiver-scan-context-'));
  let graph: CodeGraph | undefined;
  const { db } = createDatabase(':memory:');
  try {
    for (const reader of CONTEXT_READERS) fs.writeFileSync(path.join(root, reader.file), reader.text.join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const resolver = new ReferenceResolver(root, graph.queries);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    // A witnessed build's resolver holds its witnesses, and freezes the file lines it hands out.
    resolver.referenceWitnesses = witnesses;
    resolver.initialize([]);
    resolver.clearCaches();
    const view = observeResolutionContext(resolver.getResolutionContext(), new ResolutionDependencyCapture(db));
    for (const reader of CONTEXT_READERS) {
      const fromNodeId = graph.getNodesInFile(reader.file).find(node => node.name === reader.caller)!.id;
      const reads: string[][] = [];
      const types: Array<string | null> = [];
      for (let i = 0; i < CALLS; i++) {
        const ref: UnresolvedRef = { filePath: reader.file, line: reader.line + i, column: reader.column, fromNodeId,
          language: reader.language, referenceKind: 'calls', referenceName: `${reader.receiver}.run` };
        const made = new Set<string>();
        witnesses.capture(ref, undefined, view, () => undefined, v => {
          // Each reader's own witness view, recording what it reads through the context.
          const recorded = observeResolutionView(v, {
            get(target, key) {
              const value = Reflect.get(target, key, target);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]) => {
                made.add(JSON.stringify([key, args]));
                return (value as (...args: unknown[]) => unknown).apply(target, args);
              };
            },
          }, 'witness');
          types.push(inferLocalReceiverType(reader.receiver, ref, recorded));
          return { result: null };
        });
        reads.push([...made].sort());
      }
      // The instrument sees the read the line match makes.
      expect(reads[0], reader.language).toContain(JSON.stringify(reader.read));
      expect(types, reader.language).toEqual(Array(CALLS).fill(types[0]));
      for (let i = 1; i < CALLS; i++) expect(reads[i], `${reader.language} reader ${i + 1}`).toEqual(reads[0]);
    }
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
