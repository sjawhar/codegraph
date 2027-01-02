/**
 * A keyed sync publishes every project_metadata key a fresh index writes
 * (INFRA-6812 t2b, c-r2 parity; L9Meta).
 *
 * The rows check (`scripts/shared-graph/rows.mjs`, compareReaderAnswers)
 * requires every key a fresh index writes to read the same through the
 * published reader. A keyed overlay keeps its predecessor's metadata and
 * replaces what its own replay stamps (replay-dependency-publication.ts).
 * The codegraph-tree tester at P1 19062e62 (Job UID 4a3e411a) and at c34
 * a7e4bea1 (UID bca84186) read `js_workspace_manifests` as "" at both keyed
 * steps (delete-staged, edit-md), where a fresh index reads the manifest
 * stamp: the keyed route stamps the key with the git evidence of an
 * extraction, and an edit that extracts no file had none.
 *
 * The fixture holds more folders than the manifest walk needs before it
 * stamps anything (MANIFEST_STAMP_MIN_FOLDERS, workspace-packages.ts), so a
 * fresh index writes a stamp, not "". Each cell is one or two syncs; the
 * last is the keyed route the sync chooses, asserted keyed.
 *
 * `parameter_flows` (L9Meta2): a fresh index writes it when its Ruby
 * parameter-flow pass moves or drops a call, and writes no row otherwise. The
 * fixture's `lib/guess.rb` holds the guess the flow moves `table.column` off
 * (parameter-flow.test.ts), so a fresh index of it writes '1'. A keyed sync
 * from the clean overlay published no row, and a keyed sync cannot carry the
 * predecessor's row across an edit that ends the flow. The flow-key case
 * compares `parameter_flows` and every `parameter_flow_record_<language>` in
 * both directions: a key a fresh index does not write must be absent.
 *
 * `module_config_snapshot` (L9Meta2): a fresh index records every config its
 * resolution read. The codegraph-tree tester at P1c 18c17264 (Job UID
 * 1e205df4) read five fewer entries at both keyed steps (a nested go.mod, the
 * root package.json, three folders' tsconfig.json): the keyed stage stamped
 * only what its own producers read. The fixture's svc/go.mod and
 * web/tsconfig.json are read only by resolving their folders.
 */
import * as fs from 'node:fs';
import { afterAll, beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { git } from '../src/shared/config';
import { sameTreeMetadata } from '../scripts/shared-graph/rows.mjs';
import {
  GO_MODULE, goMod, openPublished, openReadOnly, type Route, scratch, sharedFixture, stockIndex, syncOnce, writeFiles,
} from './shared-metadata-fixture';

const log = (step: string, data: Record<string, unknown>) => console.log(`R9_KEYED_METADATA ${JSON.stringify({ step, ...data })}`);

const MANIFESTS = 'js_workspace_manifests';
const SVC_MODULE = 'example.invalid/svc';
/** The module-config snapshot entries a fresh index records only from the resolution of svc/ and web/ (L9Meta2). */
const NESTED_CONFIGS = ['svc/go.mod', 'web/tsconfig.json'];
/** Folders under tree/, each with one TypeScript file: with the rest of the tree, more than the walk's minimum of 64. */
const FOLDERS = 70;
const FILES: Record<string, string> = {
  '.gitignore': '.codegraph*/\n',
  'README.md': '# Fixture\n\nA public synthetic tree.\n',
  'package.json': `${JSON.stringify({ name: 'fx-root', private: true, workspaces: ['packages/*'] }, null, 2)}\n`,
  'tsconfig.json': `${JSON.stringify({ compilerOptions: { target: 'es2020', module: 'commonjs', strict: true } }, null, 2)}\n`,
  'packages/alpha/package.json': `${JSON.stringify({ name: '@fx/alpha', version: '1.0.0', main: 'index.ts' }, null, 2)}\n`,
  'packages/alpha/index.ts': 'export function alpha(): number {\n  return 1;\n}\n',
  'packages/beta/package.json': `${JSON.stringify({ name: '@fx/beta', version: '1.0.0', main: 'index.ts' }, null, 2)}\n`,
  'packages/beta/index.ts': "import { alpha } from '@fx/alpha';\n\nexport function beta(): number {\n  return alpha() + 1;\n}\n",
  'tools/helper.py': 'def helper():\n    return 1\n',
  'lib/reference.rb': 'class Reference\n  def add_to(table)\n    table.column(:a)\n  end\nend\n',
  'lib/tables.rb': 'class TableDefinition\n  def references(name)\n    Reference.new.add_to(self)\n  end\n\n  def column(name)\n    name\n  end\nend\n',
  // A guess the Ruby parameter flow moves `table.column` off (parameter-flow.test.ts), so a fresh index writes `parameter_flows`.
  'lib/guess.rb': 'class Table\n  def column(name)\n    name\n  end\nend\n',
  // Configs only the resolution of their own folder reads: a nested Go module and a folder's tsconfig aliases.
  'svc/go.mod': goMod(SVC_MODULE),
  'svc/main.go': `package main\n\nimport "${SVC_MODULE}/pkg/x"\n\nfunc main() {\n\tx.X()\n}\n`,
  'svc/pkg/x/x.go': 'package x\n\n// X answers two.\nfunc X() int {\n\treturn 2\n}\n',
  'web/tsconfig.json': `${JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@web/*': ['src/*'] } } }, null, 2)}\n`,
  'web/src/util.ts': 'export function util(): number {\n  return 3;\n}\n',
  'web/app.ts': "import { util } from '@web/util';\n\nexport function app(): number {\n  return util();\n}\n",
  'go.mod': goMod(),
  'main.go': `package main\n\nimport "${GO_MODULE}/pkg/util"\n\nfunc main() {\n\tutil.Helper()\n}\n`,
  'pkg/util/util.go': 'package util\n\n// Helper answers one.\nfunc Helper() int {\n\treturn 1\n}\n',
};
for (let i = 0; i < FOLDERS; i++) {
  const n = String(i).padStart(2, '0');
  FILES[`tree/d${n}/mod.ts`] = `export function fn${n}(): number {\n  return ${i};\n}\n`;
}

/**
 * The tester's keyed edit shapes: a Markdown edit and a staged deletion, neither
 * of which extracts a file. The deletion empties its folder, so the walk reads
 * one folder fewer and git lists one fewer: a stamp carried from the
 * predecessor would be stale. A TypeScript edit extracts a file (a control
 * that the keyed route already stamps the key then).
 */
const RUBY = Object.keys(FILES).filter(file => file.endsWith('.rb'));
const EDITS: Record<string, (root: string) => void> = {
  'edit-md': root => writeFiles(root, { 'README.md': '# Fixture\n\nA public synthetic tree, edited.\n' }),
  'delete-staged': root => { git(root, ['rm', '-q', 'tree/d05/mod.ts']); },
  'edit-ts': root => writeFiles(root, { 'tree/d06/mod.ts': 'export function fn06(): number {\n  return 606;\n}\n' }),
  // A Ruby edit the flow survives: a fresh index still writes '1'.
  'edit-rb': root => writeFiles(root, { 'lib/reference.rb': 'class Reference\n  def add_to(table)\n    table.column(:b)\n  end\nend\n' }),
  // Removes the guess: the flow confirms the call it finds, so a fresh index writes no `parameter_flows`.
  'delete-guess': root => { git(root, ['rm', '-q', 'lib/guess.rb']); },
  // Removes every Ruby file: a fresh index writes no `parameter_flows` and no Ruby flow record.
  'delete-ruby': root => { git(root, ['rm', '-q', ...RUBY]); },
  'delete-svc-main': root => { git(root, ['rm', '-q', 'svc/main.go']); },
  'delete-web-app': root => { git(root, ['rm', '-q', 'web/app.ts']); },
  'edit-web-relative': root => writeFiles(root, { 'web/app.ts': "import { util } from './src/util';\n\nexport function app(): number {\n  return util();\n}\n" }),
};

/** Each cell's syncs, in order; the last is keyed. An exact first sync leaves the predecessor the tester's fallback steps leave. */
const CELLS: Record<string, Array<[keyof typeof EDITS, Route]>> = {
  'keyed edit-md': [['edit-md', 'keyed']],
  'keyed delete-staged': [['delete-staged', 'keyed']],
  'keyed edit-ts': [['edit-ts', 'keyed']],
  'exact edit-ts, keyed edit-md': [['edit-ts', 'exact'], ['edit-md', 'keyed']],
  'exact edit-ts, keyed delete-staged': [['edit-ts', 'exact'], ['delete-staged', 'keyed']],
  'keyed edit-rb': [['edit-rb', 'keyed']],
  'keyed delete-guess': [['delete-guess', 'keyed']],
  'exact edit-ts, keyed delete-guess': [['edit-ts', 'exact'], ['delete-guess', 'keyed']],
  'exact delete-ruby, keyed edit-md': [['delete-ruby', 'exact'], ['edit-md', 'keyed']],
  'keyed delete-svc-main': [['delete-svc-main', 'keyed']],
  'keyed delete-web-app': [['delete-web-app', 'keyed']],
  'keyed edit-web-relative': [['edit-web-relative', 'keyed']],
  'exact edit-ts, keyed delete-web-app': [['edit-ts', 'exact'], ['delete-web-app', 'keyed']],
};

const FLOW_MARK_KEY = 'parameter_flows';
/** `parameter_flows` and each `parameter_flow_record_<language>`, in key order. */
const flowKeys = (metadata: Record<string, string>) => Object.fromEntries(Object.entries(metadata)
  .filter(([key]) => key === FLOW_MARK_KEY || key.startsWith('parameter_flow_record_')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

interface Published { routes: Array<string | null>; want: Record<string, string>; got: Record<string, string>; base: Record<string, string> }

const directories: string[] = [];
const results = new Map<string, Promise<Published>>();
beforeEach(() => {
  // The native scorer is built by the bundle tests; these readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** The published metadata, a fresh index's and the clean overlay's, after the cell's syncs; built once per cell. */
function published(cell: string): Promise<Published> {
  let result = results.get(cell);
  if (!result) {
    result = (async () => {
      const id = cell.replace(/[^a-z-]+/g, '-');
      const directory = scratch(`codegraph-keyed-metadata-${id}-`);
      directories.push(directory);
      const fixture = await sharedFixture(directory, id, FILES);
      const clean = await openPublished(fixture);
      const base = (() => { try { return new QueryBuilder(clean.getDb(), true).getAllMetadata(); } finally { clean.close(); } })();
      const routes: Array<string | null> = [];
      for (const [edit, route] of CELLS[cell]) {
        EDITS[edit](fixture.root);
        const run = await syncOnce(fixture, route);
        log('sync', { cell, edit, route, run: { ...run, parsed: run.parsed.length } });
        routes.push(run.route);
      }
      const freshDb = openReadOnly(await stockIndex(fixture.root, fixture.stock('.codegraph-fresh')));
      const connection = await openPublished(fixture);
      try {
        return { routes, base, want: new QueryBuilder(freshDb, false).getAllMetadata(), got: new QueryBuilder(connection.getDb(), true).getAllMetadata() };
      } finally {
        connection.close();
        freshDb.close();
      }
    })();
    results.set(cell, result);
  }
  return result;
}

describe.runIf(process.platform === 'linux')('a keyed sync publishes the project_metadata a fresh index writes', () => {
  for (const cell of Object.keys(CELLS)) {
    test(`${cell}: ${MANIFESTS} reads what a fresh index writes`, async () => {
      const { routes, want, got, base } = await published(cell);
      log('manifests', { cell, routes, published: got[MANIFESTS] ?? null, fresh: want[MANIFESTS] ?? null, clean: base[MANIFESTS] ?? null });
      expect(routes.at(-1), `UNKNOWN: ${cell} did not take the keyed route`).toBe('keyed');
      // Control: a fresh index of this tree stamps the walk, so "" cannot match it.
      expect(want[MANIFESTS], `UNKNOWN: the fresh index wrote no ${MANIFESTS} stamp`).toMatch(/^\{"v":1,/);
      if (cell.includes('delete-staged')) {
        // Control: the deletion moved the stamp, so the predecessor's cannot match it.
        expect(want[MANIFESTS], 'UNKNOWN: the deletion left the stamp as the base had it').not.toBe(base[MANIFESTS]);
      }
      expect(got[MANIFESTS], `${cell}: published ${MANIFESTS}`).toBe(want[MANIFESTS]);
    }, 600_000);

    test(`${cell}: every project_metadata key reads as the rows check compares it with a fresh index`, async () => {
      const { routes, want, got } = await published(cell);
      expect(routes.at(-1), `UNKNOWN: ${cell} did not take the keyed route`).toBe('keyed');
      const keys = Object.keys(want).sort();
      expect(keys.length, 'UNKNOWN: the fresh index wrote no project_metadata').toBeGreaterThan(0);
      // Control: a keyed sync that resolves neither folder reads neither config, so a snapshot of its own reads lacks them.
      log('snapshot-keys', { cell, fresh: Object.keys(JSON.parse(want.module_config_snapshot ?? '{}')).sort(), published: Object.keys(JSON.parse(got.module_config_snapshot ?? '{}')).sort() });
      if (!/svc-main|web-app|web-relative/.test(cell)) expect(Object.keys(JSON.parse(want.module_config_snapshot ?? '{}')), 'UNKNOWN: the fresh snapshot lacks the nested configs')
        .toEqual(expect.arrayContaining(NESTED_CONFIGS));
      const differing = keys.filter(key => !(Object.hasOwn(got, key) && sameTreeMetadata(got[key], want[key])));
      log('keys', { cell, keys, differing: Object.fromEntries(differing.map(key => [key, { published: got[key] ?? null, fresh: want[key] }])) });
      expect(differing, `${cell}: keys that read otherwise than a fresh index`).toEqual([]);
    }, 600_000);

    test(`${cell}: ${FLOW_MARK_KEY} and each parameter-flow record are published exactly when a fresh index writes them`, async () => {
      const { routes, want, got, base } = await published(cell);
      log('flow-keys', { cell, routes, published: flowKeys(got), fresh: flowKeys(want), clean: flowKeys(base) });
      expect(routes.at(-1), `UNKNOWN: ${cell} did not take the keyed route`).toBe('keyed');
      // Controls: the clean overlay carries the base's mark, and a fresh index writes it exactly when the tree keeps the flow.
      expect(base[FLOW_MARK_KEY], 'UNKNOWN: the clean overlay holds no parameter_flows').toBe('1');
      const flowEnded = CELLS[cell].some(([edit]) => edit === 'delete-guess' || edit === 'delete-ruby');
      expect(want[FLOW_MARK_KEY] ?? null, `UNKNOWN: ${cell}: the fresh index's parameter_flows`).toBe(flowEnded ? null : '1');
      if (cell.includes('delete-ruby')) {
        expect(want.parameter_flow_record_ruby ?? null, 'UNKNOWN: the fresh index of a tree without Ruby wrote a Ruby record').toBeNull();
        expect(base.parameter_flow_record_ruby, 'UNKNOWN: the clean overlay holds no Ruby record').toBeTypeOf('string');
      }
      expect(flowKeys(got), `${cell}: published parameter-flow keys`).toEqual(flowKeys(want));
    }, 600_000);
  }
});
