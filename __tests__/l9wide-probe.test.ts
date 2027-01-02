/**
 * L9 census reds (INFRA-6812, R9Lead-8 task step 3, scratch branch
 * infra-6812/r9-l9-census-red). Each arm is one ordinary edit of a large
 * TypeScript/Go/Python monorepo, reduced to a small workspace fixture. Every
 * arm asks what ruling 136 section 5 asks of an ordinary edit on a healthy
 * base: the sync stays on the keyed route, publishes the graph a fresh index
 * of the same tree holds, and (the scope arms) re-resolves no reference whose
 * inputs the edit did not change. The edit-shape census is on, so a keyed exit
 * is recorded with its site and the sync finishes on the fallback, as in
 * production; the failure message names the reason and the site.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/l9-census';
const directories: string[] = [];
const IMPORTERS = 8;

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const manifest = (fields: Record<string, unknown>) => `${JSON.stringify(fields, null, 2)}\n`;
const rootManifest = (version: string) => manifest({
  name: 'fx', version, private: true, workspaces: ['packages/*'], devDependencies: { typescript: '5.6.0' },
});
const appManifest = (dependencies: Record<string, string>) => manifest({
  name: '@fx/app', version: '1.0.0', dependencies: { react: '18.3.0', zod: '3.23.0', '@fx/lib': 'workspace:*', ...dependencies },
});
const libManifest = (version: string) => manifest({ name: '@fx/lib', version, main: 'src/index.ts' });

/** A workspace monorepo: TS importers of an npm package and a workspace package, TSX, Go with a func field, Python, Markdown. */
function workspace(routes: boolean): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': rootManifest('1.0.0'),
    'packages/app/package.json': appManifest(routes ? { 'react-router-dom': '6.26.0' } : {}),
    'packages/lib/package.json': libManifest('1.0.0'),
    'packages/lib/src/index.ts': 'export function helper(value: string): number {\n  return value.length;\n}\n',
    'packages/app/src/View.tsx': "import { helper } from '@fx/lib';\nexport function View() {\n  return <section>{helper('view')}</section>;\n}\n",
    'scripts/tool.ts': 'export function tool(): number {\n  return 1;\n}\n',
    'go.mod': 'module example.com/fx\n\ngo 1.22\n',
    'svc/server.go': 'package svc\n\ntype Server struct {\n\tHandle func() int\n}\n\nfunc (s *Server) Run() int { return s.Handle() }\n',
    'svc/impl.go': 'package svc\n\nfunc impl() int { return 1 }\n\nfunc New() *Server { return &Server{Handle: impl} }\n',
    'util/util.go': 'package util\n\nfunc Util() int { return 2 }\n',
    'app/__init__.py': '',
    'app/helpers.py': 'def assist():\n    return 1\n',
    'app/main.py': 'from app import helpers\n\n\ndef main():\n    return helpers.assist()\n',
    'docs/guide.md': '# Guide\n\nThe first text.\n',
    'tsconfig.json': manifest({ compilerOptions: { strict: true, target: 'es2022' } }),
    'pyproject.toml': '[project]\nname = "fx"\nversion = "1.0.0"\n',
    'api/api.go': 'package api\n\nimport "example.com/fx/util"\n\nfunc Api() int { return util.Util() }\n',
    'packages/app/src/klass.ts': 'export const Klass = class {\n  run(): number {\n    return 1;\n  }\n};\n',
    'packages/lib/src/__mocks__/index.ts': 'export function helper(): number {\n  return 0;\n}\n',
  };
  for (let i = 0; i < IMPORTERS; i++) {
    files[`packages/app/src/f${i}.ts`] = `import { z } from 'zod';\nimport { helper } from '@fx/lib';\n` +
      `export function f${i}(): number {\n  return helper(z.string().parse('v${i}')) + outside${i}();\n}\n`;
  }
  if (routes) {
    files['packages/app/src/routes.tsx'] = "import { Route, Routes } from 'react-router-dom';\n" +
      'export function AppRoutes() {\n  return <Routes>\n    <Route path="/alpha" element={<div />} />\n' +
      '    <Route path="/zulu" element={<div />} />\n  </Routes>;\n}\n';
    files['packages/app/src/Menu.tsx'] = "import { Link } from 'react-router-dom';\n" +
      'export function Menu() {\n  return <nav><Link to="/zulu" /></nav>;\n}\n';
  }
  return files;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

function edit(root: string, file: string, from: string, to: string): void {
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  if (!before.includes(from)) throw new Error(`The arm's edit does not apply to ${file}`);
  fs.writeFileSync(path.join(root, file), before.replace(from, to));
}

async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-census-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}


function findDbs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findDbs(full, out);
    else if (/\.db$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('L9WIDE probe: postings per reference', async () => {
  const { directory } = await fixture(workspace(false));
  const lines: string[] = [];
  for (const file of findDbs(path.join(directory, 'store'))) {
    const db = createDatabase(file, { readOnly: true }).db;
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'resolution_dependency_posting'").get()) continue;
      const cols = db.prepare('PRAGMA table_info(raw_unresolved_refs)').all().map(r => r.name as string);
      lines.push(`DB ${file} cols=${cols.join(',')}`);
      const rows = db.prepare(`SELECT p.kind, p.key, p.producer, p.empty, r.file_path, r.reference_kind, r.reference_name
        FROM resolution_dependency_posting p LEFT JOIN raw_unresolved_refs r ON r.rowid = p.producer ORDER BY p.producer, p.kind, p.key`).all();
      for (const row of rows) lines.push(JSON.stringify(row));
    } finally { db.close(); }
  }
  fs.writeFileSync(process.env.L9WIDE_OUT!, lines.join('\n'));
}, 180_000);
