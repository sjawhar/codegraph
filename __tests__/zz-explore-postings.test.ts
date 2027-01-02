import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { GO_MODULE, goMod, scratch, sharedFixture, syncOnce, writeFiles } from './shared-metadata-fixture';
import { git } from '../src/shared/config';

const SVC = 'example.invalid/svc';
const FILES: Record<string, string> = {
  '.gitignore': '.codegraph*/\n',
  'package.json': `${JSON.stringify({ name: 'fx-root', private: true, workspaces: ['packages/*'] }, null, 2)}\n`,
  'tsconfig.json': `${JSON.stringify({ compilerOptions: { target: 'es2020' } }, null, 2)}\n`,
  'packages/alpha/package.json': `${JSON.stringify({ name: '@fx/alpha', version: '1.0.0', main: 'index.ts' }, null, 2)}\n`,
  'packages/alpha/index.ts': 'export function alpha(): number {\n  return 1;\n}\n',
  'packages/beta/index.ts': "import { alpha } from '@fx/alpha';\nimport { m } from '../main-pkg';\n\nexport function beta(): number {\n  return alpha() + m();\n}\n",
  'main-pkg/package.json': `${JSON.stringify({ name: 'mp', main: 'm.ts' }, null, 2)}\n`,
  'main-pkg/m.ts': 'export function m(): number {\n  return 1;\n}\n',
  'svc/go.mod': goMod(SVC),
  'svc/main.go': `package main\n\nimport "${SVC}/pkg/x"\n\nfunc main() {\n\tx.X()\n}\n`,
  'svc/pkg/x/x.go': 'package x\n\nfunc X() int {\n\treturn 2\n}\n',
  'web/tsconfig.json': `${JSON.stringify({ extends: '../tsconfig.json', compilerOptions: { baseUrl: '.', paths: { '@web/*': ['src/*'] } } }, null, 2)}\n`,
  'web/src/util.ts': 'export function util(): number {\n  return 3;\n}\n',
  'web/app.ts': "import { util } from '@web/util';\n\nexport function app(): number {\n  return util();\n}\n",
  'go.mod': goMod(),
  'main.go': `package main\n\nimport "${GO_MODULE}/pkg/util"\n\nfunc main() {\n\tutil.Helper()\n}\n`,
  'pkg/util/util.go': 'package util\n\nfunc Helper() int {\n\treturn 1\n}\n',
};
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function dump(label: string, store: string) {
  const dbs: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.db')) dbs.push(p); } };
  walk(store);
  for (const file of dbs) {
    const { db } = createDatabase(file, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'resolution_dependency_posting'").get()) continue;
      const rows = db.prepare(`SELECT p.kind, p.key, p.producer, (SELECT file_path FROM raw_unresolved_refs r WHERE r.id = p.producer) AS file
        FROM resolution_dependency_posting p WHERE p.key LIKE '%web%' OR p.key LIKE '%svc%' OR p.key LIKE '%package.json%' OR p.key LIKE '%tsconfig%' OR p.key LIKE '%go.mod%' OR p.key LIKE '%alias%' OR p.key LIKE '%main-pkg%' ORDER BY p.kind, p.key, p.producer`).all();
      console.log(`EXPLORE ${label} ${path.relative(store, file)} ${rows.length}`);
      for (const row of rows) console.log(`EXPLORE   ${JSON.stringify(row)}`);
      const snap = db.prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string } | undefined;
      console.log(`EXPLORE   snapshot ${snap ? Object.keys(JSON.parse(snap.value)).join(',') : '(none)'}`);
    } catch (e) { console.log(`EXPLORE ${label} ${file} error ${String(e)}`); } finally { db.close(); }
  }
}

test('explore postings', async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = scratch('codegraph-explore-postings-');
  dirs.push(directory);
  const fixture = await sharedFixture(directory, 'explore', FILES);
  dump('base', path.join(directory, 'store'));
  git(fixture.root, ['rm', '-q', 'web/app.ts']);
  const run = await syncOnce(fixture, 'keyed');
  console.log(`EXPLORE sync ${JSON.stringify({ ...run, parsed: run.parsed.length })}`);
  dump('after', path.join(directory, 'store'));
  writeFiles(fixture.root, {});
}, 600_000);
