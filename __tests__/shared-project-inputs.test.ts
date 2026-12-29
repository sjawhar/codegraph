import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';

const cli = path.resolve(process.env.CODEGRAPH_SHARED_CHECKOUT_DIST ?? 'dist', 'bin', 'codegraph.js');
const repo = 'github.com/example/shared-project-inputs';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

function expectSuccess(result: SpawnSyncReturns<string>): string {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}

function expectNeedsRebase(result: SpawnSyncReturns<string>, input: string): void {
  expect(result.error).toBeUndefined();
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(1);
  expect(output).toContain('needs-rebase');
  expect(output).toContain(input);
}

function fixture(files: Record<string, string>, ignored: string[]) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-project-inputs-'));
  roots.push(tmp);
  const source = path.join(tmp, 'source');
  const checkout = path.join(tmp, 'checkout');
  const freshBefore = path.join(tmp, 'fresh-before');
  const freshAfter = path.join(tmp, 'fresh-after');
  const store = path.join(tmp, 'store');
  const baseDirectory = path.join(store, repo, 'source');
  const sharedConfig = path.join(tmp, 'shared');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main', source);
  git('-C', source, 'remote', 'add', 'origin', `https://${repo}.git`);
  writeFiles(source, {
    ...files,
    '.gitignore': `/.codegraph/\n${ignored.map((file) => `/${file}\n`).join('')}`,
  });
  git('-C', source, 'add', '.');
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
  fs.mkdirSync(path.dirname(baseDirectory), { recursive: true });
  for (const cwd of [baseDirectory, checkout, freshBefore, freshAfter]) {
    git('-C', source, 'worktree', 'add', '--detach', cwd, 'HEAD');
  }
  writeFiles(sharedConfig, {
    'codegraph/shared.json': JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }),
  });
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: cwd === freshBefore || cwd === freshAfter ? path.join(tmp, 'standalone') : sharedConfig,
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1',
    },
  });
  const expectClean = (cwd: string, ...names: string[]) => {
    for (const file of names) expect(git('-C', cwd, 'check-ignore', '--', file)).toBe(file);
    expect(git('-C', cwd, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  };
  const attach = () => {
    expectSuccess(run(source, 'base', 'build', '--repo', repo));
    expectSuccess(run(checkout, 'init', '--yes', '--local-only'));
  };
  const index = (cwd: string) => expectSuccess(run(cwd, 'init', '--yes', '--local-only'));
  const read = (cwd: string, name: string, file: string) => run(cwd, 'callees', name, '--file', file, '--json');
  const callees = (cwd: string, name: string, file: string) => {
    const { targets, callees } = JSON.parse(expectSuccess(read(cwd, name, file))) as {
      targets: { name: string }[];
      callees: { name: string; filePath: string }[];
    };
    expect(targets).toEqual(expect.arrayContaining([expect.objectContaining({ name })]));
    return callees.map(({ name: target, filePath }) => [target, filePath]);
  };
  return { baseDirectory, checkout, freshBefore, freshAfter, attach, index, run, read, callees, expectClean };
}

const vbSources = {
  'app/Main.vb': `Public Class AppMain
    Public Sub RunQualified(ByVal worker As WorkerRoot.Services.Worker)
        worker.DoWork()
    End Sub
    Public Sub RunImported(ByVal worker As Worker)
        worker.DoWork()
    End Sub
End Class
`,
  'lib/Worker.vb': `Namespace Services
    Public Class Worker
        Public Sub DoWork()
        End Sub
    End Class
End Namespace
`,
  'other/Worker.vb': `Namespace OtherServices
    Public Class Worker
        Public Sub DoWork()
        End Sub
    End Class
End Namespace
`,
};
const appProject = 'app/App.vbproj';
const libProject = 'lib/Lib.vbproj';
const vbProjects = {
  [appProject]: '<Project><ItemGroup><Import Include="WorkerRoot.Services"/></ItemGroup></Project>\n',
  [libProject]: '<Project><PropertyGroup><RootNamespace>WorkerRoot</RootNamespace></PropertyGroup></Project>\n',
};
const vbCaller = 'app/Main.vb';
const vbMethods = ['RunQualified', 'RunImported'];
const vbCallee = [['DoWork', 'lib/Worker.vb']];

test.runIf(process.platform === 'linux')('shared sync refuses new ignored VB.NET project files that change call resolution', () => {
  const f = fixture(vbSources, Object.keys(vbProjects));
  f.attach();
  f.index(f.freshBefore);
  for (const method of vbMethods) {
    expect(f.callees(f.freshBefore, method, vbCaller)).toEqual([]);
    expect(f.callees(f.checkout, method, vbCaller)).toEqual([]);
  }

  for (const cwd of [f.checkout, f.freshAfter]) {
    writeFiles(cwd, vbProjects);
    f.expectClean(cwd, ...Object.keys(vbProjects));
  }
  f.index(f.freshAfter);
  for (const method of vbMethods) expect(f.callees(f.freshAfter, method, vbCaller)).toEqual(vbCallee);

  expectNeedsRebase(f.run(f.checkout, 'sync'), 'app');
  for (const method of vbMethods) expectNeedsRebase(f.read(f.checkout, method, vbCaller), 'app');

  for (const file of Object.keys(vbProjects)) fs.unlinkSync(path.join(f.checkout, file));
  expectSuccess(f.run(f.checkout, 'sync'));
  expect(f.callees(f.checkout, 'RunQualified', vbCaller)).toEqual([]);
}, 90_000);

test.runIf(process.platform === 'linux')('shared sync refuses an unreadable VB.NET project file without blocking', () => {
  const f = fixture(vbSources, Object.keys(vbProjects));
  for (const cwd of [f.baseDirectory, f.checkout, f.freshBefore, f.freshAfter]) {
    writeFiles(cwd, vbProjects);
    f.expectClean(cwd, ...Object.keys(vbProjects));
  }
  f.attach();
  f.index(f.freshBefore);
  expect(f.callees(f.freshBefore, 'RunQualified', vbCaller)).toEqual(vbCallee);
  expect(f.callees(f.checkout, 'RunQualified', vbCaller)).toEqual(vbCallee);

  for (const cwd of [f.checkout, f.freshAfter]) {
    const file = path.join(cwd, libProject);
    fs.unlinkSync(file);
    execFileSync('mkfifo', [file]);
    f.expectClean(cwd, libProject);
  }
  f.index(f.freshAfter);
  expect(f.callees(f.freshAfter, 'RunQualified', vbCaller)).toEqual([]);
  expectNeedsRebase(f.run(f.checkout, 'sync'), 'lib');
  expectNeedsRebase(f.read(f.checkout, 'RunQualified', vbCaller), 'lib');

  fs.unlinkSync(path.join(f.checkout, libProject));
  writeFiles(f.checkout, { [libProject]: vbProjects[libProject] });
  expectSuccess(f.run(f.checkout, 'sync'));
  expect(f.callees(f.checkout, 'RunQualified', vbCaller)).toEqual(vbCallee);
}, 90_000);

test.runIf(process.platform === 'linux')('shared sync refuses reordered workspace export patterns that change call resolution', () => {
  const member = 'members/pkg/package.json';
  const importer = 'src/main.ts';
  const wide = 'members/pkg/wide/a.js';
  const narrow = 'members/pkg/narrow/a.js';
  const files: Record<string, string> = {
    'package.json': '{"name":"project-inputs","workspaces":["members/*"]}\n',
    [importer]: "import { choose } from 'pkg/x/a.js';\nexport function runChoice() { return choose(); }\n",
    [wide]: 'export function choose() { return 1; }\n',
    [narrow]: 'export function choose() { return 2; }\n',
  };
  // The package sits outside Fabric's conventional workspace roots. Fill the
  // framework dependency sample so it also skips the member's raw text.
  for (let i = 0; i < 24; i++) {
    const dir = `app${String(i).padStart(2, '0')}`;
    files[`${dir}/package.json`] = '{}\n';
    files[`${dir}/entry.ts`] = `export const fixture${i} = ${i};\n`;
  }
  const f = fixture(files, [member]);
  const wideFirst = '{"name":"pkg","exports":{"./x/*":"./wide/*","./x/*.js":"./narrow/*.js"}}\n';
  const narrowFirst = '{"name":"pkg","exports":{"./x/*.js":"./narrow/*.js","./x/*":"./wide/*"}}\n';
  for (const cwd of [f.baseDirectory, f.checkout, f.freshBefore]) {
    writeFiles(cwd, { [member]: wideFirst });
    f.expectClean(cwd, member);
  }
  f.attach();
  f.index(f.freshBefore);
  expect(f.callees(f.freshBefore, 'runChoice', importer)).toEqual([['choose', wide]]);
  expect(f.callees(f.checkout, 'runChoice', importer)).toEqual([['choose', wide]]);

  for (const cwd of [f.checkout, f.freshAfter]) {
    writeFiles(cwd, { [member]: narrowFirst });
    f.expectClean(cwd, member);
  }
  f.index(f.freshAfter);
  expect(f.callees(f.freshAfter, 'runChoice', importer)).toEqual([['choose', narrow]]);
  expectNeedsRebase(f.run(f.checkout, 'sync'), 'workspace package manifests');
  expectNeedsRebase(f.read(f.checkout, 'runChoice', importer), 'workspace package manifests');

  writeFiles(f.checkout, { [member]: wideFirst });
  expectSuccess(f.run(f.checkout, 'sync'));
  expect(f.callees(f.checkout, 'runChoice', importer)).toEqual([['choose', wide]]);
}, 90_000);
