/**
 * A sync follows a change to the files import resolution is configured by
 * (#2977): `tsconfig.json` / `jsconfig.json` `paths` and `baseUrl`, their
 * `extends` chain, a `go.mod` module path, Cargo manifests, a
 * `compile_commands.json`, the PHP `webRoot` of a `codegraph.json`
 * (#3298), and the C# and VB.NET project and props files above a source
 * file. The resolver read them once and
 * kept the maps for its lifetime, and the watcher follows source files only,
 * so an edit kept resolving imports by the old mapping — in the same process,
 * and in later ones too, since a sync re-resolves only the changed files.
 *
 * Each case indexes the first tree, edits it, syncs, and compares edges and
 * unresolved references with a full index of the final tree in a folder of
 * its own.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { ExtractionOrchestrator } from '../src/extraction';

// Spying on `fs.openSync` needs a module object whose members can be replaced.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

type Files = Record<string, string>;

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-module-config-'));
  roots.push(root);
  return root;
}

function write(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function index(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** Every edge by its ends' natural keys, and every reference left unresolved. */
function stateOf(root: string, graph: CodeGraph): string[] {
  const keys = new Map(
    graph.getFiles()
      .flatMap((file) => graph.getNodesInFile(file.path))
      .map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`] as const)
  );
  const edges = graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? e.target} @${e.line}:${e.column} ${JSON.stringify(e.metadata ?? {})}`);
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const refs = (db.getDb()
      .prepare('SELECT reference_name, reference_kind, file_path, line, col, status, name_tail FROM unresolved_refs')
      .all() as Array<Record<string, unknown>>)
      .map((r) => `ref ${r.file_path}:${r.line}:${r.col} ${r.reference_kind} ${r.reference_name} ${r.status} ${r.name_tail}`);
    return [...edges, ...refs].sort();
  } finally {
    db.close();
  }
}

/** The files the calls written in `caller` land in. */
function callTargets(graph: CodeGraph, caller: string): string[] {
  const node = graph.getNodesByQualifiedName(caller)[0]!;
  return graph.getOutgoingEdges(node.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => `${graph.getNode(e.target)!.filePath}::${graph.getNode(e.target)!.qualifiedName}`)
    .sort();
}

const tsconfig = (target: string): string =>
  JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': [`${target}/*`] } } });

const TS_BEFORE: Files = {
  'package.json': JSON.stringify({ name: 'app' }),
  'tsconfig.json': tsconfig('lib1'),
  'lib1/u.ts': 'export function foo() { return 1; }\n',
  'lib2/u.ts': 'export function foo() { return 2; }\n',
  'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo(); }\n",
};

const GO_BEFORE: Files = {
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
  'util/u.go': 'package util\n\nfunc Foo() int { return 1 }\n',
  'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc run() int { return util.Foo() }\n',
};

const cargoMember = (name: string): Files => ({
  [`${name}/Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.1.0"\n`,
  [`${name}/src/lib.rs`]: 'pub fn run() {}\npub struct Thing;\n',
});

const CARGO_BEFORE: Files = {
  'Cargo.toml': '[workspace]\nmembers = ["a"]\n',
  'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n\n[dependencies]\nb = { path = "../b" }\n',
  'a/src/lib.rs': 'use b::Thing;\npub fn go() { b::run(); let _t = Thing; }\n',
  ...cargoMember('b'),
};

const compileDb = (root: string, dir: string): string =>
  JSON.stringify([{ directory: root, file: 'src/a.c', command: `cc -I${dir} -c src/a.c` }]);

const C_BEFORE: Files = {
  'third/foo.h': 'int third_fn(void);\n',
  'other/foo.h': 'int other_fn(void);\n',
  'src/a.c': '#include "foo.h"\nint use(void) { return 1; }\n',
};

/** What the first `#include` of `file` names. */
function includeTarget(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file).filter((n) => n.kind === 'file')
    .flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'imports')
    .map((e) => graph.getNode(e.target)!.filePath);
}

/** A site whose server serves public/, with a file of the same name at the project root. */
const PHP_SITE: Files = {
  'public/index.php': "<?php\nrequire_once $_SERVER['DOCUMENT_ROOT'] . '/config.php';\n",
  'public/config.php': '<?php\nfunction public_config() {}\n',
  'config.php': '<?php\nfunction private_config() {}\n',
};

/** A page that includes three files from the web root, which settle it once all three exist. */
const PHP_THREE_INCLUDES = [
  '<?php',
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/a.php';",
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/b.php';",
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/c.php';",
  '',
].join('\n');

/** The files a PHP file's includes link to. */
function phpIncludeTargets(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file)
    .flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'imports' && graph.getNode(e.target)?.kind === 'file')
    .map((e) => graph.getNode(e.target)!.filePath)
    .sort();
}

/** What a full index of C_BEFORE holds under a compile database naming `dir`, which names the folder it's in. */
async function fullIndexWithDb(dir: string): Promise<string[]> {
  const root = tempRoot();
  write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, dir) });
  return stateOf(root, await index(root));
}

/** Index `before`, write `after` over it, sync; return the graph and what a full index of the final tree holds. */
async function syncEdit(before: Files, after: Files): Promise<{ root: string; graph: CodeGraph; full: string[] }> {
  const root = tempRoot();
  write(root, before);
  const graph = await index(root);
  write(root, after);
  await graph.sync();
  const fullRoot = tempRoot();
  write(fullRoot, { ...before, ...after });
  return { root, graph, full: stateOf(fullRoot, await index(fullRoot)) };
}

describe('a sync follows a module-config change (#2977)', () => {
  it('tsconfig paths retargeted, the importer untouched', async () => {
    const { root, graph, full } = await syncEdit(TS_BEFORE, { 'tsconfig.json': tsconfig('lib2') });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
    expect(graph.getPendingReferenceCount()).toBe(0);
  }, 120_000);

  it('tsconfig paths retargeted and the importer touched, as the issue did', async () => {
    const { root, graph, full } = await syncEdit(TS_BEFORE, {
      'tsconfig.json': tsconfig('lib2'),
      'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo() + 0; }\n",
    });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it("a folder's package.json main retargeted, the importer untouched (#2964)", async () => {
    const before: Files = {
      'lib/package.json': JSON.stringify({ main: 'a.js' }),
      'lib/a.js': 'function a () { return 1 }\nmodule.exports = a\n',
      'lib/b.js': 'function b () { return 2 }\nmodule.exports = b\n',
      'app.js': "const lib = require('./lib')\nfunction go () { return lib() }\n",
    };
    const { root, graph, full } = await syncEdit(before, { 'lib/package.json': JSON.stringify({ main: 'b.js' }) });
    expect(callTargets(graph, 'go')).toEqual(['lib/b.js::b']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a mapping declared in the extends chain', async () => {
    const before: Files = {
      ...TS_BEFORE,
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json', compilerOptions: { strict: true } }),
      'tsconfig.base.json': tsconfig('lib1'),
    };
    const { root, graph, full } = await syncEdit(before, { 'tsconfig.base.json': tsconfig('lib2') });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a go.mod module path renamed, with the imports written for it', async () => {
    const { root, graph, full } = await syncEdit(GO_BEFORE, {
      'go.mod': 'module example.com/other\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport "example.com/other/util"\n\nfunc run() int { return util.Foo() }\n',
    });
    expect(callTargets(graph, 'run')).toEqual(['util/u.go::Foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a Cargo workspace gains a member, the importer untouched', async () => {
    const { root, graph, full } = await syncEdit(CARGO_BEFORE, { 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a crate appears under a `crates/*` member, which no manifest the index knows says', async () => {
    const before: Files = {
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n',
      'crates/a/src/lib.rs': 'use b::Thing;\npub fn go() { b::run(); let _t = Thing; }\n',
    };
    const { root, graph, full } = await syncEdit(before, {
      'crates/b/Cargo.toml': '[package]\nname = "b"\nversion = "0.1.0"\n',
      'crates/b/src/lib.rs': 'pub fn run() {}\npub struct Thing;\n',
    });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a member crate is renamed in its manifest, with the imports written for it', async () => {
    const { root, graph, full } = await syncEdit({ ...CARGO_BEFORE, 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' }, {
      'b/Cargo.toml': '[package]\nname = "c"\nversion = "0.1.0"\n',
      'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n\n[dependencies]\nc = { path = "../b" }\n',
      'a/src/lib.rs': 'use c::Thing;\npub fn go() { c::run(); let _t = Thing; }\n',
    });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a compile database appears, the source untouched', async () => {
    const root = tempRoot();
    write(root, C_BEFORE);
    const graph = await index(root);
    write(root, { 'compile_commands.json': compileDb(root, 'third') });
    await graph.sync();
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    expect(stateOf(root, graph)).toEqual(await fullIndexWithDb('third'));
  }, 120_000);

  it('a compile database names another include directory, the source untouched', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
    const graph = await index(root);
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    write(root, { 'compile_commands.json': compileDb(root, 'other') });
    await graph.sync();
    expect(includeTarget(graph, 'src/a.c')).toEqual(['other/foo.h']);
    expect(stateOf(root, graph)).toEqual(await fullIndexWithDb('other'));
  }, 120_000);

  it("a codegraph.json webRoot appears, the PHP untouched (#3298)", async () => {
    const { root, graph, full } = await syncEdit(PHP_SITE, { 'codegraph.json': JSON.stringify({ webRoot: 'public' }) });
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual(['public/config.php']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a webRoot moves to the project root, then goes away', async () => {
    const { root, graph, full } = await syncEdit(
      { ...PHP_SITE, 'codegraph.json': JSON.stringify({ webRoot: 'public' }) },
      { 'codegraph.json': JSON.stringify({ webRoot: '.' }) }
    );
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual(['config.php']);
    expect(stateOf(root, graph)).toEqual(full);
    write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
    await graph.sync();
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual([]);
    const fullRoot = tempRoot();
    write(fullRoot, { ...PHP_SITE, 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('the web root the includes show appears when a sync adds the third file that settles it, and goes with it', async () => {
    const before: Files = { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n' };
    const { root, graph, full } = await syncEdit(before, { 'lib/c.php': '<?php\nfunction c() {}\n' });
    // Two paths settle nothing; the third places the project root, so the
    // unchanged index.php's parked includes of lib/a.php and lib/b.php link too.
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
    expect(stateOf(root, graph)).toEqual(full);
    fs.rmSync(path.join(root, 'lib/c.php'));
    await graph.sync();
    expect(phpIncludeTargets(graph, 'index.php')).toEqual([]);
    const fullRoot = tempRoot();
    write(fullRoot, before);
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('an edit that leaves the inferred web root where it was re-opens nothing', async () => {
    const root = tempRoot();
    write(root, { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n', 'lib/c.php': '<?php\nfunction c() {}\n' });
    const graph = await index(root);
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'lib/b.php': '<?php\nfunction b() { return 2; }\n', 'lib/d.php': '<?php\nfunction d() {}\n' });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
  }, 120_000);

  it('a page in a new folder takes the inferred web root and re-opens nothing else', async () => {
    const root = tempRoot();
    write(root, { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n', 'lib/c.php': '<?php\nfunction c() {}\n' });
    const graph = await index(root);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'news/item.php': "<?php\nrequire $_SERVER['DOCUMENT_ROOT'] . '/lib/a.php';\n" });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(phpIncludeTargets(graph, 'news/item.php')).toEqual(['lib/a.php']);
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
  }, 120_000);

  it('a codegraph.json that sets no webRoot re-opens nothing, written or edited', async () => {
    const root = tempRoot();
    write(root, PHP_SITE);
    const graph = await index(root);
    const before = stateOf(root, graph);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
      await graph.sync();
      write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/', 'tools/'] }) });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(stateOf(root, graph)).toEqual(before);
  }, 120_000);

  it('a folder under a config\'s name is no config: it counts as absent, and the next candidate is read', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'build/compile_commands.json': compileDb(root, 'third') });
    fs.mkdirSync(path.join(root, 'compile_commands.json'));
    fs.mkdirSync(path.join(root, 'Cargo.toml'));
    const graph = await index(root);
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    const db = DatabaseConnection.open(getDatabasePath(root));
    try {
      const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
      const snapshot = JSON.parse(stored.value) as Record<string, string>;
      expect(snapshot['compile_commands.json']).toBe('absent');
      expect(snapshot['Cargo.toml']).toBe('absent');
      expect(snapshot['build/compile_commands.json']).not.toBe('absent');
    } finally {
      db.close();
    }
  }, 120_000);

  it('a later process sees the change too', async () => {
    const root = tempRoot();
    write(root, TS_BEFORE);
    const first = await index(root);
    expect(callTargets(first, 'bar')).toEqual(['lib1/u.ts::foo']);
    first.close();
    graphs.splice(graphs.indexOf(first), 1);

    write(root, { 'tsconfig.json': tsconfig('lib2') });
    const second = await CodeGraph.open(root);
    graphs.push(second);
    await second.sync();
    expect(callTargets(second, 'bar')).toEqual(['lib2/u.ts::foo']);
  }, 120_000);

  it('an unchanged config re-opens nothing', async () => {
    const root = tempRoot();
    write(root, TS_BEFORE);
    const graph = await index(root);
    const before = stateOf(root, graph);
    // A body edit elsewhere: the import map is read again and found the same.
    write(root, { 'lib2/u.ts': 'export function foo() { return 3; }\n' });
    const result = await graph.sync();
    expect(result.filesModified).toBe(1);
    expect(stateOf(root, graph)).toEqual(before);
  }, 120_000);

  it('a manifest or compile database edit that moves no import re-opens nothing', async () => {
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      const root = tempRoot();
      write(root, { ...C_BEFORE, ...CARGO_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
      const graph = await index(root);
      const before = stateOf(root, graph);
      reopen.mockClear();
      // A version bump, and a build that wrote its database again with more of the same.
      write(root, {
        'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.2.0"\n\n[dependencies]\nb = { path = "../b" }\n',
        'compile_commands.json': JSON.stringify([
          { directory: root, file: 'src/a.c', command: 'cc -Ithird -c src/a.c' },
          { directory: root, file: 'src/b.c', command: 'cc -Ithird -c src/b.c' },
        ]),
      });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
      expect(stateOf(root, graph)).toEqual(before);
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('a compile database whose stamp has not moved is not read again', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
    const graph = await index(root);
    const open = vi.spyOn(fs, 'openSync');
    try {
      await graph.sync();
      expect(open.mock.calls.map(([file]) => String(file)).filter((file) => path.basename(file) === 'compile_commands.json')).toEqual([]);
    } finally {
      open.mockRestore();
    }
  }, 120_000);

  it('a compile database rewritten with the same size and times is read again', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
    const file = path.join(root, 'compile_commands.json');
    const when = new Date(1_700_000_000_000);
    fs.utimesSync(file, when, when);
    const graph = await index(root);
    // Unreadable as JSON, and the same size and time: only the change time moves, and reading it drops the directory.
    const unreadable = 'x'.repeat(fs.statSync(file).size);
    fs.writeFileSync(file, unreadable);
    fs.utimesSync(file, when, when);
    await graph.sync();
    const fullRoot = tempRoot();
    write(fullRoot, { ...C_BEFORE, 'compile_commands.json': unreadable });
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('an index from before manifests counted re-opens nothing on its first sync', async () => {
    const root = tempRoot();
    write(root, CARGO_BEFORE);
    const graph = await index(root);
    const db = DatabaseConnection.open(getDatabasePath(root));
    try {
      const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
      const old = Object.fromEntries(Object.entries(JSON.parse(stored.value) as Record<string, string>)
        .filter(([rel]) => !/Cargo\.toml$|compile_commands\.json$/.test(rel))
        .map(([rel, entry]) => [rel, entry.split('@')[0]!]));
      db.getDb().prepare("UPDATE project_metadata SET value = ? WHERE key = 'module_config_snapshot'").run(JSON.stringify(old));
    } finally {
      db.close();
    }
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('a config edit that moves no mapping re-opens nothing: a tsconfig flag, a go.mod requirement', async () => {
    const tsRoot = tempRoot();
    write(tsRoot, TS_BEFORE);
    const ts = await index(tsRoot);
    const tsBefore = stateOf(tsRoot, ts);
    const goRoot = tempRoot();
    write(goRoot, GO_BEFORE);
    const go = await index(goRoot);
    const goBefore = stateOf(goRoot, go);
    // Every import a language has goes back for the sweep when its map moves;
    // an edit resolution never reads must not send them there.
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(tsRoot, { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib1/*'] }, strict: true } }) });
      await ts.sync();
      write(goRoot, { 'go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire golang.org/x/text v0.14.0\n' });
      await go.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(stateOf(tsRoot, ts)).toEqual(tsBefore);
    expect(stateOf(goRoot, go)).toEqual(goBefore);
  }, 120_000);

  it.runIf(process.platform === 'linux')("a tsconfig's extended file that comes to be another file with the same times, size and mode", async () => {
    const tracked: Files = { ...TS_BEFORE, 'tsconfig.json': JSON.stringify({ extends: './ts-base.json' }) };
    const configs: Files = { 'cfg/a.json': tsconfig('lib1'), 'cfg/b.json': tsconfig('lib2') };
    const root = tempRoot();
    ignoredProject(root, tracked, configs, ['ts-base.json']);
    const [a, b] = ['cfg/a.json', 'cfg/b.json'].map((file) => path.join(root, file));
    // Two files alike in all but identity: the change time follows the clock, so set both times until it matches too.
    // After a miss, a kernel with fine-grained change times (Linux 6.13 and later) can give each retry in the same
    // clock tick a new change time, so wait past a tick before each retry.
    let alike = false;
    for (let attempt = 0; attempt < 100 && !alike; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.utimesSync(a, 1_000_000_000, 1_000_000_000);
      fs.utimesSync(b, 1_000_000_000, 1_000_000_000);
      const [sa, sb] = [a, b].map((file) => fs.statSync(file, { bigint: true }));
      alike = sa.mtimeNs === sb.mtimeNs && sa.ctimeNs === sb.ctimeNs && sa.size === sb.size && sa.mode === sb.mode && sa.ino !== sb.ino;
    }
    expect(alike).toBe(true);
    const extended = path.join(root, 'ts-base.json');
    fs.symlinkSync('cfg/a.json', extended);
    const graph = await index(root);
    expect(callTargets(graph, 'bar')).toEqual(['lib1/u.ts::foo']);
    fs.rmSync(extended);
    fs.symlinkSync('cfg/b.json', extended);
    expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    await graph.sync();
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    const fullRoot = tempRoot();
    ignoredProject(fullRoot, tracked, configs, ['ts-base.json']);
    fs.symlinkSync('cfg/b.json', path.join(fullRoot, 'ts-base.json'));
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)("a tsconfig's extended file that becomes unreadable, then readable again", async () => {
    const tracked: Files = { ...TS_BEFORE, 'tsconfig.json': JSON.stringify({ extends: './ts-base.json' }) };
    const root = tempRoot();
    ignoredProject(root, tracked, { 'ts-base.json': tsconfig('lib1') });
    const graph = await index(root);
    expect(callTargets(graph, 'bar')).toEqual(['lib1/u.ts::foo']);
    // A full index of the same tree, with the extended file readable or not.
    const fresh = async (readable: boolean): Promise<string[]> => {
      const fullRoot = tempRoot();
      ignoredProject(fullRoot, tracked, { 'ts-base.json': tsconfig('lib1') });
      const file = path.join(fullRoot, 'ts-base.json');
      if (!readable) fs.chmodSync(file, 0);
      try {
        return stateOf(fullRoot, await index(fullRoot));
      } finally {
        fs.chmodSync(file, 0o644);
      }
    };
    const extended = path.join(root, 'ts-base.json');
    const mode = fs.statSync(extended).mode & 0o777;
    fs.chmodSync(extended, 0);
    try {
      expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      await graph.sync();
      expect(stateOf(root, graph)).toEqual(await fresh(false));
    } finally {
      fs.chmodSync(extended, mode);
    }
    await graph.sync();
    expect(stateOf(root, graph)).toEqual(await fresh(true));
  }, 120_000);
});

const CS_SOURCES: Files = {
  'src/CatalogSpec.cs': 'namespace App.Specs;\npublic class CatalogSpec {\n    public void Runs() { Call(1); }\n}\n',
  'src/ExpressionBuilder.cs': 'namespace App.Execution;\npublic static class ExpressionBuilder {\n    public static object Call(object target) => target;\n}\n',
};
const csproj = (items = ''): string => `<Project><PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>${items}</Project>\n`;
const STATIC_USING_PROPS = '<Project><ItemGroup><Using Include="App.Execution.ExpressionBuilder" Static="true"/></ItemGroup></Project>\n';
const CS_PROJECT: Files = { 'src/Fixture.csproj': csproj(), 'src/Directory.Build.props': STATIC_USING_PROPS };

const VB_SOURCES: Files = {
  'app/Main.vb': 'Public Class AppMain\n    Public Sub RunQualified(ByVal worker As WorkerRoot.Services.Worker)\n        worker.DoWork()\n    End Sub\n'
    + '    Public Sub RunImported(ByVal worker As Worker)\n        worker.DoWork()\n    End Sub\nEnd Class\n',
  'lib/Worker.vb': 'Namespace Services\n    Public Class Worker\n        Public Sub DoWork()\n        End Sub\n    End Class\nEnd Namespace\n',
  'other/Worker.vb': 'Namespace OtherServices\n    Public Class Worker\n        Public Sub DoWork()\n        End Sub\n    End Class\nEnd Namespace\n',
};
const vbproj = (root: string): string => `<Project><PropertyGroup><RootNamespace>${root}</RootNamespace></PropertyGroup></Project>\n`;
const VB_PROJECTS: Files = {
  'app/App.vbproj': '<Project><ItemGroup><Import Include="WorkerRoot.Services"/></ItemGroup></Project>\n',
  'lib/Lib.vbproj': vbproj('WorkerRoot'),
};

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** `tracked` committed to a new git repository that ignores `ignored`, which is written beside it. */
function ignoredProject(root: string, tracked: Files, ignored: Files, alsoIgnored: string[] = []): void {
  const names = [...new Set([...Object.keys(ignored), ...alsoIgnored])];
  write(root, { ...tracked, '.gitignore': ['/.codegraph/', ...names.map((name) => `/${name}`)].join('\n') + '\n' });
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '-m', 'initial');
  write(root, ignored);
}

/** The files and names of what the calls in `name` of `file` land on. */
function callsOf(graph: CodeGraph, file: string, name: string): string[] {
  const node = graph.getNodesInFile(file).find((n) => n.name === name)!;
  return graph.getOutgoingEdges(node.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => `${graph.getNode(e.target)!.filePath}::${graph.getNode(e.target)!.name}`)
    .sort();
}

/**
 * Index `tracked` beside the ignored `before`, then write `after` and remove
 * `removed` among the ignored files, which leaves git with nothing to list,
 * and sync: in the same process, or in a later one when `reopen`. Returns the
 * graph and what a full index of the final tree holds.
 */
async function syncIgnoredEdit(
  tracked: Files, before: Files, after: Files, opts: { removed?: string[]; reopen?: boolean } = {},
): Promise<{ root: string; graph: CodeGraph; full: string[] }> {
  const removed = opts.removed ?? [];
  const names = [...Object.keys(after), ...removed];
  const root = tempRoot();
  ignoredProject(root, tracked, before, names);
  let graph = await index(root);
  write(root, after);
  for (const file of removed) fs.rmSync(path.join(root, file));
  expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  if (opts.reopen) {
    graph.close();
    graphs.splice(graphs.indexOf(graph), 1);
    graph = await CodeGraph.open(root);
    graphs.push(graph);
  }
  await graph.sync();
  const final: Files = { ...before, ...after };
  for (const file of removed) delete final[file];
  const fullRoot = tempRoot();
  ignoredProject(fullRoot, tracked, final, names);
  return { root, graph, full: stateOf(fullRoot, await index(fullRoot)) };
}

function storedSnapshot(root: string): Record<string, string> {
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
    return JSON.parse(stored.value) as Record<string, string>;
  } finally {
    db.close();
  }
}

describe('a sync follows an ignored C# or VB.NET project file, with nothing for git to list', () => {
  for (const reopen of [false, true]) {
    const where = reopen ? 'in a later process' : 'in the same process';
    it(`C# project and props files appear, ${where}`, async () => {
      const { root, graph, full } = await syncIgnoredEdit(CS_SOURCES, {}, CS_PROJECT, { reopen });
      expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
      expect(stateOf(root, graph)).toEqual(full);
    }, 120_000);

    it(`VB.NET project files appear, ${where}`, async () => {
      const { root, graph, full } = await syncIgnoredEdit(VB_SOURCES, {}, VB_PROJECTS, { reopen });
      expect(callsOf(graph, 'app/Main.vb', 'RunQualified')).toEqual(['lib/Worker.vb::DoWork']);
      expect(callsOf(graph, 'app/Main.vb', 'RunImported')).toEqual(['lib/Worker.vb::DoWork']);
      expect(stateOf(root, graph)).toEqual(full);
    }, 120_000);
  }

  it('a props file loses its static using', async () => {
    const { root, graph, full } = await syncIgnoredEdit(CS_SOURCES, CS_PROJECT, { 'src/Directory.Build.props': '<Project></Project>\n' });
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual([]);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a props file is removed', async () => {
    const { root, graph, full } = await syncIgnoredEdit(CS_SOURCES, CS_PROJECT, {}, { removed: ['src/Directory.Build.props'] });
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual([]);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('a permission-only edit changes which props files resolution can read', async () => {
    const root = tempRoot();
    ignoredProject(root, CS_SOURCES, CS_PROJECT);
    const graph = await index(root);
    const props = path.join(root, 'src/Directory.Build.props');
    const original = fs.statSync(props, { bigint: true });
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
    fs.chmodSync(props, 0);
    try {
      const unreadable = fs.statSync(props, { bigint: true });
      expect([unreadable.mtimeNs, unreadable.size]).toEqual([original.mtimeNs, original.size]);
      expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      await graph.sync();
      expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual([]);
    } finally {
      fs.chmodSync(props, Number(original.mode & 0o777n));
    }
    await graph.sync();
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
  }, 120_000);

  it('a project root namespace changes, then the project file is removed', async () => {
    const { root, graph, full } = await syncIgnoredEdit(VB_SOURCES, VB_PROJECTS, { 'lib/Lib.vbproj': vbproj('OtherRoot') });
    expect(callsOf(graph, 'app/Main.vb', 'RunQualified')).toEqual([]);
    expect(stateOf(root, graph)).toEqual(full);
    fs.rmSync(path.join(root, 'app/App.vbproj'));
    await graph.sync();
    const fullRoot = tempRoot();
    ignoredProject(fullRoot, VB_SOURCES, { 'lib/Lib.vbproj': vbproj('OtherRoot') }, Object.keys(VB_PROJECTS));
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('a project file edit that moves no using or namespace re-opens nothing', async () => {
    const root = tempRoot();
    ignoredProject(root, { ...CS_SOURCES, ...VB_SOURCES }, { ...CS_PROJECT, ...VB_PROJECTS });
    const graph = await index(root);
    const before = stateOf(root, graph);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, {
        'src/Fixture.csproj': csproj('<ItemGroup><PackageReference Include="Serilog" Version="4.0.0"/></ItemGroup>'),
        'src/Directory.Build.props': STATIC_USING_PROPS.replace('<ItemGroup>', '<ItemGroup><Compile Remove="obj/**"/>'),
        'lib/Lib.vbproj': vbproj('WorkerRoot').replace('</PropertyGroup>', '<OutputType>Library</OutputType></PropertyGroup>'),
      });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(stateOf(root, graph)).toEqual(before);
  }, 120_000);

  it('a VB.NET project file after the first in its folder re-opens nothing; the first does', async () => {
    const root = tempRoot();
    ignoredProject(root, VB_SOURCES, { ...VB_PROJECTS, 'lib/Second.vbproj': vbproj('SecondRoot') });
    const graph = await index(root);
    // The first `.vbproj` in directory order is the project's: name it as this filesystem lists them.
    const [first, second] = fs.readdirSync(path.join(root, 'lib')).filter((name) => name.endsWith('.vbproj'));
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { [`lib/${second}`]: vbproj('ElseRoot') });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
      write(root, { [`lib/${first}`]: vbproj('ElseRoot') });
      await graph.sync();
      expect(reopen).toHaveBeenCalledWith('vbnet');
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it.each(['added', 'removed'] as const)('the first upgraded sync follows project files %s since indexing', async edit => {
    const root = tempRoot();
    const tracked = { ...CS_SOURCES, ...VB_SOURCES };
    const projects = { ...CS_PROJECT, ...VB_PROJECTS };
    const adding = edit === 'added';
    ignoredProject(root, tracked, adding ? {} : projects, Object.keys(projects));
    const graph = await index(root);
    const calls = () => [
      callsOf(graph, 'src/CatalogSpec.cs', 'Runs'),
      callsOf(graph, 'app/Main.vb', 'RunQualified'),
      callsOf(graph, 'app/Main.vb', 'RunImported'),
    ];
    const none = [[], [], []];
    const resolved = [['src/ExpressionBuilder.cs::Call'], ['lib/Worker.vb::DoWork'], ['lib/Worker.vb::DoWork']];
    expect(calls()).toEqual(adding ? none : resolved);
    const old = Object.fromEntries(Object.entries(storedSnapshot(root)).filter(([rel]) => !/proj|props/i.test(rel)));
    const db = DatabaseConnection.open(getDatabasePath(root));
    try {
      db.getDb().prepare("UPDATE project_metadata SET value = ? WHERE key = 'module_config_snapshot'").run(JSON.stringify(old));
    } finally {
      db.close();
    }
    if (adding) write(root, projects);
    else for (const file of Object.keys(projects)) fs.rmSync(path.join(root, file));
    expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');

    await graph.sync();
    expect(calls()).toEqual(adding ? resolved : none);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
      expect(calls()).toEqual(adding ? resolved : none);
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('a project without C# or VB.NET files records no project folders', async () => {
    const root = tempRoot();
    write(root, TS_BEFORE);
    await index(root);
    expect(Object.keys(storedSnapshot(root)).filter((rel) => /proj|props/i.test(rel))).toEqual([]);
  }, 120_000);

  it('a tsconfig that extends a file named like a props file stays a TypeScript config', async () => {
    const tracked = { ...TS_BEFORE, 'tsconfig.json': JSON.stringify({ extends: './ts-base.props' }) };
    const root = tempRoot();
    ignoredProject(root, tracked, { 'ts-base.props': tsconfig('lib1') });
    let graph = await index(root);
    expect(callTargets(graph, 'bar')).toEqual(['lib1/u.ts::foo']);
    write(root, { 'ts-base.props': tsconfig('lib2') });
    expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    graph.close();
    graphs.splice(graphs.indexOf(graph), 1);
    graph = await CodeGraph.open(root);
    graphs.push(graph);
    await graph.sync();
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    const fullRoot = tempRoot();
    ignoredProject(fullRoot, tracked, { 'ts-base.props': tsconfig('lib2') });
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it.runIf(process.platform === 'linux')('a props symlink that comes to name another file with the same times, size and mode', async () => {
    const root = tempRoot();
    const other = STATIC_USING_PROPS.replace('ExpressionBuilder', 'ExpressionBuildex');
    ignoredProject(root, CS_SOURCES, { 'src/Fixture.csproj': csproj(), 'inputs/a.txt': STATIC_USING_PROPS, 'inputs/b.txt': other },
      ['src/Directory.Build.props', 'inputs/link.txt']);
    const [a, b] = ['inputs/a.txt', 'inputs/b.txt'].map((file) => path.join(root, file));
    // Two files alike in all but identity: the change time follows the clock, so set both times until it matches too.
    // After a miss, a kernel with fine-grained change times (Linux 6.13 and later) can give each retry in the same
    // clock tick a new change time, so wait past a tick before each retry.
    let alike = false;
    for (let attempt = 0; attempt < 100 && !alike; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.utimesSync(a, 1_000_000_000, 1_000_000_000);
      fs.utimesSync(b, 1_000_000_000, 1_000_000_000);
      const [sa, sb] = [a, b].map((file) => fs.statSync(file, { bigint: true }));
      alike = sa.mtimeNs === sb.mtimeNs && sa.ctimeNs === sb.ctimeNs && sa.size === sb.size && sa.mode === sb.mode && sa.ino !== sb.ino;
    }
    expect(alike).toBe(true);
    const props = path.join(root, 'src/Directory.Build.props');
    const link = path.join(root, 'inputs/link.txt');
    fs.symlinkSync('a.txt', link);
    fs.symlinkSync('../inputs/link.txt', props);
    const graph = await index(root);
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
    // A full index of the same files, with the props link and the far link pointing where `links` says.
    const fresh = async (links: Files): Promise<string[]> => {
      const fullRoot = tempRoot();
      ignoredProject(fullRoot, CS_SOURCES, { 'src/Fixture.csproj': csproj(), 'inputs/a.txt': STATIC_USING_PROPS, 'inputs/b.txt': other },
        ['src/Directory.Build.props', 'inputs/link.txt']);
      for (const [file, target] of Object.entries(links)) fs.symlinkSync(target, path.join(fullRoot, file));
      return stateOf(fullRoot, await index(fullRoot));
    };

    // The far end of the chain moves; src/ and the props link stay as they were.
    fs.rmSync(link);
    fs.symlinkSync('b.txt', link);
    expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    await graph.sync();
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual([]);
    expect(stateOf(root, graph)).toEqual(await fresh({ 'inputs/link.txt': 'b.txt', 'src/Directory.Build.props': '../inputs/link.txt' }));

    // The props link itself is replaced by one to the first file.
    fs.rmSync(props);
    fs.symlinkSync('../inputs/a.txt', props);
    await graph.sync();
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
    expect(stateOf(root, graph)).toEqual(await fresh({ 'inputs/link.txt': 'b.txt', 'src/Directory.Build.props': '../inputs/a.txt' }));
  }, 120_000);

  it('a VB.NET project file no longer first in its folder re-opens nothing when edited', async () => {
    const root = tempRoot();
    ignoredProject(root, VB_SOURCES, VB_PROJECTS, ['lib/*.vbproj']);
    const graph = await index(root);
    expect(callsOf(graph, 'app/Main.vb', 'RunQualified')).toEqual(['lib/Worker.vb::DoWork']);
    // A new project file listed first in directory order, as this filesystem lists them, displaces Lib.vbproj.
    const firstListed = (dir: string) => fs.readdirSync(path.join(dir, 'lib')).find((name) => name.endsWith('.vbproj'));
    // A filesystem that lists files in the order they were made lists Lib.vbproj after one made before it.
    const remakeLib = (dir: string) => {
      fs.rmSync(path.join(dir, 'lib/Lib.vbproj'));
      write(dir, { 'lib/Lib.vbproj': vbproj('WorkerRoot') });
    };
    let first: string | undefined;
    for (const name of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => `${letter}.vbproj`)) {
      write(root, { [`lib/${name}`]: vbproj('NewRoot') });
      if (firstListed(root) === name) {
        first = name;
        break;
      }
      fs.rmSync(path.join(root, 'lib', name));
    }
    const remade = first === undefined;
    if (remade) {
      write(root, { 'lib/A.vbproj': vbproj('NewRoot') });
      remakeLib(root);
      if (firstListed(root) === 'A.vbproj') first = 'A.vbproj';
    }
    expect(first).toBeDefined();
    await graph.sync();
    expect(callsOf(graph, 'app/Main.vb', 'RunQualified')).toEqual([]);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'lib/Lib.vbproj': vbproj('UnusedRoot') });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(callsOf(graph, 'app/Main.vb', 'RunQualified')).toEqual([]);
    // A full index of the same files, made in the same order so this filesystem lists them the same way.
    const fullRoot = tempRoot();
    ignoredProject(fullRoot, VB_SOURCES, VB_PROJECTS, ['lib/*.vbproj']);
    write(fullRoot, { [`lib/${first}`]: vbproj('NewRoot') });
    if (remade) remakeLib(fullRoot);
    write(fullRoot, { 'lib/Lib.vbproj': vbproj('UnusedRoot') });
    expect(firstListed(fullRoot)).toBe(first);
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('an edit to one C# project file reads that file again, not the unchanged project files beside it', async () => {
    const root = tempRoot();
    const siblings = Object.fromEntries([0, 1, 2].map((i) => [`src/Generated${i}.props`, '<Project></Project>\n']));
    ignoredProject(root, CS_SOURCES, { ...CS_PROJECT, ...siblings });
    const graph = await index(root);
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    const open = vi.spyOn(fs, 'openSync');
    // The project files of src/ opened for reading, by name.
    const opened = () => [...new Set(open.mock.calls.flatMap(([file, flags]) =>
      typeof file === 'string' && path.dirname(file) === path.join(root, 'src') && /\.(?:csproj|props)$/.test(file) &&
      typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 ? [path.basename(file)] : []))];
    try {
      await graph.sync();
      expect(opened()).toEqual([]);
      write(root, { 'src/Directory.Build.props': STATIC_USING_PROPS + '<!-- a comment moves no using -->\n' });
      expect(git(root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      open.mockClear();
      await graph.sync();
      expect(opened()).toEqual(['Directory.Build.props']);
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      reopen.mockRestore();
    }
    expect(callsOf(graph, 'src/CatalogSpec.cs', 'Runs')).toEqual(['src/ExpressionBuilder.cs::Call']);
  }, 120_000);
});
