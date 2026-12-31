import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import { DatabaseConnection } from '../src/db';
import { dependencyReceipt } from '../src/shared/resolution-dependencies';

afterEach(() => { vi.restoreAllMocks(); });

// The dependency posting index is one statement whose table scan and sort write
// nothing to the database file. Run on the main thread, it stops the event loop
// with no disk progress, and the #850 liveness watchdog kills the base build.
// A worker thread executes its own DatabaseSync, which this spy does not see.
it('builds the dependency posting index off the main thread during a capturing index', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-dependency-seal-'));
  let graph: CodeGraph | undefined;
  const onMain: string[] = [];
  const offThread: string[] = [];
  try {
    fs.writeFileSync(path.join(root, 'lib.ts'), 'export function helper() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'app.ts'), "import { helper } from './lib';\nexport function run() { return helper(); }\n");
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (/CREATE INDEX\s+main\.resolution_dependency_by_producer\b/.test(sql)) onMain.push(sql);
      return exec.call(this, sql);
    });
    const write = DatabaseConnection.prototype.writeTransactionOffThread;
    vi.spyOn(DatabaseConnection.prototype, 'writeTransactionOffThread').mockImplementation(
      function (this: DatabaseConnection, statements: readonly string[]) {
        offThread.push(...statements);
        return write.call(this, statements);
      });

    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });

    expect(onMain).toEqual([]);
    expect(offThread.some(sql => /CREATE INDEX\s+main\.resolution_dependency_by_producer\b/.test(sql))).toBe(true);
    expect(dependencyReceipt(graph['db'].getDb(), 'main')).toBe('sealed');
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
