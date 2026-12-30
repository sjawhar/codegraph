import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import type { Edge } from '../src/types';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import type { BundleReferenceRanks } from '../src/shared/replay-bundle-coordinates';
import { prerequisiteBatchCrossings } from '../src/shared/replay-hierarchy-cut-ranges';
import { planHierarchyVisibility, sealBaseHierarchyVisibility } from '../src/shared/replay-hierarchy-visibility';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import {
  DEPENDENCY_POSTINGS, HIERARCHY_LOOKUP_SEPARATOR, ResolutionDependencyCapture, hierarchyLookupKey,
} from '../src/shared/resolution-dependencies';

const anchor: Edge = { source: 'Boundary', target: 'Parent', kind: 'extends', line: 3, column: 0 };

function fixture(run: (db: SqliteDatabase, contribution: string) => void): void {
  const { db } = createDatabase(':memory:');
  try {
    db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      INSERT INTO nodes VALUES ('Boundary', 'Boundary', 'php', 'class'), ('Parent', 'Parent', 'php', 'class');
      CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, line INTEGER, col INTEGER);
      INSERT INTO edges VALUES (1, 'Boundary', 'Parent', 'extends', 3, 0);
      CREATE TABLE resolution_edge_admission (phase TEXT, batch INTEGER, attempt INTEGER, raw_id INTEGER,
        outcome TEXT, edge_id INTEGER, uses_final_edge INTEGER);
      CREATE INDEX resolution_admission_edge ON resolution_edge_admission(edge_id) WHERE uses_final_edge = 1;
      CREATE INDEX resolution_admission_rank ON resolution_edge_admission(phase, batch, attempt);
      INSERT INTO resolution_edge_admission VALUES ('prerequisite', 0, 0, 5000, 'inserted', 1, 1),
        ('prerequisite', 2, 0, 10001, 'duplicate', 1, 1);
      CREATE TABLE resolution_edge_exceptions (phase TEXT, batch INTEGER, attempt INTEGER, source TEXT, target TEXT,
        kind TEXT, line INTEGER, col INTEGER);
      CREATE TABLE raw_unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT);
      INSERT INTO raw_unresolved_refs VALUES (5000, 'anchor.php'), (5001, 'reader.php'), (5002, 'other.php'),
        (5003, 'miss.php'), (5004, 'old-overlay.php'), (10001, 'contender.php'), (10002, 'later-reader.php');
      CREATE TABLE resolution_reference_producers (raw_id INTEGER PRIMARY KEY, phase TEXT, batch INTEGER);
      INSERT INTO resolution_reference_producers VALUES (5000, 'prerequisite', 0), (5001, 'prerequisite', 1),
        (5002, 'dependent', 3), (5003, 'prerequisite', 1), (5004, 'prerequisite', 1),
        (10001, 'prerequisite', 2), (10002, 'prerequisite', 3);`);
    const capture = new ResolutionDependencyCapture(db);
    const memo = {};
    for (const [id, key, empty] of [[5001, 'Boundary', false], [5002, 'Boundary', false], [5003, 'Other', true],
      [5004, 'Boundary', false], [10002, 'Boundary', false]] as const) {
      capture.begin(id, key);
      if (key === 'Other') capture.captureMemo(memo, key, () => capture.readHierarchy('supertype', key, empty));
      else capture.readHierarchy('supertype', key, empty);
      capture.end(true);
    }
    capture.begin(5002, 'Other', true);
    capture.replayMemo(memo, 'Other');
    capture.end(true);
    capture.flush();
    expect(db.prepare(`SELECT empty FROM ${DEPENDENCY_POSTINGS}
      WHERE kind = 'hierarchy-visibility' AND key = ? AND producer = 5002`)
      .get(`${hierarchyLookupKey('supertype', 'Other')}${HIERARCHY_LOOKUP_SEPARATOR}d`)).toEqual({ empty: 1 });
    sealBaseHierarchyVisibility(db);
    capture.seal();
    const lookup = `${hierarchyLookupKey('supertype', 'Boundary')}${HIERARCHY_LOOKUP_SEPARATOR}c`;
    const contenders = db.prepare(`SELECT key, producer FROM ${DEPENDENCY_POSTINGS}
      WHERE kind = 'hierarchy-visibility' AND key >= ? AND key < ? ORDER BY key`)
      .all(lookup, `${lookup.slice(0, -1)}d`);
    const contribution = `${lookup}[5000,"Boundary","Parent","extends",3,0]`;
    expect(contenders).toEqual([
      { key: `${lookup}[10001,"Boundary","Parent","extends",3,0]`, producer: 0 },
      { key: contribution, producer: 0 },
    ]);
    db.exec(`ATTACH DATABASE ':memory:' AS base;
      ATTACH DATABASE ':memory:' AS prior_overlay;
      CREATE TABLE base.${DEPENDENCY_POSTINGS} (kind TEXT, key TEXT, producer INTEGER, empty INTEGER,
        PRIMARY KEY (kind, key, producer)) WITHOUT ROWID;
      CREATE INDEX base.resolution_dependency_by_producer ON ${DEPENDENCY_POSTINGS}(producer, kind, key);
      INSERT INTO base.${DEPENDENCY_POSTINGS} SELECT * FROM main.${DEPENDENCY_POSTINGS};
      CREATE TABLE base.raw_unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT);
      INSERT INTO base.raw_unresolved_refs SELECT * FROM main.raw_unresolved_refs;
      CREATE TABLE base.nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      INSERT INTO base.nodes SELECT * FROM main.nodes;
      CREATE TABLE base.edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, line INTEGER, col INTEGER);
      INSERT INTO base.edges SELECT * FROM main.edges;
      CREATE TABLE base.resolution_edge_admission AS SELECT * FROM main.resolution_edge_admission;
      CREATE INDEX base.resolution_admission_reference ON resolution_edge_admission(raw_id, phase, batch, attempt);
      CREATE TABLE base.resolution_edge_exceptions AS SELECT * FROM main.resolution_edge_exceptions;
      CREATE TABLE base.resolution_reference_producers (raw_id INTEGER PRIMARY KEY, phase TEXT, batch INTEGER);
      INSERT INTO base.resolution_reference_producers SELECT * FROM main.resolution_reference_producers;
      CREATE TABLE prior_overlay.${DEPENDENCY_POSTINGS} (kind TEXT, key TEXT, producer INTEGER, empty INTEGER,
        PRIMARY KEY (kind, key, producer)) WITHOUT ROWID;
      CREATE INDEX prior_overlay.resolution_dependency_by_producer ON ${DEPENDENCY_POSTINGS}(producer, kind, key);
      CREATE TABLE prior_overlay.raw_unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT);
      CREATE TABLE prior_overlay.resolution_reference_producers (raw_id INTEGER PRIMARY KEY, phase TEXT, batch INTEGER);
      CREATE TABLE prior_overlay.resolution_edge_attempts (raw_id INTEGER, phase TEXT, source TEXT, target TEXT,
        kind TEXT, line INTEGER, col INTEGER);
      CREATE INDEX prior_overlay.resolution_attempts_producer ON resolution_edge_attempts(raw_id, phase);
      CREATE TABLE prior_overlay.nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      CREATE TABLE prior_overlay.mask_node (node_id TEXT PRIMARY KEY);
      CREATE TABLE prior_overlay.mask_path (path TEXT PRIMARY KEY);
      DELETE FROM main.${DEPENDENCY_POSTINGS};`);
    run(db, contribution);
  } finally { db.close(); }
}

function ranks(batches: Readonly<Record<number, number>>): BundleReferenceRanks {
  return {
    totals: { raw: 10003, prerequisite: 10002, dependent: 1 },
    coordinate(id) {
      const batch = batches[id];
      if (batch === undefined) throw new Error(`Reference ${id} is not live`);
      const phase = id === 5002 ? 'dependent' : 'prerequisite';
      return { phase, coordinate: { batch, phaseOrdinal: id - 1, phaseTotal: 10002, rawOrdinal: id } };
    },
  };
}

const retained = { 5000: 0, 5001: 1, 5002: 4, 5003: 1, 5004: 1, 10001: 2, 10002: 3 };

test.each([
  { name: 'an insertion', start: 4, end: 19, delta: 2,
    expected: [{ start: 4, end: 5 }, { start: 8, end: 10 }, { start: 13, end: 15 }, { start: 18, end: 19 }] },
  { name: 'a deletion', start: 3, end: 16, delta: -2,
    expected: [{ start: 5, end: 7 }, { start: 10, end: 12 }, { start: 15, end: 16 }] },
  { name: 'a complete batch shift', start: 2, end: 12, delta: 5, expected: [{ start: 2, end: 12 }] },
  { name: 'an unchanged span', start: 2, end: 12, delta: 0, expected: [] },
])('enumerates only prerequisite batch crossings after $name', ({ start, end, delta, expected }) => {
  expect([...prerequisiteBatchCrossings(start, end, delta, 5)]).toEqual(expected);
});

test('a rank shift hides the first inheritance contender from the reader in its own fresh batch', () => {
  fixture((db, contribution) => {
    const options = { ranks: ranks({ ...retained, 5000: 1 }), withdrawn: new Set<number>(),
      prerequisiteCutRanges: [{ firstRawId: 5000, lastRawId: 5000 }] };
    db.prepare(`DELETE FROM base.${DEPENDENCY_POSTINGS} WHERE kind = 'hierarchy-visibility' AND key = ? AND producer = 0`)
      .run(contribution);
    expect([...planHierarchyVisibility(db, options).select()]).toEqual([]);
    db.prepare(`INSERT INTO base.${DEPENDENCY_POSTINGS} VALUES ('hierarchy-visibility', ?, 0, 0)`).run(contribution);
    const plan = planHierarchyVisibility(db, options);
    expect([...plan.select()].sort((a, b) => a - b)).toEqual([5001, 5004]);
    expect(plan.work).toMatchObject({ cutRanges: 1, cutAttemptRows: 1, directPostingRows: 0 });
  });
});

test('a prerequisite reader crosses the batch cut while its inheritance contender stays put', () => {
  fixture(db => {
    const plan = planHierarchyVisibility(db, { ranks: ranks({ ...retained, 5001: 0 }),
      withdrawn: new Set(), prerequisiteCutRanges: [{ firstRawId: 5001, lastRawId: 5001 }] });
    expect([...plan.select()]).toEqual([5001]);
    // The moving reader's posting and its two contenders are sufficient.
    expect(plan.work).toMatchObject({ cutRanges: 1, cutPostingRows: 3, cutAttemptRows: 0,
      cutLookupSeeks: 1, directPostingRows: 0 });
  });
});

test('withdrawing a winner reveals the retained contender only after its later batch', () => {
  fixture(db => {
    const plan = planHierarchyVisibility(db, { ranks: ranks(retained), withdrawn: new Set([5000]), prerequisiteCutRanges: [] });
    expect([...plan.select()].sort((a, b) => a - b)).toEqual([5001, 5004]);
    expect(plan.work.cutPostingRows).toBe(0);
    expect(plan.work.directPostingRows).toBeGreaterThan(0);
  });
});

test('a reevaluated prerequisite with no attempts withdraws its contribution before later windows', () => {
  fixture(db => {
    const plan = planHierarchyVisibility(db, { ranks: ranks(retained), withdrawn: new Set(), prerequisiteCutRanges: [] });
    expect([...plan.select()]).toEqual([]);
    expect(plan.work).toMatchObject({ cutPostingRows: 0, directPostingRows: 0 });
    const affected = plan.afterBatch('prerequisite', 0, [{ producer: 5000, edges: [] }]);
    expect([...affected].sort((a, b) => a - b)).toEqual([5001, 5004]);
    expect(plan.work.cutPostingRows).toBe(0);
  });
});

test('an overlay replacement masks stale base and overlay posts while a new edge reaches a future miss', () => {
  fixture((db, contribution) => {
    db.exec(`INSERT INTO prior_overlay.mask_path VALUES ('old-overlay.php');
      INSERT INTO prior_overlay.raw_unresolved_refs VALUES (12000, 'old-overlay.php');
      INSERT INTO prior_overlay.resolution_reference_producers VALUES (5000, 'prerequisite', 0), (12000, 'prerequisite', 0);
      INSERT INTO prior_overlay.resolution_edge_attempts VALUES (12000, 'prerequisite', 'Boundary', 'Parent', 'extends', 3, 0);
      INSERT INTO prior_overlay.${DEPENDENCY_POSTINGS}
        SELECT kind, key, 13000, empty FROM base.${DEPENDENCY_POSTINGS} WHERE producer = 5004;`);
    const replaced = contribution.replace('c[5000,', 'c[12000,');
    const stale = contribution.replace('c[5000,', 'c[13000,');
    const post = db.prepare(`INSERT INTO prior_overlay.${DEPENDENCY_POSTINGS} VALUES ('hierarchy-visibility', ?, 0, 0)`);
    post.run(replaced);
    post.run(stale);
    db.exec("INSERT INTO nodes VALUES ('Other', 'Other', 'php', 'class')");
    const predecessor = ranks({ ...retained, 12000: 0 });
    const plan = planHierarchyVisibility(db, { predecessor, ranks: ranks({ ...retained, 12001: 0 }),
      withdrawn: new Set([12000]), prerequisiteCutRanges: [] });
    expect([...plan.select()]).toEqual([5001]);
    expect([...plan.retiredContributionKeys]).toEqual([replaced]);
    const added = plan.afterBatch('prerequisite', 0, [{ producer: 12001, edges: [anchor, { ...anchor, source: 'Other' }] }]);
    expect([...added].sort((a, b) => a - b)).toEqual([5002, 5003]);
    expect(plan.work.cutPostingRows).toBe(0);
  });
});

const phpReader = 'z-reader.php';
const readerName = 'ci:route:|boundary/inherited:inherited';
const shift = '01-shift.php';
const prefix = '<?php\n// Earlier references move the prerequisite batch cut.\n';

function boundaryReader(db: SqliteDatabase) {
  const links = db.prepare(`SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata, n.file_path AS targetFile
    FROM edges e JOIN nodes n ON n.id = e.target
    WHERE e.source = ? AND e.kind = 'imports' ORDER BY e.kind, e.target, e.line, e.col`).all(`file:${phpReader}`);
  const failures = db.prepare(`SELECT from_node_id, reference_name, reference_kind, line, col, status FROM unresolved_refs
    WHERE file_path = ? AND reference_name = ? AND reference_kind = 'imports'`).all(phpReader, readerName);
  return { links, failures };
}

function reopenedReader(checkout: SharedCheckout, generation: string, padding?: number) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  try {
    expect(status).toMatchObject({ state: 'ready', generation });
    if (!connection) throw new Error('Missing shared index for the CodeIgniter reader');
    const db = connection.getDb();
    if (padding !== undefined) {
      const contributions = db.prepare(`SELECT producer FROM main.${DEPENDENCY_POSTINGS}
        WHERE kind = 'hierarchy-visibility' AND key >= ? AND key < ?`);
      for (const [index, name] of ['Earlier0', 'Earlier1'].entries()) {
        const lookup = hierarchyLookupKey('supertype-name', name, 'php') + HIERARCHY_LOOKUP_SEPARATOR;
        expect(contributions.all(`${lookup}c`, `${lookup}d`)).toEqual(index < padding ? [{ producer: 0 }] : []);
      }
    }
    return boundaryReader(db);
  } finally { connection?.close(); }
}

function checkpointReaders(directory: string) {
  return ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'].map(filename => {
    const { db } = createDatabase(path.join(directory, filename), { readOnly: true });
    try { return boundaryReader(db); } finally { db.close(); }
  });
}

function omitBoundaryContribution(filename: string): () => void {
  const mode = fs.statSync(filename).mode & 0o777;
  function write<T>(mutate: (db: SqliteDatabase) => T): T {
    fs.chmodSync(filename, mode | 0o200);
    try {
      const { db } = createDatabase(filename);
      try {
        return db.transaction(() => {
          const result = mutate(db);
          // The negative control deliberately simulates a faulty producer that
          // emitted and sealed a posting set missing one real contribution.
          db.exec('INSERT OR IGNORE INTO resolution_dependency_seal VALUES (1)');
          return result;
        })();
      } finally { db.close(); }
    } finally { fs.chmodSync(filename, mode); }
  }
  const missing = write(db => {
    const owner = db.prepare(`SELECT id FROM nodes
      WHERE file_path = 'application/controllers/Boundary.php' AND name = 'Boundary' AND kind = 'class'`).get();
    expect(owner?.id).toBeTypeOf('string');
    const start = `${hierarchyLookupKey('supertype', owner.id)}${HIERARCHY_LOOKUP_SEPARATOR}c`;
    const rows = db.prepare(`SELECT kind, key, producer, empty FROM ${DEPENDENCY_POSTINGS}
      WHERE kind = 'hierarchy-visibility' AND key >= ? AND key < ?`).all(start, `${start.slice(0, -1)}d`);
    expect(rows).toHaveLength(1);
    const [post] = rows;
    expect(post.producer).toBe(0);
    expect(db.prepare(`DELETE FROM ${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ? AND producer = ?`)
      .run(post.kind, post.key, post.producer).changes).toBe(1);
    return post;
  });
  return () => write(db => {
    expect(db.prepare(`INSERT INTO ${DEPENDENCY_POSTINGS} VALUES (?, ?, ?, ?)`)
      .run(missing.kind, missing.key, missing.producer, missing.empty).changes).toBe(1);
  });
}

test.runIf(process.platform === 'linux')('replays the untouched CodeIgniter reader at the 5,000-reference cut', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-hierarchy-boundary-'));
  const repo = 'github.com/example/r9-visibility-boundary';
  const root = path.join(directory, 'checkout');
  const negative = path.join(directory, 'negative');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const redPhases = path.join(directory, 'red-phases');
  const restoredPhases = path.join(directory, 'restored-phases');
  const write = (checkout: string, file: string, body: string) => {
    const filename = path.join(checkout, file);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, body);
  };
  const shiftSource = (count: number) => prefix +
    Array.from({ length: count }, (_, i) => `class Earlier${i} extends VisibilityPadBase {}\n`).join('');
  const resolved = { links: [{
    source: 'file:z-reader.php', target: 'class:d63a23f7aa0d29cef7457d93cbdeb659', kind: 'imports', line: 2, col: 0,
    provenance: null, metadata: JSON.stringify({ framework: 'codeigniter', confidence: 0.9, resolvedBy: 'framework', refName: readerName }),
    targetFile: 'application/controllers/Boundary.php',
  }], failures: [] };
  const failed = { links: [], failures: [{
    from_node_id: 'file:z-reader.php', reference_name: readerName, reference_kind: 'imports', line: 2, col: 0, status: 'failed',
  }] };
  const runs: replay.OverlayReplay[] = [];
  const actualReplay = replay.replayOverlay;
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await actualReplay(options);
    runs.push(result);
    return result;
  });
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(redPhases);
    fs.mkdirSync(restoredPhases);
    write(config, 'codegraph/shared.json', JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    // A qualified extends reference settles without the generic framework
    // contact, so ordinary selection cannot regenerate the omitted contender.
    write(root, 'application/controllers/Boundary.php', '<?php\nclass Boundary extends \\VisibilityParent {}\n');
    write(root, 'zz-VisibilityParent.php', '<?php\nclass VisibilityParent {\n  public function inherited() { return 1; }\n}\nclass VisibilityPadBase {}\n');
    write(root, 'application/config/routes.php', "<?php\n$route['default_controller'] = 'boundary/inherited';\n");
    write(root, phpReader, `<?php\ninclude '${readerName}';\n`);
    write(root, shift, shiftSource(0));
    for (let start = 0; start < 4998; start += 200) {
      const count = Math.min(200, 4998 - start);
      const pads = Array.from({ length: count }, (_, i) => `class VisibilityPad${start + i} extends VisibilityPadBase {}`);
      write(root, `00-pads-${String(start).padStart(4, '0')}.php`, `<?php\n${pads.join('\n')}\n`);
    }
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(root, ['clone', '-q', '--no-hardlinks', root, negative]);
    git(negative, ['remote', 'set-url', 'origin', `https://${repo}.git`]);
    const checkout = sharedCheckout(root);
    const redCheckout = sharedCheckout(negative);
    if (!checkout || !redCheckout) throw new Error('Missing public CodeIgniter fixture configuration');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    expect(await initShared(redCheckout)).toBe(generation);
    expect(reopenedReader(checkout, generation)).toEqual(resolved);
    const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    const { db: proof } = createDatabase(base, { readOnly: true });
    const controlContacts = new Map<number, { path: string; addresses: Set<string> }>();
    try {
      const find = proof.prepare(`SELECT id FROM raw_unresolved_refs WHERE file_path = ? AND reference_kind = ?`);
      const posts = proof.prepare(`SELECT kind, key FROM ${DEPENDENCY_POSTINGS} WHERE producer = ?`);
      for (const [file, kind] of [[phpReader, 'imports'], ['application/controllers/Boundary.php', 'extends']]) {
        const occurrences = find.all(file, kind);
        expect(occurrences).toHaveLength(1);
        const { id } = occurrences[0]!;
        const rows = posts.all(id);
        if (file === phpReader) expect(rows.some(row => row.kind === 'hierarchy-visibility')).toBe(true);
        controlContacts.set(id, { path: file, addresses: new Set(rows.map(({ kind, key }) => JSON.stringify([kind, key]))) });
      }
    } finally { proof.close(); }
    const sync = async (target: SharedCheckout, padding: number, isolateCut = false) => {
      runs.length = 0;
      expect(await syncShared(target)).toBe(generation);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.replayWork.dependencyExecution).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(runs[0]?.publication?.kind).toBe('patched');
      if (isolateCut) {
        const selection = runs[0]?.replayWork.dependencySelection;
        expect(selection).toBeDefined();
        // Reselecting either side independently can repair the omitted posting.
        for (const [id, { path, addresses }] of controlContacts) {
          const contacts = selection!.changedLookups.filter(address => addresses.has(JSON.stringify(address)));
          expect(selection!.producers.includes(id), `Ordinary selection for ${path} via ${JSON.stringify(contacts)}`).toBe(false);
        }
      }
      return reopenedReader(target, generation, padding);
    };

    write(negative, shift, shiftSource(1));
    const restore = omitBoundaryContribution(base);
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', redPhases);
    try {
      expect(await sync(redCheckout, 1, true)).toEqual(resolved);
    } finally {
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
      restore();
    }

    write(root, shift, shiftSource(1));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', restoredPhases);
    try { expect(await sync(checkout, 1, true)).toEqual(failed); }
    finally { vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined); }
    const red = checkpointReaders(redPhases);
    const restored = checkpointReaders(restoredPhases);
    expect(red.slice(0, 2)).toEqual(restored.slice(0, 2));
    expect(red[2]).toEqual(resolved);
    expect(restored[2]).toEqual(failed);
    expect(red[3]).toEqual(resolved);
    expect(restored[3]).toEqual(failed);
    write(root, shift, shiftSource(2));
    expect(await sync(checkout, 2)).toEqual(resolved);
    write(root, shift, shiftSource(1));
    expect(await sync(checkout, 1)).toEqual(failed);
    fs.unlinkSync(path.join(root, shift));
    expect(await sync(checkout, 0)).toEqual(resolved);
    expect(fs.readFileSync(path.join(root, phpReader), 'utf8')).toBe(`<?php\ninclude '${readerName}';\n`);
  } finally {
    observe.mockRestore();
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
