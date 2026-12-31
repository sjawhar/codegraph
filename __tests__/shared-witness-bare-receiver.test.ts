/**
 * A call the extractor records by its bare name (`this.helper()` as `helper`)
 * has its receiver read back from the call's own line by bareCallReceiver,
 * which compiles a pattern for the name and runs it on the rest of the line.
 * Resolving one such call asked it about four times (whether a local binds
 * the name, whether it is a `this` call, whether a lexical binding of it is
 * one, whether a deep `this` target is refused), each compiling and running
 * the pattern again: a CPU profile put 1.8% of a base build there. What it
 * reads from the lines is kept by the file's frozen lines and the call's
 * place; each call still reads the lines through its own view, and asks of a
 * JS `self` whether the file binds it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const CALLS = 5;
const repeat = (line: string) => Array.from({ length: CALLS }, () => line).join('\n');
const FILES: Record<string, string> = {
  'app.ts': [
    'export class Runner {',
    '  helper(): number { return 1; }',
    '  run(): void {',
    repeat('    this.helper();'),
    '  }',
    '}',
    'export function helper(): number { return 2; }',
    '',
  ].join('\n'),
  // A worker file that never binds `self`: `self.close()` is the global object's, not the class's own `close`.
  'worker.js': [
    'export class Worker {',
    '  close() { return 1; }',
    '  stop() {',
    repeat('    self.close();'),
    '  }',
    '}',
    '',
  ].join('\n'),
};
const READERS = [
  { file: 'app.ts', language: 'typescript', caller: 'run', name: 'helper', line: 4, column: 4 },
  { file: 'worker.js', language: 'javascript', caller: 'stop', name: 'close', line: 4, column: 4 },
] as const;

it("reads a bare call's receiver from its line once across a witnessed reference's questions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-bare-receiver-'));
  let graph: CodeGraph | undefined;
  const { db } = createDatabase(':memory:');
  try {
    for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(root, file), text);
    graph = await CodeGraph.init(root, { index: true });
    const resolver = new ReferenceResolver(root, graph.queries);
    const witnesses = new ReferenceWitnesses(db, 'capture');
    // A witnessed build's resolver holds its witnesses, and freezes the file lines it hands out.
    resolver.referenceWitnesses = witnesses;
    resolver.initialize([]);
    resolver.clearCaches();
    const dependencies = new ResolutionDependencyCapture(db);
    const view = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const exec = RegExp.prototype.exec;
    let file = '';
    const runs: Record<string, number> = {};
    // bareCallReceiver's pattern for a name starts with a look-behind for a word character.
    RegExp.prototype.exec = function (this: RegExp, subject: string) {
      if (file && this.source.startsWith('(?<![\\w$])') &&
          /at bareCall(?:Receiver|Written) /.test(new Error().stack!.split('\n').slice(2).find(line => /[\\/]src[\\/]/.test(line)) ?? '')) {
        runs[file] = (runs[file] ?? 0) + 1;
      }
      return exec.call(this, subject);
    };
    const targets: Array<string | undefined> = [];
    const againTargets: Array<string | undefined> = [];
    let producer = 0;
    try {
      for (const reader of READERS) {
        const fromNodeId = graph.getNodesInFile(reader.file).find(node => node.name === reader.caller)!.id;
        file = reader.file;
        for (let i = 0; i < CALLS; i++) {
          const ref: UnresolvedRef = { filePath: reader.file, line: reader.line + i, column: reader.column, fromNodeId,
            language: reader.language, referenceKind: 'calls', referenceName: reader.name };
          dependencies.begin(++producer, fromNodeId);
          const { result } = witnesses.capture(ref, undefined, view, () => undefined, v => ({ result: resolver.resolveOne(ref, v) }));
          dependencies.end(true);
          targets.push(result ? graph.getNode(result.targetNodeId)?.qualifiedName : undefined);
        }
        file = '';
      }
      // Each reference again, as a deferred occurrence asks it again: through new witnesses, on the same lines.
      const { db: againDb } = createDatabase(':memory:');
      try {
        const again = new ReferenceWitnesses(againDb, 'capture');
        const againView = observeResolutionContext(resolver.getResolutionContext(), new ResolutionDependencyCapture(againDb));
        for (const reader of READERS) {
          const fromNodeId = graph.getNodesInFile(reader.file).find(node => node.name === reader.caller)!.id;
          for (let i = 0; i < CALLS; i++) {
            const ref: UnresolvedRef = { filePath: reader.file, line: reader.line + i, column: reader.column, fromNodeId,
              language: reader.language, referenceKind: 'calls', referenceName: reader.name };
            const { result } = again.capture(ref, undefined, againView, () => undefined, v => ({ result: resolver.resolveOne(ref, v) }));
            againTargets.push(result ? graph.getNode(result.targetNodeId)?.qualifiedName : undefined);
          }
        }
      } finally {
        againDb.close();
      }
    } finally {
      RegExp.prototype.exec = exec;
    }
    dependencies.flush();
    witnesses.flush();
    const probes = (db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>)
      .map(({ probes: list }) => (JSON.parse(list) as Array<[string, string]>).map(([key]) => key));
    expect(targets).toEqual([...Array(CALLS).fill('Runner::helper'), ...Array(CALLS).fill(undefined)]);
    expect(againTargets).toEqual(targets);
    // Each reader reads the lines through its own view, and its file for whether it binds `self`.
    expect(probes).toHaveLength(READERS.length * CALLS);
    for (const keys of probes) {
      const reader = READERS.find(({ file: name }) => keys.includes(JSON.stringify(['getFileLines', [name]])));
      expect(reader).toBeDefined();
      expect(keys).toContain(JSON.stringify(['readFile', [reader!.file]]));
    }
    // At 5bb52cd8: { 'app.ts': 15, 'worker.js': 5 }, three runs for each `this.helper()`.
    expect(runs).toEqual({ 'app.ts': CALLS, 'worker.js': CALLS });
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
