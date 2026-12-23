import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { ReferenceResolver } from '../src/resolution';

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
    expect(resolver.resolveFullIndex).toBeTypeOf('function');
    await resolver.resolveFullIndex();

    expect(crossFileCalls.all()).toEqual([{ caller: 'run', callee: 'greet' }]);
    expect(queries.getUnresolvedReferencesCount()).toBe(0);
    expect(queries.getNodesByName('notExtracted')).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
