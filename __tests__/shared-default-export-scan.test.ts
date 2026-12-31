/**
 * A base build wraps the resolution context anew for each witnessed
 * reference. The export index of an imported file was kept per context, so
 * every reference that resolved through a default import read the exporting
 * file's `export default` statements again: comment stripping and template
 * text over the whole file, most of the resolve stage's time once dynamic
 * import scans were shared. The scan of a file's text is shared; each
 * reference still reads the file through its own view, so its witness holds
 * that read.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { UnresolvedRef } from '../src/resolution/types';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

it("scans an imported file's `export default` statements once across witnessed references", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-default-export-'));
  const { db } = createDatabase(':memory:');
  let graph: CodeGraph | undefined;
  try {
    fs.writeFileSync(path.join(root, 'lib.ts'), [
      'export function helper(): number { return 1; }',
      '// export default helper',
      'export default function Engine(): number { return 2; }',
    ].join('\n'));
    const filePath = 'app.ts';
    fs.writeFileSync(path.join(root, filePath), [
      "import Engine from './lib';",
      'export function drive(): void {',
      '  Engine();',
      '  Engine();',
      '}',
    ].join('\n'));
    // A reader in another file hits the scan the first file's reader filled.
    fs.writeFileSync(path.join(root, 'other.ts'), [
      "import Engine from './lib';",
      'export function run(): void {',
      '  Engine();',
      '}',
    ].join('\n'));
    graph = await CodeGraph.init(root, { index: true });
    const caller = graph.getNodesInFile(filePath).find(node => node.name === 'drive')!;
    const otherCaller = graph.getNodesInFile('other.ts').find(node => node.name === 'run')!;
    const target = graph.getNodesInFile('lib.ts').find(node => node.name === 'Engine')!;
    const witnesses = new ReferenceWitnesses(db, 'capture');
    const dependencies = new ResolutionDependencyCapture(db);
    const resolver = new ReferenceResolver(root, graph.queries);
    resolver.clearCaches();
    const view = observeResolutionContext(resolver.getResolutionContext(), dependencies);
    const exec = RegExp.prototype.exec;
    let scans = 0;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, subject: string) {
      // One scan of a file's statements starts each time the head pattern runs from offset 0.
      if (this.source === String.raw`^[ \t]*export\s+default\s+` && this.lastIndex === 0 &&
          typeof subject === 'string' && subject.includes('function Engine')) scans++;
      return exec.call(this, subject);
    });
    try {
      const refs: Array<[producer: number, UnresolvedRef]> = [
        [3, { filePath, line: 3, column: 2, fromNodeId: caller.id, language: 'typescript', referenceKind: 'calls', referenceName: 'Engine' }],
        [4, { filePath, line: 4, column: 2, fromNodeId: caller.id, language: 'typescript', referenceKind: 'calls', referenceName: 'Engine' }],
        [103, { filePath: 'other.ts', line: 3, column: 2, fromNodeId: otherCaller.id, language: 'typescript', referenceKind: 'calls', referenceName: 'Engine' }],
      ];
      for (const [producer, ref] of refs) {
        dependencies.begin(producer, ref.fromNodeId);
        const outcome = witnesses.capture(ref, undefined, view, () => undefined, v => ({ result: resolver.resolveOne(ref, v) }));
        dependencies.end(true);
        expect(outcome.result?.targetNodeId).toBe(target.id);
      }
    } finally {
      spy.mockRestore();
    }
    dependencies.flush();
    witnesses.flush();
    const probes = db.prepare('SELECT probes FROM reference_witness ORDER BY key').all() as Array<{ probes: string }>;
    expect(probes).toHaveLength(3);
    // Each reference's witness holds its own read of the exporting file.
    for (const { probes: list } of probes) {
      expect((JSON.parse(list) as Array<[string, string]>).map(([key]) => key)).toContain(JSON.stringify(['readFile', ['lib.ts']]));
    }
    // The reader in the other file posts its own read of the exporting file, and no catch-all.
    const posted = (producer: number) => db.prepare('SELECT kind, key FROM resolution_dependency_posting WHERE producer = ? ORDER BY kind, key')
      .all(producer) as Array<{ kind: string; key: string }>;
    expect(posted(103)).toContainEqual({ kind: 'source', key: 'lib.ts' });
    expect(posted(103)).not.toContainEqual({ kind: 'scope', key: 'project' });
    expect(scans).toBe(1);
  } finally {
    db.close();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
