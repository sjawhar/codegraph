import nodeFs, { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

/** Run `steps` while the disk fills on each append of a line that starts with `prefix`: every byte but the newline lands, then the write fails. */
function withCutAppends(prefix: string, steps: () => void): void {
  const { writeFileSync: wholeWrite, writeSync: partWrite } = nodeFs;
  const cut = (fd: number, text: string, position?: number | null) => {
    if (!text.startsWith(prefix)) return;
    partWrite(fd, text.slice(0, -1), position);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  nodeFs.writeFileSync = ((file: number, data: string | NodeJS.ArrayBufferView, options?: unknown) => {
    if (typeof file === 'number') cut(file, Buffer.from(data as string).toString());
    return wholeWrite(file, data, options as never);
  }) as typeof nodeFs.writeFileSync;
  nodeFs.writeSync = ((fd: number, buffer: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
    if (typeof buffer !== 'string') {
      const [offset = 0, length = buffer.byteLength - Number(offset), position] = rest as [number?, number?, number?];
      cut(fd, Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).toString(), position);
    }
    return (partWrite as (...args: unknown[]) => number)(fd, buffer, ...rest);
  }) as typeof nodeFs.writeSync;
  syncBuiltinESMExports();
  try { steps(); } finally {
    nodeFs.writeFileSync = wholeWrite;
    nodeFs.writeSync = partWrite;
    syncBuiltinESMExports();
  }
}

it.each([
  // A trace whose final line is missing is incomplete; a final line without its newline must not stay.
  { name: 'the completion append', prefix: '#complete ', visits: ['named.ts'], expected: 'named.ts\n' },
  // A path line cut short is removed, and a later line follows the last whole one with no gap.
  { name: 'a path append', prefix: 'cut.ts', visits: ['first.ts', 'cut.ts', 'last.ts'], expected: 'first.ts\nlast.ts\n' },
])('leaves no partial line when $name is cut short', ({ prefix, visits, expected }) => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-resolve-partial-'));
  const trace = join(root, 'resolved-files');
  vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', trace);
  const recorder = startResolutionTrace()!;
  try {
    withCutAppends(prefix, () => {
      for (const file of visits) recorder.visit(file);
      recorder.finish();
    });
    expect(readFileSync(trace, 'utf8')).toBe(expected);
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
