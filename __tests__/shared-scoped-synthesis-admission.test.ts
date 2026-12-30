import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture, writeDerivedReads } from '../src/shared/resolution-dependencies';
import { createSynthesisAdmissionCapture, planScopedSynthesisAdmission } from '../src/shared/scoped-synthesis-admission';
import type { Node } from '../src/types';

const registryPass = 'registryEdges';
const yieldToLoop = async () => {};

test.each([true, false])('requires a complete input receipt (capture=%s) before retaining a registry slot', async (hasCapture) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-admission-'));
  const overlay = createDatabase(':memory:').db;
  try {
    const baseFile = path.join(directory, 'base.db');
    const base = createDatabase(baseFile).db;
    const dispatchFile = 'dispatch.ts';
    const handlerFile = 'handlers.ts';
    const dispatch = [
      'const handlers = { accept: acceptTask, refuse: refuseTask };',
      'export function run(key: string) { handlers[key](); }',
    ].join('\n');
    const readPaths: string[] = [];
    const context = {
      getNodesInFile: () => [],
      readFile(file: string) {
        readPaths.push(file);
        return fs.readFileSync(path.join(directory, file), 'utf8');
      },
    };
    fs.writeFileSync(path.join(directory, dispatchFile), dispatch);
    const originalHandlers = 'export function unrelatedTask() {}\n';
    fs.writeFileSync(path.join(directory, handlerFile), originalHandlers);
    try {
      const seal = new ResolutionDependencyCapture(base);
      if (hasCapture) {
        const capture = createSynthesisAdmissionCapture(context);
        // The unchanged dispatcher is still a potential producer with no resolved handlers.
        capture.observeFile(dispatchFile, dispatch);
        capture.observeFile(handlerFile, originalHandlers);
        writeDerivedReads(base, capture.reads());
      }
      seal.seal();
    } finally {
      base.close();
    }
    overlay.prepare('ATTACH DATABASE ? AS base').run(baseFile);
    new ResolutionDependencyCapture(overlay);

    const plan = (changedFiles: string[]) => planScopedSynthesisAdmission({
      context, changedFiles, priorReads: priorDerivedReads(overlay, 'main'),
      activePasses: new Set([registryPass]), onYield: yieldToLoop,
      isIndexedFile: file => fs.existsSync(path.join(directory, file)),
    });

    // A definition can make an unchanged dispatch site viable. The planner reads only the edit.
    fs.writeFileSync(path.join(directory, handlerFile), 'export function acceptTask() {}\nexport function refuseTask() {}\n');
    expect((await plan([handlerFile])).settledPasses).not.toContain(registryPass);
    expect(readPaths).not.toContain(dispatchFile);
    fs.unlinkSync(path.join(directory, dispatchFile));
    const retired = await plan([dispatchFile]);
    expect(retired.settledPasses).not.toContain(registryPass);
    if (!hasCapture) {
      expect((await plan([])).settledPasses).toEqual([]);
      return;
    }

    const retirement = retired.derivedPartitions.find(update => update.pass === registryPass);
    expect(retirement).toMatchObject({ partition: dispatchFile, reads: [] });
    publishDerivedPartitions(overlay, [retirement!]);
    expect((await plan([])).settledPasses).toEqual([registryPass]);

    fs.writeFileSync(path.join(directory, dispatchFile), dispatch);
    const added = await plan([dispatchFile]);
    expect(added.settledPasses).not.toContain(registryPass);
    const addition = added.derivedPartitions.find(update => update.pass === registryPass);
    expect(addition?.reads).toHaveLength(1);
    publishDerivedPartitions(overlay, [addition!]);
    expect((await plan([])).settledPasses).not.toContain(registryPass);
  } finally {
    overlay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('admits empty PHP synthesis only while neither view can produce a request or event edge', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-php-admission-'));
  const overlay = createDatabase(':memory:').db;
  try {
    const baseFile = path.join(directory, 'base.db');
    const files = new Map([
      ['routes/api.php', '<?php\nRoute::post("/me", "UserController@show");'],
      ['app/Listener.php', '<?php\nclass Listener {\n  public function handle() {}\n}'],
      ['app/TypedListener.php', '<?php\nclass TypedListener {\n  public function handle(UserChanged $event) {}\n}'],
      ['app/Provider.php', '<?php\nclass Provider { protected $listen = [UserChanged::class => [Listener::class]]; }'],
      ['app/Example.php', '<?php\nclass Example { public function example() { $this->postJson("/me"); } }'],
    ]);
    const testFile = 'tests/UserTest.php';
    const dispatchFile = 'app/Dispatch.php';
    const node = (id: string, kind: Node['kind'], name: string, filePath: string, startLine: number, endLine = startLine): Node =>
      ({ id, kind, name, qualifiedName: name, filePath, language: 'php', startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0 });
    const nodes = [
      node('route', 'route', 'POST /me', 'routes/api.php', 2),
      node('listener', 'class', 'Listener', 'app/Listener.php', 2, 4),
      node('handle', 'method', 'handle', 'app/Listener.php', 3),
      node('typed-handle', 'method', 'handle', 'app/TypedListener.php', 3),
      node('test', 'method', 'testCurrentUser', testFile, 3),
      node('dispatch', 'function', 'publish', dispatchFile, 2),
    ];
    const reads: string[] = [];
    const context = {
      getAllFiles: () => [...files.keys()],
      getNodesInFile: (file: string) => nodes.filter(node => node.filePath === file),
      getNodesByKind: (kind: string) => nodes.filter(node => node.kind === kind),
      getNodesByName: (name: string) => nodes.filter(node => node.name === name),
      readFile(file: string) {
        reads.push(file);
        return files.get(file) ?? null;
      },
    } as ResolutionContext;
    const base = createDatabase(baseFile).db;
    try {
      const seal = new ResolutionDependencyCapture(base);
      const capture = createSynthesisAdmissionCapture(context);
      for (const [file, source] of files) capture.observeFile(file, source);
      writeDerivedReads(base, capture.reads());
      seal.seal();
    } finally { base.close(); }
    overlay.prepare('ATTACH DATABASE ? AS base').run(baseFile);
    new ResolutionDependencyCapture(overlay);

    const activePasses = new Set(['testRequestEdges', 'laravelEdges']);
    const plan = (changedFiles: string[]) => planScopedSynthesisAdmission({
      context, changedFiles, priorReads: priorDerivedReads(overlay, 'main'),
      activePasses, onYield: yieldToLoop, isIndexedFile: file => files.has(file),
    });
    expect((await plan([])).settledPasses).toEqual([...activePasses]);
    expect(reads).toEqual([]);

    files.set(testFile, '<?php\nclass UserTest {\n  public function testCurrentUser() { $this->postJson("/me"); }\n}');
    files.set(dispatchFile, '<?php\nfunction publish() { event(new UserChanged()); }');
    const added = await plan([testFile, dispatchFile]);
    expect(added.settledPasses).toEqual([]);
    expect(reads).toEqual([testFile, dispatchFile]);
    const proposals = (name: string) => SYNTH_PASSES.find(pass => pass.name === name)!
      .run(new QueryBuilder(overlay), context, yieldToLoop);
    expect(await proposals('testRequestEdges')).toMatchObject([
      { source: 'test', target: 'route', metadata: { synthesizedBy: 'test-request' } },
    ]);
    expect((await proposals('laravelEdges')).map(edge => [edge.source, edge.target]).sort()).toEqual([
      ['dispatch', 'handle'],
      ['dispatch', 'typed-handle'],
    ]);

    publishDerivedPartitions(overlay, added.derivedPartitions);
    reads.length = 0;
    expect((await plan([])).settledPasses).toEqual([]);
    expect(reads).toEqual([]);
    files.delete(testFile);
    files.delete(dispatchFile);
    const removed = await plan([testFile, dispatchFile]);
    expect(removed.settledPasses).toEqual([]);
    publishDerivedPartitions(overlay, removed.derivedPartitions);
    expect((await plan([])).settledPasses).toEqual([...activePasses]);
  } finally {
    overlay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
