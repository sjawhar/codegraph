import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodeGraph, type IndexOptions } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { ReferenceResolver } from '../src/resolution';
import { startSharedPhase } from '../src/shared/phases';
import { startResolutionTrace } from '../src/shared/resolve-trace';

it('records the phase start before completion is available', () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-phase-start-'));
  const trace = join(root, 'phases.jsonl');
  vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', trace);
  try {
    const finish = startSharedPhase('resolve-and-link');
    expect(existsSync(trace)).toBe(true);
    const read = () => readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(read()).toEqual([{ phase: 'resolve-and-link', event: 'start', wallMs: 0, cpuMicros: 0 }]);
    finish();
    const [start, complete] = read();
    expect(start.event).toBe('start');
    expect(complete).toMatchObject({ phase: 'resolve-and-link', event: 'complete' });
    expect(complete.wallMs).toBeGreaterThanOrEqual(0);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('leaves a partial resolver trace after a failed append even if later writes resume', () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-resolve-append-'));
  const trace = join(root, 'resolved-files');
  const saved = join(root, 'partial');
  vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', trace);
  const recorder = startResolutionTrace()!;
  try {
    recorder.visit('first.ts');
    renameSync(trace, saved);
    mkdirSync(trace);
    recorder.visit('write-failed.ts');
    rmSync(trace, { recursive: true });
    renameSync(saved, trace);
    recorder.visit('last.ts');
    recorder.finish();
    expect(readFileSync(trace, 'utf8')).toBe('first.ts\nlast.ts\n');
  } finally {
    recorder.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('refuses a second recorder on an active resolver trace and keeps the first trace', () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-resolve-owner-'));
  const trace = join(root, 'resolved-files');
  vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', trace);
  const first = startResolutionTrace()!;
  try {
    first.visit('named.ts');
    expect(() => startResolutionTrace()).toThrow('CODEGRAPH_TRACE_RESOLVE');
    first.finish();
    expect(readFileSync(trace, 'utf8')).toBe('named.ts\n#complete 1\n');
  } finally {
    first.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('fails when the resolver trace cannot be created as a new file', () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-resolve-stale-'));
  const stale = join(root, 'resolved-files');
  const body = 'stale.ts\n#complete 1\n';
  writeFileSync(stale, body);
  const unopenable = join(root, 'absent', 'resolved-files');
  try {
    vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', stale);
    expect(() => startResolutionTrace()).toThrow('CODEGRAPH_TRACE_RESOLVE');
    expect(() => startResolutionTrace()).toThrow(stale);
    expect(readFileSync(stale, 'utf8')).toBe(body);
    vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', unopenable);
    expect(() => startResolutionTrace()).toThrow('CODEGRAPH_TRACE_RESOLVE');
    expect(() => startResolutionTrace()).toThrow(unopenable);
    expect(existsSync(unopenable)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves previously extracted files without extracting them again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-full-phases-'));
  const db = DatabaseConnection.initialize(getDatabasePath(root));
  try {
    writeFileSync(join(root, 'callee.ts'), 'export function greet() { return 42; }\n');
    writeFileSync(join(root, 'caller.ts'), `import { greet } from './callee';
export function run() { return greet(); }
`);
    const queries = new QueryBuilder(db.getDb());
    const extract = new ExtractionOrchestrator(root, queries);
    expect(await extract.indexAll()).toMatchObject({ success: true, filesIndexed: 2 });

    const crossFileCalls = db.getDb().prepare(`
      SELECT s.name AS caller, t.name AS callee
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.file_path <> t.file_path
    `);
    expect(crossFileCalls.all()).toEqual([]);
    expect(db.getDb().prepare(`
      SELECT reference_name, status FROM unresolved_refs WHERE reference_kind = 'calls'
    `).all()).toEqual([{ reference_name: 'greet', status: 'pending' }]);

    // Leave an input that would be obvious in the graph if resolution re-parsed it.
    writeFileSync(join(root, 'callee.ts'), 'export function greet() { return 42; }\nexport function notExtracted() {}\n');
    const resolver = new ReferenceResolver(root, queries);
    await resolver.resolveFullIndex(undefined, (onResolution, onLinking) =>
      resolver.resolveAndPersistBatched(onResolution, undefined, onLinking)
    );

    expect(crossFileCalls.all()).toEqual([{ caller: 'run', callee: 'greet' }]);
    expect(queries.getUnresolvedReferencesCount()).toBe(0);
    expect(queries.getNodesByName('notExtracted')).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('looks up the progress handler again for each resolution event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-resolve-progress-'));
  try {
    writeFileSync(join(root, 'callee.ts'), 'export function greet() { return 42; }\n');
    writeFileSync(join(root, 'caller.ts'), "import { greet } from './callee';\nexport function run() { return greet(); }\n");
    const graph = await CodeGraph.init(root);
    try {
      const events: Array<{ handler: string; receiver: unknown }> = [];
      const options: IndexOptions = {
        onProgress(progress) {
          if (progress.phase !== 'resolving') return;
          events.push({ handler: 'initial', receiver: this });
          options.onProgress = function (next) {
            if (next.phase === 'resolving') {
              events.push({ handler: 'replacement', receiver: this });
            }
          };
        },
      };
      expect(await graph.indexAll(options)).toMatchObject({ success: true });
      const [initial, ...later] = events;
      expect(initial?.handler).toBe('initial');
      expect(later).not.toHaveLength(0);
      expect(later.every(({ handler }) => handler === 'replacement')).toBe(true);
      expect(events.every(({ receiver }) => receiver === options)).toBe(true);
    } finally {
      graph.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
