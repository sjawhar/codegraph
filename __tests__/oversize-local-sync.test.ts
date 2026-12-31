/**
 * A local `CodeGraph.sync` of a Go file over the 4 MiB source limit (INFRA-6812,
 * R9 repair plan 2.4). The index keeps only such a file's size, but Go's
 * resolver reads its text to tell whether a type of its package declares a
 * method (`goUnreadFileDeclares`), so a call on that type, from any file,
 * resolves by those bytes. A sync must leave what a fresh index of the same
 * tree holds: a same-size rewrite is a change, and a change to such a file
 * re-resolves the calls it can move.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';

interface Rows {
  edges: string[];
  refs: string[];
  files: string[];
}

const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;
// Every stored column but the two clock readings.
const FILES = `SELECT path, content_hash, language, size, node_count, errors FROM files ORDER BY path`;

function readRows(root: string): Rows {
  const db = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try {
    const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
    return { edges: rows(EDGES), refs: rows(REFS), files: rows(FILES) };
  } finally {
    db.close();
  }
}

/** Write each file, or remove it where its text is null. */
function writeTree(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

async function indexFresh(root: string): Promise<Rows> {
  const graph = await CodeGraph.init(root);
  try {
    expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
  } finally {
    graph.close();
  }
  return readRows(root);
}

// Comment lines of 80 bytes: 55,000 of them are 4,400,000 bytes, over the limit.
const pad = (lines: number) => `// ${'x'.repeat(76)}\n`.repeat(lines);
const OVER = 55_000;
const big = (head: string, lines = OVER) => `${head}\n${pad(lines)}`;

// Big embeds Other, so `new(Big).Run()` reaches Other's Run unless a file of
// the package that the index cannot read declares Big's own Run.
const goCallers = {
  'go.mod': 'module example.com/m\n\ngo 1.22\n',
  'p/b_first.go': 'package p\n\nfunc first() {\n\tnew(Big).Run()\n}\n',
  'p/c_second.go': 'package p\n\nfunc second() {\n\tnew(Big).Run()\n}\n',
  'p/d_big.go': 'package p\n\ntype Big struct {\n\tOther\n}\n',
  'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() {}\n',
};
const RUN = big('package p\n\nfunc (Big) Run() {}');
const RUX = big('package p\n\nfunc (Big) Rux() {}');
const RUNX = big('package p\n\nfunc (Big) Runx() {}');

const changes: Array<[name: string, before: Record<string, string>, change: Record<string, string | null>]> = [
  ['a same-size rewrite', { ...goCallers, 'p/e_huge.go': RUN }, { 'p/e_huge.go': RUX }],
  ['a same-size rewrite back', { ...goCallers, 'p/e_huge.go': RUX }, { 'p/e_huge.go': RUN }],
  ['an added file over the limit', goCallers, { 'p/e_huge.go': RUN }],
  ['a rewrite to another size', { ...goCallers, 'p/e_huge.go': RUN }, { 'p/e_huge.go': RUNX }],
  ['a removed file over the limit', { ...goCallers, 'p/e_huge.go': RUN }, { 'p/e_huge.go': null }],
];

describe('a local sync of a Go file over the source limit', () => {
  test('the fixtures are over the limit', () => {
    expect(Buffer.byteLength(RUN)).toBeGreaterThan(MAX_SOURCE_FILE_SIZE_BYTES);
    expect(Buffer.byteLength(RUX)).toBe(Buffer.byteLength(RUN));
    expect(changes).toHaveLength(5);
  });

  for (const [name, before, change] of changes) {
    test(`local oversize: ${name}`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-oversize-local-'));
      try {
        const root = path.join(directory, 'checkout');
        writeTree(root, before);
        const parent = await indexFresh(root);

        writeTree(root, change);
        // A later mtime, as an editor's write leaves, so the stat pre-filter lets the file through.
        const later = new Date(Date.now() + 60_000);
        for (const [file, text] of Object.entries(change)) {
          if (text !== null) fs.utimesSync(path.join(root, file), later, later);
        }
        const graph = await CodeGraph.open(root);
        try {
          await graph.sync();
        } finally {
          graph.close();
        }
        const synced = readRows(root);

        const oracle = path.join(directory, 'oracle');
        writeTree(oracle, before);
        writeTree(oracle, change);
        const target = await indexFresh(oracle);
        expect(target.edges, 'the unread bytes reach a fresh graph').not.toEqual(parent.edges);
        expect(synced.files, 'synced files against a fresh index of the target').toEqual(target.files);
        expect(synced.edges, 'synced edges against a fresh index of the target').toEqual(target.edges);
        expect(synced.refs, 'synced references against a fresh index of the target').toEqual(target.refs);
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
