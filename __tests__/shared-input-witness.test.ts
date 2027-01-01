import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createInputReader, evaluateDerived, replayInput, type InputWitness } from '../src/resolution/input-reader';
import CodeGraph from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { RetryOrRefuse } from '../src/shared/replay-refusals';
import * as snapshotOps from '../src/shared/snapshot';

vi.mock('fs', async importOriginal => ({ ...await importOriginal<typeof fs>() }));

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-input-witness-'));
  roots.push(root);
  const write = (relative: string, text: string) => {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  for (const [relative, text] of Object.entries(files)) write(relative, text);
  const witnesses: InputWitness[] = [];
  const reader = createInputReader(root, witness => { witnesses.push(witness); });
  return { root, write, witnesses, reader };
}

function sharedFixture(files: Record<string, string> | ((baseSource: string) => Record<string, string>)) {
  const { root, write } = fixture();
  const sourceClone = path.join(root, 'repository');
  const store = path.join(root, 'store');
  const checkout = path.join(root, 'checkout');
  const fresh = path.join(root, 'fresh');
  const freshAfter = path.join(root, 'fresh-after');
  const repo = 'github.com/example/input-witness';
  const repository = { repo, defaultBranch: 'main', sourceClone };
  const repoDir = path.join(store, repo);
  fs.mkdirSync(sourceClone);
  git(sourceClone, ['init', '--initial-branch=main']);
  git(sourceClone, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write('repository/.gitignore', '/node_modules/\n/.codegraph/\n');
  const tracked = typeof files === 'function' ? files(path.join(repoDir, 'source')) : files;
  for (const [relative, content] of Object.entries(tracked)) write(`repository/${relative}`, content);
  git(sourceClone, ['add', '.']);
  git(sourceClone, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture']);
  for (const worktree of [checkout, fresh, freshAfter]) git(sourceClone, ['worktree', 'add', '--detach', worktree, 'HEAD']);
  const config = path.join(root, 'config');
  write('config/codegraph/shared.json', JSON.stringify({ store, repositories: [repository] }));
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  const shared: SharedCheckout = { root: checkout, store, repository, repoDir };
  return { root, write, fresh, freshAfter, shared };
}

async function freshCallees(root: string, fromFile: string, callerName: string): Promise<string[]> {
  const graph = await CodeGraph.init(root, { index: true });
  try {
    const caller = graph.getNodesInFile(fromFile).find(node => node.name === callerName);
    expect(caller).toBeDefined();
    return graph.getOutgoingEdgesFrom([caller!.id])
      .filter(edge => edge.kind === 'calls').map(edge => graph.getNode(edge.target)!.name);
  } finally { graph.close(); }
}

/** Change only the Node answer to the named listing, after reading its real entries. */
function reverseDirectory(root: string) {
  const list = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown[];
  return vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: unknown[]) => {
    const entries = list(...args);
    return args[0] === root ? entries.reverse() : entries;
  }) as typeof fs.readdirSync);
}

it('round-trips each primitive operation and distinguishes absence from text', () => {
  const { root, reader, witnesses, write } = fixture({ 'members/a/name': 'alpha' });
  expect(reader.readText('members/a/name', { profile: 'detection', maxBytes: 5 })).toBe('alpha');
  expect(reader.kind('members/a')).toBe('directory');
  expect(reader.kind('members/a/name')).toBe('file');
  expect(reader.kind('missing')).toBe('absent');
  expect(reader.readText('missing')).toBeNull();
  expect(reader.list('members', { entries: 'directory', skip: ['target'], dot: false })).toEqual(['a']);
  const saved: InputWitness[] = JSON.parse(JSON.stringify(witnesses));
  expect(saved.map(w => w.op.op)).toEqual(['readText', 'kind', 'kind', 'kind', 'readText', 'list']);
  expect(saved.every(w => replayInput(root, w))).toBe(true);
  write('missing', 'absent');
  write('members/b/extra', 'file');
  write('members/a/name', 'too long');
  expect(saved.map(w => replayInput(root, w))).toEqual([false, true, true, false, false, false]);
});

it('dispatches every registered derived answer using only the operation in the saved witness', () => {
  const { root, reader, witnesses } = fixture({
    'App.csproj': '<Project><Using Include="Shared.Math" Static="true"/></Project>',
    'App.vbproj': '<Project><RootNamespace>Fixture.App</RootNamespace></Project>',
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/p/package.json': '{"name":"p"}',
    'Cargo.toml': '[workspace]\nmembers = ["rust"]\n',
    'rust/Cargo.toml': '[package]\nname = "fixture"\n',
    'include/header.h': '',
  });
  expect(reader.derived('csharp-project-usings', '.').staticUsings).toEqual(['Math']);
  expect(reader.derived('vb-project-info', '.')?.root).toEqual(['fixture', 'app']);
  expect(reader.derived('workspace-fingerprint', '.')?.byName.get('p')).toBe('packages/p');
  expect(reader.derived('cargo-aliases', '.').get('fixture')).toBe('rust');
  expect(reader.derived('cpp-include-dirs', '.')).toContain('include');
  expect(reader.derived('package-location', 'src/main.ts', { packageName: 'input-witness-missing' })).toBeNull();
  expect(() => evaluateDerived(reader, 'constructor' as 'vb-project-info', '.')).toThrow();
  const saved: InputWitness[] = JSON.parse(JSON.stringify(witnesses));
  expect(saved).toHaveLength(6);
  expect(saved.every(w => w.op.op === 'derived' && replayInput(root, w))).toBe(true);
});

it('keeps C# set order stable and notices when the first VB.NET project changes', () => {
  const { root, reader, witnesses } = fixture({
    'a.csproj': '<Using Include="One"/>', 'b.props': '<Using Include="Two"/>',
    'a.vbproj': '<RootNamespace>One</RootNamespace>', 'b.vbproj': '<RootNamespace>Two</RootNamespace>',
  });
  expect(reader.derived('csharp-project-usings', '.').usings).toEqual(['One', 'Two']);
  const first = reader.derived('vb-project-info', '.')?.root;
  expect(first).toEqual([fs.readdirSync(root).find(name => name.endsWith('.vbproj'))![0] === 'a' ? 'one' : 'two']);
  const reverse = reverseDirectory(root);
  expect(replayInput(root, witnesses[0]!)).toBe(true);
  expect(replayInput(root, witnesses[1]!)).toBe(false);
  expect(reader.derived('vb-project-info', '.')?.root).toEqual(first?.[0] === 'one' ? ['two'] : ['one']);
  expect(reverse).toHaveBeenCalled();
});

it('ignores an empty Cargo target folder and detects an actual new workspace member', () => {
  const { root, reader, witnesses, write } = fixture({
    'Cargo.toml': '[workspace]\nmembers = ["*"]\n',
    'provider/Cargo.toml': '[package]\nname = "provider"\n',
  });
  expect([...reader.derived('cargo-aliases', '.')]).toEqual([['provider', 'provider']]);
  fs.mkdirSync(path.join(root, 'target'));
  expect(replayInput(root, witnesses[0]!)).toBe(true);
  write('new-member/Cargo.toml', '[package]\nname = "added"\n');
  expect(replayInput(root, witnesses[0]!)).toBe(false);
  expect(reader.derived('cargo-aliases', '.').get('added')).toBe('new-member');
});

it('seals Cargo alias and workspace export precedence in the consumed order', () => {
  const { root, reader, witnesses, write } = fixture({
    'Cargo.toml': '[workspace]\nmembers = ["one", "two"]\n',
    'one/Cargo.toml': '[package]\nname = "same"\n',
    'two/Cargo.toml': '[package]\nname = "same"\n',
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/p/package.json': '{"name":"p","exports":{"./x/*":"./wide/*","./x/*.js":"./narrow/*.js"}}',
  });
  expect(reader.derived('cargo-aliases', '.').get('same')).toBe('two');
  const workspace = reader.derived('workspace-fingerprint', '.');
  expect([...workspace!.entriesByDir!.get('packages/p')!.exports!.keys()]).toEqual(['./x/*', './x/*.js']);
  write('Cargo.toml', '[workspace]\nmembers = ["two", "one"]\n');
  write('packages/p/package.json', '{"name":"p","exports":{"./x/*.js":"./narrow/*.js","./x/*":"./wide/*"}}');
  expect(replayInput(root, witnesses[0]!)).toBe(false);
  expect(replayInput(root, witnesses[1]!)).toBe(false);
  expect(reader.derived('cargo-aliases', '.').get('same')).toBe('one');
});

it('seals the bytes actually returned even when they are restored before recording', () => {
  const { root, reader, witnesses, write } = fixture({ 'local.json': 'admitted' });
  const file = path.join(root, 'local.json');
  const open = fs.openSync.bind(fs);
  const read = fs.readFileSync.bind(fs);
  let fd: number | undefined;
  vi.spyOn(fs, 'openSync').mockImplementation((filename, flags, mode) => {
    if (filename === file) write('local.json', 'transient');
    const opened = open(filename, flags, mode);
    if (filename === file) fd = opened;
    return opened;
  });
  vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    const result = read(...args);
    if (args[0] === fd) write('local.json', 'admitted');
    return result;
  }) as typeof fs.readFileSync);
  expect(reader.readText('local.json', { profile: 'detection' })).toBe('transient');
  vi.restoreAllMocks();
  expect(fs.readFileSync(file, 'utf8')).toBe('admitted');
  expect(replayInput(root, witnesses[0]!)).toBe(false);
});

it.runIf(process.platform !== 'win32')('resolves again when an ignored package link changes location without changing bytes', async () => {
  const packageName = 'react-hook-form';
  const fromFile = 'main.ts';
  const { root, fresh, freshAfter, shared, write } = sharedFixture({
    [fromFile]: "import { useForm } from 'react-hook-form';\nexport function entry() { return useForm(); }\n",
    'decoy.ts': 'export function useForm() { return 42; }\n',
  });
  const sibling = `sibling/${packageName}`;
  const registry = `registry/node_modules/${packageName}`;
  const manifestText = JSON.stringify({ name: packageName, types: 'index.d.ts', version: '1.0.0' });
  for (const dir of [sibling, registry]) {
    write(`${dir}/package.json`, manifestText);
    write(`${dir}/index.d.ts`, 'export declare function useForm(): number;\n');
  }
  function link(checkout: string, target: string): Buffer[] {
    const modules = path.join(checkout, 'node_modules');
    const installed = path.join(modules, packageName);
    fs.mkdirSync(modules, { recursive: true });
    fs.rmSync(installed, { force: true });
    fs.symlinkSync(path.join(root, target), installed, 'dir');
    expect(git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
    expect(fs.readdirSync(modules)).toEqual([packageName]);
    return ['package.json', 'index.d.ts'].map(file => fs.readFileSync(path.join(installed, file)));
  }

  const manifest = await buildBase(shared.repository.repo);
  const operation = { op: 'derived', name: 'package-location', path: fromFile, profile: 'resolver', packageName };
  const sealed = manifest.resolutionInputs.find(({ op }) => op.op === 'derived' && op.name === 'package-location' &&
    op.path === fromFile && op.packageName === packageName);
  expect(sealed?.op).toEqual(operation);
  const beforeBytes = link(shared.root, sibling);
  link(fresh, sibling);
  expect(await freshCallees(fresh, fromFile, 'entry')).toEqual(['useForm']);
  await initShared(shared);
  expect(replayInput(shared.root, sealed!)).toBe(true);

  const afterBytes = link(shared.root, registry);
  expect(afterBytes).toEqual(beforeBytes);
  link(freshAfter, registry);
  expect(await freshCallees(freshAfter, fromFile, 'entry')).toEqual([]);
  const observed: InputWitness[] = [];
  const reader = createInputReader(shared.root, witness => { observed.push(witness); });
  expect(reader.derived('package-location', fromFile, { packageName })).toBe(packageName);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.op).toEqual(operation);
  expect(observed[0]!.digest).not.toBe(sealed!.digest);
  expect(replayInput(shared.root, observed[0]!)).toBe(true);
  expect(replayInput(shared.root, sealed!)).toBe(false);
  // D5 resolver-inputs: the changed derived operation posts its input-operation key, so the sync
  // resolves its readers again instead of refusing, and the overlay matches the fresh index.
  await syncShared(shared);
  const overlay = await CodeGraph.open(shared.root, { readOnly: true });
  try {
    const caller = overlay.getNodesInFile(fromFile).find(node => node.name === 'entry');
    expect(caller).toBeDefined();
    expect(overlay.getOutgoingEdgesFrom([caller!.id], ['calls']).map(edge => overlay.getNode(edge.target)?.name)).toEqual([]);
  } finally { overlay.close(); }
}, 120_000);

it('syncs an in-scope untracked source addition that satisfies a former missing-path read', async () => {
  const { fresh, shared, write } = sharedFixture({
    'main.ts': "import { ready } from './untracked';\nexport function entry() { return ready(); }\n",
  });
  await buildBase(shared.repository.repo);
  await initShared(shared);
  write('checkout/untracked.ts', 'export function ready() { return 3; }\n');
  write('fresh/untracked.ts', 'export function ready() { return 3; }\n');
  expect(git(shared.root, ['status', '--porcelain=v1', '--untracked-files=all']).trim()).toBe('?? untracked.ts');
  expect(await freshCallees(fresh, 'main.ts', 'entry')).toEqual(['ready']);
  await syncShared(shared);
  const overlay = await CodeGraph.open(shared.root, { readOnly: true });
  try {
    const caller = overlay.getNodesInFile('main.ts').find(node => node.name === 'entry');
    expect(caller).toBeDefined();
    const targets = overlay.getOutgoingEdgesFrom([caller!.id])
      .filter(edge => edge.kind === 'calls').map(edge => overlay.getNode(edge.target)?.filePath);
    expect(targets).toEqual(['untracked.ts']);
  } finally { overlay.close(); }
}, 120_000);

it('accepts a different C# listing order through shared sync', async () => {
  const { shared } = sharedFixture({
    'src/Call.cs': 'namespace Fixture; public class Caller { public void Run() { Work(); } }',
    'src/Owner.cs': 'namespace Fixture; public static class Owner { public static void Work() {} }',
    'src/App.csproj': '<Project><Using Include="Fixture.Owner" Static="true"/></Project>',
    'src/Other.props': '<Project><Using Include="Other.Namespace"/></Project>',
  });
  const manifest = await buildBase(shared.repository.repo);
  const witness = manifest.resolutionInputs.find(({ op }) => op.op === 'derived' &&
    op.name === 'csharp-project-usings' && op.path === 'src');
  expect(witness).toBeDefined();
  const generation = await initShared(shared);
  const reverse = reverseDirectory(path.join(shared.root, 'src'));
  expect(await syncShared(shared)).toBe(generation);
  expect(reverse.mock.calls.some(([folder]) => folder === path.join(shared.root, 'src'))).toBe(true);
  expect(replayInput(shared.root, witness!)).toBe(true);
  const overlay = await CodeGraph.open(shared.root, { readOnly: true });
  try {
    const caller = overlay.getNodesInFile('src/Call.cs').find(node => node.name === 'Run');
    expect(caller).toBeDefined();
    expect(overlay.getOutgoingEdgesFrom([caller!.id], ['calls']).map(edge => overlay.getNode(edge.target)?.name)).toEqual(['Work']);
  } finally { overlay.close(); }
}, 120_000);

it('seals the original bytes for byte-oriented consumers even when UTF-8 decoding is equal', () => {
  const { root, reader, witnesses } = fixture();
  const file = path.join(root, 'binary-source');
  fs.writeFileSync(file, Buffer.from([0xff]));
  expect(reader.readText('binary-source')).toBe('\uFFFD');
  fs.writeFileSync(file, Buffer.from([0xfe]));
  expect(reader.readText('binary-source')).toBe('\uFFFD');
  expect(witnesses).toHaveLength(2);
  expect(witnesses[0]!.digest).not.toBe(witnesses[1]!.digest);
  expect(replayInput(root, witnesses[0]!)).toBe(false);
});

it('gives each nested read the parent sequence and thread in the input trace', () => {
  const { root, write } = fixture({ 'App.csproj': '<Project><Using Include="Shared"/></Project>' });
  write('trace.jsonl', '');
  const trace = path.join(root, 'trace.jsonl');
  vi.stubEnv('CODEGRAPH_INPUT_TRACE', trace);
  const witnesses: InputWitness[] = [];
  const reader = createInputReader(root, witness => { witnesses.push(witness); });
  reader.derived('csharp-project-usings', '.');
  expect(witnesses).toHaveLength(1);
  const rows = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const parent = rows.find(row => row.op === 'derived');
  expect(parent).toMatchObject({ path: '.', profile: 'resolver', parent: null, recorded: true, digest: witnesses[0]!.digest });
  const children = rows.filter(row => row.parent === parent.seq);
  expect(children).toEqual([
    expect.objectContaining({ pid: parent.pid, threadId: parent.threadId, op: 'list', path: '.', recorded: false }),
    expect.objectContaining({ pid: parent.pid, threadId: parent.threadId, op: 'readText', path: 'App.csproj', recorded: false }),
  ]);
});

it.runIf(process.platform !== 'win32').each(['{"exclude":["hidden/"],"webRoot":"public"}', null])(
  'rejects captured project config %s when both source snapshots see different bytes', async original => {
    const changed = '{"exclude":["other/"],"webRoot":"other"}';
    const { shared } = sharedFixture({
      ...(original === null ? {} : { 'codegraph.json': original }),
      'main.ts': 'export function visible() { return 1; }\n',
    });
    const configFile = path.join(shared.repoDir, 'source', 'codegraph.json');
    const snapshot = snapshotOps.snapshot;
    let captures = 0;
    vi.spyOn(snapshotOps, 'snapshot').mockImplementation((root, priorTextRead) => {
      captures++;
      if (captures === 1) fs.writeFileSync(configFile, changed);
      const captured = snapshot(root, priorTextRead);
      if (captures === 2) {
        if (original === null) fs.unlinkSync(configFile);
        else fs.writeFileSync(configFile, original);
      }
      return captured;
    });
    // Ruling 136 §5: the checkout changed during the build, which refuses and publishes nothing (B1Lead, tax8).
    const refused = await buildBase(shared.repository.repo).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(RetryOrRefuse);
    expect(refused).toMatchObject({ reason: 'checkout-changed-during-sync', condition: 'concurrent-change',
      cause: expect.objectContaining({ message: 'Source input changed before parsing or resolution: codegraph.json' }) });
    expect(captures).toBe(1);
    expect(fs.existsSync(path.join(shared.repoDir, 'newest'))).toBe(false);
  });

it.runIf(process.platform !== 'win32')('a literal PHP include that only resolves inside the base root resolves nowhere after a keyed first init', async () => {
  const { fresh, shared } = sharedFixture(baseSource => ({
    'main.php': `<?php require '${path.join(baseSource, 'lib.php')}';`,
    'lib.php': '<?php function included() {}',
  }));
  const manifest = await buildBase(shared.repository.repo);
  const query = `SELECT target.file_path AS file FROM edges
    JOIN nodes source ON source.id = edges.source
    JOIN nodes target ON target.id = edges.target
    WHERE edges.kind = 'imports' AND source.file_path = 'main.php'`;
  const { db } = createDatabase(path.join(shared.repoDir, 'bases', manifest.generation, 'codegraph.db'), { readOnly: true });
  try {
    expect(db.prepare(query).all()).toEqual([{ file: 'lib.php' }]);
  } finally { db.close(); }
  const graph = await CodeGraph.init(fresh, { index: true });
  try {
    const callers = graph.getNodesInFile('main.php').map(node => node.id);
    expect(graph.getOutgoingEdgesFrom(callers, ['imports'])).toEqual([]);
  } finally { graph.close(); }
  const literal = path.join(shared.repoDir, 'source', 'lib.php');
  const witness = manifest.resolutionInputs.find(({ op }) => op.op === 'kind' && op.path === literal);
  expect(witness).toBeDefined();
  expect(replayInput(shared.root, witness!)).toBe(false);
  // The base resolver input reads otherwise in this checkout, so the first init replays keyed from
  // the base (review M2 of the resolver-inputs port): the include resolves nowhere, as in a fresh index.
  await initShared(shared);
  const overlay = await CodeGraph.open(shared.root, { readOnly: true });
  try {
    const callers = overlay.getNodesInFile('main.php').map(node => node.id);
    expect(callers).not.toEqual([]);
    expect(overlay.getOutgoingEdgesFrom(callers, ['imports'])).toEqual([]);
  } finally { overlay.close(); }
}, 120_000);
