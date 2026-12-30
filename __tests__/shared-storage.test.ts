import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { DOMINANT_FILE_SQL, QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { attachBase, initializeMasks, verifyOverlayReferences } from '../src/shared/attachment';
import { holdLock } from '../src/shared/files';
import { engine, readManifest } from '../src/shared/store';

test('rejects a base manifest from before sealed read statistics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-format-'));
  const generation = 'de162c9a-38e5-45f7-8ec0-59c6c21d1161';
  const generationDir = path.join(dir, 'bases', generation);
  const file = path.join(generationDir, 'manifest.json');
  const manifest = {
    repo: 'github.com/example/project', generation, parent: null, commit: 'a'.repeat(40), tree: 'b'.repeat(40),
    engine, extractionInputs: [], resolutionInputs: [],
    files: [{ path: 'a.ts', size: 1, contentHash: 'hash', blob: null, language: 'typescript' }],
  };
  try {
    fs.mkdirSync(generationDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(manifest));
    expect(readManifest(dir, generation)).toEqual(manifest);
    const oldEngine = Object.fromEntries(Object.entries(engine).filter(([key]) => key !== 'baseFormat'));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, engine: oldEngine }));
    expect(() => readManifest(dir, generation)).toThrow(/Invalid base manifest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['0', '00'])('attaches a zero-difference base (%s) read-only without a compound point lookup', (differences) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-storage-'));
  try {
    const base = path.join(dir, 'base with ? and #.db');
    DatabaseConnection.initialize(base).close();
    const direct = createDatabase(base).db;
    try {
      direct.exec("INSERT INTO project_metadata VALUES ('donor', 'writable without attachment', 0)");
      direct.exec('PRAGMA journal_mode = DELETE');
    } finally { direct.close(); }
    const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
    try {
      const db = overlay.getDb();
      initializeMasks(db);
      db.prepare("INSERT INTO main.project_metadata VALUES ('shared_differences', ?, 0)").run(differences);
      attachBase(db, base);
      db.exec("INSERT INTO main.project_metadata VALUES ('checkout', 'local', 0)");
      expect(db.prepare("SELECT value FROM main.project_metadata WHERE key = 'checkout'").get()).toMatchObject({ value: 'local' });
      expect(db.prepare('SELECT value FROM base.project_metadata').get()).toMatchObject({ value: 'writable without attachment' });
      expect(() => db.exec("UPDATE base.project_metadata SET value = 'incorrect' WHERE key = 'donor'")).toThrow(/readonly/);
      const plan = (statement: string) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all('sample').map(row => row.detail).join('\n');
      expect(plan('SELECT id FROM base.nodes NOT INDEXED WHERE id = ?')).toMatch(/SCAN (?:base\.)?nodes\b/);
      expect(plan('SELECT id FROM nodes WHERE id = ?')).toMatch(/SEARCH (?:base\.)?nodes USING/);
      expect(plan('SELECT id FROM nodes WHERE id = ?')).not.toMatch(/COMPOUND QUERY/);
      expect(fs.existsSync(`${base}-wal`)).toBe(false);
      expect(fs.existsSync(`${base}-shm`)).toBe(false);
    } finally { overlay.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.runIf(process.platform === 'linux')('a shared lease excludes a writer for the lifetime of the held descriptor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-lease-'));
  try {
    const file = path.join(dir, 'lease');
    fs.writeFileSync(file, '');
    holdLock(file, 'try-exclusive')();
    const reader = holdLock(file, 'shared');
    try {
      expect(() => holdLock(file, 'try-exclusive')).toThrow(/another command holds the lock/);
    } finally { reader(); }
    holdLock(file, 'try-exclusive')();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('shared file coverage seeks both node shards and excludes masked symbols', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-coverage-'));
  try {
    const basePath = path.join(dir, 'base.db');
    const overlayPath = path.join(dir, 'overlay.db');
    const base = DatabaseConnection.initialize(basePath);
    const overlay = DatabaseConnection.initialize(overlayPath);
    try {
      const insertFile = `INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count)
        VALUES (?, 'hash', 'typescript', 20, 0, 0, 1)`;
      const insertNode = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
        start_column, end_column, updated_at) VALUES (?, 'function', 'run', 'run', ?, 'typescript', 1, 1, 0, 1, 0)`;
      const donor = base.getDb();
      for (const file of ['visible.ts', 'masked.ts', 'empty.ts']) donor.prepare(insertFile).run(file);
      donor.prepare(insertNode).run('shared-visible', 'visible.ts');
      donor.prepare(insertNode).run('shared-masked', 'masked.ts');
      donor.pragma('journal_mode = DELETE');
      const db = overlay.getDb();
      initializeMasks(db);
      db.prepare(insertFile).run('local.ts');
      db.prepare(insertNode).run('local-visible', 'local.ts');
      db.exec("INSERT INTO mask_node VALUES ('shared-masked'); INSERT INTO project_metadata VALUES ('shared_differences', '1', 0)");
      attachBase(db, basePath);
      const plans: string[] = [];
      const traced = new Proxy(db, {
        get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            if (sql.includes('SUM(CASE')) {
              for (const row of target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) plans.push(row.detail);
            }
            return target.prepare(sql);
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(new QueryBuilder(traced, true).getParsedFileCounts()).toEqual([{ language: 'typescript', files: 4, parsed: 2 }]);
      expect(plans.filter(plan => /^SEARCH .*idx_nodes_file_.*\(file_path=\?\)/.test(plan))).toHaveLength(2);
    } finally {
      overlay.close();
      base.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('shared file dependencies seek both edge shards without resurrecting masked edges', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-dependents-'));
  try {
    const basePath = path.join(dir, 'base.db');
    const base = DatabaseConnection.initialize(basePath);
    const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
    try {
      const node = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
        start_column, end_column, updated_at) VALUES (?, 'function', 'run', 'run', ?, 'typescript', 1, 1, 0, 1, 0)`;
      const donor = base.getDb();
      for (const id of ['target', 'base-caller', 'masked-caller', 'tier-caller', 'suppressed-caller']) {
        donor.prepare(node).run(id, `${id}.ts`);
      }
      donor.exec(`INSERT INTO edges (source, target, kind, metadata) VALUES
        ('base-caller','target','calls',NULL),
        ('masked-caller','target','calls',NULL),
        ('tier-caller','target','calls','{"tier":"network"}'),
        ('suppressed-caller','target','calls',NULL)`);
      donor.exec(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
        VALUES ('target.ts', 'hash', 'typescript', 20, 0, 0)`);
      donor.pragma('journal_mode = DELETE');
      const db = overlay.getDb();
      initializeMasks(db);
      db.prepare(node).run('local-caller', 'local-caller.ts');
      db.exec("INSERT INTO project_metadata VALUES ('shared_differences', '1', 0)");
      attachBase(db, basePath);
      db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO main.edges (source,target,kind) VALUES ('local-caller','target','calls');
        INSERT INTO mask_node VALUES ('masked-caller');
        INSERT INTO mask_edge SELECT id FROM base.edges WHERE source = 'suppressed-caller';`);
      const plans: string[] = [];
      let prepared = 0;
      const traced = new Proxy(db, {
        get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            if (sql.includes('neighbors AS MATERIALIZED')) prepared++;
            const statement = target.prepare(sql);
            return { ...statement, all: (...args: unknown[]) => {
              for (const row of target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)) plans.push(row.detail);
              return statement.all(...args);
            } };
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const queries = new QueryBuilder(traced, true);
      expect(queries.getDependentFilePaths('target.ts').sort()).toEqual(['base-caller.ts', 'local-caller.ts', 'tier-caller.ts']);
      expect(queries.getDependentFilePaths('target.ts', { skipTiers: true }).sort()).toEqual(['base-caller.ts', 'local-caller.ts']);
      expect(queries.getDependencyFilePaths('local-caller.ts')).toEqual(['target.ts']);
      expect(plans.filter(plan => /^SEARCH .*idx_edges_target_kind.*\(target=\?\)/.test(plan))).toHaveLength(4);
      expect(plans.filter(plan => /^SEARCH .*idx_edges_(?:source_kind|identity).*\(source=\?\)/.test(plan))).toHaveLength(2);
      expect(queries.getDependentFilePaths('bystander.ts')).toEqual([]);
      expect(queries.getDependentFilePaths('target.ts', { skipTiers: true }).sort()).toEqual(['base-caller.ts', 'local-caller.ts']);
      expect(queries.getDependencyFilePaths('local-caller.ts')).toEqual(['target.ts']);
      expect(prepared).toBe(3);
      expect(() => verifyOverlayReferences(db)).not.toThrow();
      for (const insertion of [
        "INSERT INTO main.files SELECT * FROM base.files WHERE path = 'target.ts'",
        "INSERT INTO main.nodes SELECT * FROM base.nodes WHERE id = 'target'",
        "INSERT INTO main.edges (source,target,kind) VALUES ('base-caller','target','calls')",
      ]) {
        expect(() => db.transaction(() => {
          db.exec(insertion);
          verifyOverlayReferences(db);
        })()).toThrow(/duplicates a visible base row/);
      }
      const replacement = DatabaseConnection.initialize(path.join(dir, 'replacement.db'));
      try {
        const next = replacement.getDb();
        initializeMasks(next);
        next.prepare(node).run('local-caller', 'local-caller.ts');
        new QueryBuilder(next).setMetadata('shared_differences', '1');
        attachBase(next, basePath);
        next.exec(`PRAGMA foreign_keys = OFF;
          INSERT INTO main.edges (source, target, kind) VALUES ('local-caller', 'base-caller', 'calls');`);
        queries.rebind(next);
        expect(queries.getDependencyFilePaths('local-caller.ts')).toEqual(['base-caller.ts']);
      } finally { replacement.close(); }
    } finally {
      overlay.close();
      base.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('shared import pairs seek visible endpoints without materializing the node view', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-imports-'));
  const basePath = path.join(dir, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
  try {
    const insert = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line,
      end_line, start_column, end_column, updated_at) VALUES (?, 'file', ?, ?, ?, 'typescript', 1, 1, 0, 1, 0)`;
    const donor = base.getDb();
    const baseNode = donor.prepare(insert);
    for (const [id, file] of [
      ['a', 'a.ts'], ['a2', 'a.ts'], ['b', 'b.ts'], ['gone', 'gone.ts'], ['masked', 'old.ts'],
    ]) baseNode.run(id, id, id, file);
    donor.exec(`INSERT INTO edges (source, target, kind) VALUES
      ('a', 'b', 'imports'), ('a2', 'b', 'imports'), ('a2', 'a', 'imports'),
      ('b', 'gone', 'calls'), ('b', 'masked', 'imports'), ('gone', 'a', 'imports');`);
    donor.pragma('journal_mode = DELETE');

    const db = overlay.getDb();
    initializeMasks(db);
    db.prepare(insert).run('masked', 'masked', 'masked', 'new.ts');
    db.exec(`INSERT INTO project_metadata VALUES ('shared_differences', '1', 0);
      INSERT INTO mask_node VALUES ('masked');
      PRAGMA foreign_keys = OFF;
      INSERT INTO edges (source, target, kind) VALUES ('masked', 'b', 'imports'), ('b', 'masked', 'imports');`);
    attachBase(db, basePath);
    db.exec("INSERT INTO main.mask_edge SELECT id FROM base.edges WHERE source = 'gone'");
    verifyOverlayReferences(db);

    const prepare = db.prepare.bind(db);
    const plans: string[] = [];
    const queries = new QueryBuilder(db, true);
    db.prepare = (sql: string) => {
      plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return prepare(sql);
    };
    try {
      const pairs = queries.getFileImportPairs().map(({ source, target }) => `${source} -> ${target}`).sort();
      expect(pairs).toEqual(['a.ts -> b.ts', 'b.ts -> new.ts', 'new.ts -> b.ts']);
    } finally {
      db.prepare = prepare;
    }
    expect(plans.filter(plan => /SEARCH .*idx_edges_kind.*\(kind=\?\)/.test(plan))).toHaveLength(2);
    expect(plans.join('\n')).not.toMatch(/(?:MATERIALIZE|CO-ROUTINE) nodes\b|USING AUTOMATIC\b/);
  } finally {
    overlay.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renders the same eight path-ordered dependents for direct and attached indexes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-file-view-'));
  try {
    const basePath = path.join(dir, 'base.db');
    const base = DatabaseConnection.initialize(basePath);
    const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
    try {
      const directQueries = new QueryBuilder(base.getDb());
      const callers = Array.from('ihgfedcba', suffix => `caller-${suffix}`);
      for (const id of ['target', ...callers]) {
        const filePath = `${id}.ts`;
        const name = id === 'target' ? 'target' : 'run';
        const source = id === 'target'
          ? 'export function target() {}\n'
          : "import { target } from './target';\nexport function run() { target(); }\n";
        fs.writeFileSync(path.join(dir, filePath), source);
        directQueries.upsertFile({
          path: filePath, contentHash: id, language: 'typescript',
          size: source.length, modifiedAt: 0, indexedAt: 0, nodeCount: 1,
        });
        directQueries.insertNode({
          id, name, qualifiedName: `${filePath}::${name}`, filePath,
          kind: 'function', language: 'typescript',
          startLine: id === 'target' ? 1 : 2, endLine: id === 'target' ? 1 : 2,
          startColumn: 0, endColumn: 1, updatedAt: 0,
        });
      }
      directQueries.insertEdges(callers.map(source => ({ source, target: 'target', kind: 'calls' })));
      base.getDb().pragma('journal_mode = DELETE');
      initializeMasks(overlay.getDb());
      new QueryBuilder(overlay.getDb()).setMetadata('shared_differences', '0');
      attachBase(overlay.getDb(), basePath);

      const render = async (connection: DatabaseConnection, queries: QueryBuilder): Promise<string> => {
        const graph: CodeGraph = Reflect.construct(CodeGraph, [connection, queries, dir]);
        const result = await new ToolHandler(graph).execute('codegraph_node', { file: 'target.ts', limit: 20 });
        expect(result.isError).not.toBe(true);
        return result.content.map(c => c.text).join('\n');
      };
      const attached = await render(overlay, new QueryBuilder(overlay.getDb(), true));
      expect(attached.split('\n', 1)[0]).toBe(
        '**target.ts** — 2 lines, 1 symbol · used by 9 files: ' +
        'caller-a.ts, caller-b.ts, caller-c.ts, caller-d.ts, caller-e.ts, caller-f.ts, caller-g.ts, caller-h.ts, +1 more',
      );
      expect(await render(base, directQueries)).toBe(attached);
    } finally {
      overlay.close();
      base.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('graph stats describe one committed database state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-stats-snapshot-'));
  const database = path.join(dir, 'graph.db');
  const writer = DatabaseConnection.initialize(database);
  const reader = DatabaseConnection.open(database, { readOnly: true });
  try {
    writer.getDb().exec(`
      INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
        VALUES ('core.go', 'hash', 'go', 20, 0, 0);
      INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line,
        end_line, start_column, end_column, updated_at)
        VALUES ('core', 'function', 'core', 'core', 'core.go', 'go', 1, 1, 0, 1, 0);
      INSERT INTO edges (source, target, kind) VALUES ('core', 'core', 'calls');
    `);
    const db = reader.getDb();
    const prepare = db.prepare.bind(db);
    let cleared = false;
    db.prepare = (sql: string) => {
      const stmt = prepare(sql);
      return { ...stmt, all: (...params: unknown[]) => {
        const rows = stmt.all(...params);
        if (!cleared) {
          writer.getDb().exec('BEGIN; DELETE FROM edges; DELETE FROM nodes; DELETE FROM files; COMMIT;');
          cleared = true;
        }
        return rows;
      } };
    };
    const queries = new QueryBuilder(db);
    try {
      expect(queries.getStats()).toMatchObject({
        nodeCount: 1, edgeCount: 1, fileCount: 1, nodesByKind: { function: 1 },
        edgesByKind: { calls: 1 }, filesByLanguage: { go: 1 },
      });
    } finally { db.prepare = prepare; }
    expect(cleared).toBe(true);
    expect(queries.getStats()).toMatchObject({ nodeCount: 0, edgeCount: 0, fileCount: 0 });
  } finally {
    reader.close();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([false, true])('shared explore ranking and stats apply masks (sealed file counts: %s)', (sealedCounts) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-dominant-'));
  const basePath = path.join(dir, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
  try {
    const insertNode = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
      start_column, end_column, updated_at) VALUES (?, 'function', ?, ?, ?, 'go', 1, 1, 0, 1, 0)`;
    const insertFile = `INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
      VALUES (?, 'hash', ?, 20, 0, 0)`;
    const donor = base.getDb();
    donor.prepare(insertFile).run('core.go', 'go');
    donor.prepare(insertFile).run('runner.go', 'go');
    donor.prepare(insertFile).run('removed.py', 'python');
    for (const [id, file] of [
      ['core', 'core.go'], ['base-helper', 'core.go'], ['old-helper', 'core.go'], ['runner', 'runner.go'],
    ] as const) {
      donor.prepare(insertNode).run(id, id, id, file);
    }
    donor.exec(`
      INSERT INTO edges(source, target, kind, line)
        SELECT 'core', 'base-helper', 'calls', value FROM json_each('[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22]');
      INSERT INTO edges(source, target, kind, line) VALUES
        ('core', 'old-helper', 'calls', 25), ('old-helper', 'core', 'references', 26),
        ('base-helper', 'old-helper', 'calls', 21),
        ('runner', 'runner', 'calls', 1), ('runner', 'runner', 'calls', 2),
        ('runner', 'core', 'calls', 3);
    `);
    if (sealedCounts) {
      donor.exec(`CREATE TABLE shared_file_edge_totals (file_path TEXT PRIMARY KEY, edge_count INTEGER NOT NULL)
        WITHOUT ROWID;
        INSERT INTO shared_file_edge_totals ${DOMINANT_FILE_SQL}`);
    }
    donor.pragma('journal_mode = DELETE');

    const db = overlay.getDb();
    initializeMasks(db);
    new QueryBuilder(db).setMetadata('shared_differences', '3');
    db.prepare(insertFile).run('extra.ts', 'typescript');
    db.prepare(insertNode).run('new-helper', 'new-helper', 'new-helper', 'core.go');
    attachBase(db, basePath);
    db.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO main.mask_node VALUES ('old-helper');
      INSERT INTO main.mask_path VALUES ('removed.py');
      INSERT INTO main.mask_edge SELECT id FROM base.edges WHERE source = 'core' AND line IN (22, 25);
      INSERT INTO main.edges(source, target, kind, line) VALUES
        ('new-helper', 'core', 'calls', 27), ('core', 'new-helper', 'calls', 28);`);
    const queries = new QueryBuilder(db, true);
    expect(queries.getIncomingEdges('core').map(edge => edge.source).sort()).toEqual(['new-helper', 'runner']);
    expect(queries.getOutgoingEdges('core').filter(edge => (edge.line ?? 0) >= 22).map(edge => edge.target))
      .toEqual(['new-helper']);

    const prepare = db.prepare.bind(db);
    const plans: string[] = [];
    db.prepare = (sql: string) => {
      if (/COUNT\(\*\)/.test(sql)) plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return prepare(sql);
    };
    try {
      expect(queries.getDominantFile()).toEqual({ filePath: 'core.go', edgeCount: 23, nextEdgeCount: 2 });
      expect(plans.join('\n')).toMatch(/SEARCH n USING .+ \(id=\?\)/);
      expect(plans.join('\n')).toMatch(/SEARCH m USING .+ \(id=\?\)/);
      if (sealedCounts) {
        expect(plans.join('\n')).toMatch(/SCAN (?:base\.)?shared_file_edge_totals\b/);
        expect(plans.join('\n')).toMatch(/SEARCH e USING INTEGER PRIMARY KEY \(rowid=\?\)/);
        expect(plans.join('\n')).not.toMatch(/SCAN e\b/);
      }
      plans.length = 0;
      expect(queries.getStats()).toMatchObject({
        nodeCount: 4, edgeCount: 26, fileCount: 3, nodesByKind: { function: 4 },
        edgesByKind: { calls: 26 }, filesByLanguage: { go: 2, typescript: 1 },
      });
      expect(plans.join('\n')).toMatch(/SEARCH e USING (?:COVERING )?INDEX .+ \(source=\?\)/);
      expect(plans.join('\n')).toMatch(/SEARCH e USING (?:COVERING )?INDEX .+ \(target=\?\)/);
      expect(plans.join('\n')).not.toMatch(/(?:MATERIALIZE|CO-ROUTINE) (?:nodes|edges|files)\b|USING AUTOMATIC\b|SCAN e\b/);
    } finally {
      db.prepare = prepare;
    }
  } finally {
    overlay.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared ambient declaration checks seek incident edges without materializing graph views', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-ambient-'));
  const basePath = path.join(dir, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
  try {
    const insertNode = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line,
      end_line, start_column, end_column, updated_at) VALUES (?, ?, ?, ?, ?, 'typescript', 1, 1, 0, 1, 0)`;
    const donor = base.getDb();
    const basal = donor.prepare(insertNode);
    for (const [id, kind, file] of [
      ['ambient', 'interface', 'ambient.ts'], ['signature', 'method', 'ambient.ts'],
      ['masked', 'type_alias', 'masked.ts'], ['used', 'type_alias', 'used.ts'],
      ['exterior', 'type_alias', 'exterior.ts'], ['owner', 'interface', 'owner.ts'],
      ['unowned', 'method', 'owner.ts'], ['caller', 'function', 'caller.ts'],
      ['masked-source', 'function', 'masked-source.ts'], ['node-mask', 'type_alias', 'node-mask.ts'],
      ['behaviour', 'interface', 'behaviour.ts'],
    ] as const) basal.run(id, kind, id, id, file);
    donor.exec(`INSERT INTO edges(source, target, kind) VALUES
      ('ambient', 'signature', 'contains'), ('owner', 'unowned', 'contains'),
      ('caller', 'signature', 'calls'), ('caller', 'masked', 'references'),
      ('caller', 'used', 'references'), ('behaviour', 'behaviour', 'calls'),
      ('masked-source', 'node-mask', 'references')`);
    donor.pragma('journal_mode = DELETE');

    const db = overlay.getDb();
    initializeMasks(db);
    new QueryBuilder(db).setMetadata('shared_differences', '3');
    const local = db.prepare(insertNode);
    local.run('local-caller', 'function', 'local-caller', 'local-caller', 'local-caller.ts');
    local.run('local-owner', 'interface', 'local-owner', 'local-owner', 'local.ts');
    local.run('local-signature', 'property', 'local-signature', 'local-signature', 'local.ts');
    attachBase(db, basePath);
    db.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO main.mask_node VALUES ('masked-source');
      INSERT INTO main.mask_edge SELECT id FROM base.edges WHERE target IN ('masked', 'unowned');
      INSERT INTO main.edges(source, target, kind) VALUES
        ('local-owner', 'local-signature', 'contains'), ('local-caller', 'exterior', 'references'),
        ('caller', 'local-signature', 'references');`);

    const plans: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      return { ...statement, all: (...params: unknown[]) => {
        plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail));
        return statement.all(...params);
      } };
    };
    try {
      const queries = new QueryBuilder(db, true);
      expect([...queries.getAmbientDeclarationPathsAmong([
        'ambient.ts', 'masked.ts', 'used.ts', 'exterior.ts', 'owner.ts', 'behaviour.ts', 'local.ts', 'node-mask.ts', 'missing.ts',
      ])].sort()).toEqual(['ambient.ts', 'local.ts', 'masked.ts', 'node-mask.ts']);
      expect(plans.join('\n')).toMatch(/SEARCH .+idx_edges_target_kind/);
      expect(plans.join('\n')).toMatch(/SEARCH .+idx_edges_(?:source_kind|identity)/);
      expect(plans.join('\n')).not.toMatch(/MATERIALIZE (?:ce|e|n|owner|s|t|edges|nodes)\b|USING AUTOMATIC\b|SCAN (?:e|s|main\.edges)\b/);
    } finally { db.prepare = prepare; }
  } finally {
    overlay.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared segment vocabulary seeks visible definitions on each physical shard', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-vocab-'));
  const basePath = path.join(dir, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
  try {
    const donor = base.getDb();
    donor.exec(`
      INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line,
        end_line, start_column, end_column, updated_at) VALUES
        ('base', 'function', 'baseThing', 'baseThing', 'base.ts', 'typescript', 1, 1, 0, 1, 0),
        ('gone', 'function', 'goneThing', 'goneThing', 'gone.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO name_segment_vocab VALUES
        ('thing', 'baseThing'), ('base', 'baseThing'), ('thing', 'goneThing'), ('base', 'goneThing');
    `);
    donor.pragma('journal_mode = DELETE');

    const db = overlay.getDb();
    initializeMasks(db);
    new QueryBuilder(db).setMetadata('shared_differences', '1');
    db.exec(`
      INSERT INTO main.nodes (id, kind, name, qualified_name, file_path, language, start_line,
        end_line, start_column, end_column, updated_at) VALUES
        ('local', 'function', 'localThing', 'localThing', 'local.ts', 'typescript', 1, 1, 0, 1, 0),
        ('file', 'file', 'goneThing', 'goneThing', 'file.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO main.name_segment_vocab VALUES
        ('thing', 'localThing'), ('local', 'localThing'), ('thing', 'baseThing');
      INSERT INTO main.mask_node VALUES ('gone');
    `);
    attachBase(db, basePath);
    const queries = new QueryBuilder(db, true);
    const prepare = db.prepare.bind(db);
    const plans: string[] = [];
    db.prepare = (sql: string) => {
      const stmt = prepare(sql);
      return { ...stmt, all: (...params: unknown[]) => {
        plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail));
        return stmt.all(...params);
      } };
    };
    try {
      const variants = [{ segment: 'thing', word: 'thing' }, { segment: 'base', word: 'place' }, { segment: 'local', word: 'place' }];
      expect(queries.getSegmentCoOccurrence(variants, 2, 10)).toEqual([
        { name: 'baseThing', matches: 2 }, { name: 'localThing', matches: 2 },
      ]);
      expect(queries.getSegmentNameCounts(['thing'])).toEqual(new Map([['thing', 2]]));
      expect(queries.getNamesForSegment('thing', 10)).toEqual(['baseThing', 'localThing']);
      expect(plans.filter(row => /SEARCH .+idx_nodes_name \(name=\?\)/.test(row))).toHaveLength(6);
      expect(plans.join('\n')).not.toMatch(/CO-ROUTINE nodes\b|MATERIALIZE nodes\b|USING AUTOMATIC\b/);
    } finally { db.prepare = prepare; }
  } finally {
    overlay.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
