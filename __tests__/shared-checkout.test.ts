import { execFile, execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, expect } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { AMBIGUOUS_NAME_CEILING } from '../src/resolution/semantic-settings';
import { holdLock } from '../src/shared/files';
import { openSharedIndex, refusalMarkerPath } from '../src/shared/store';

const cli = path.resolve('dist/bin/codegraph.js');
const repo = 'github.com/example/shared-checkout';

function setMetadata(database: string, key: string, value: string): void {
  const { db } = createDatabase(database);
  try {
    expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(value, key).changes).toBe(1);
  } finally { db.close(); }
}

async function runContending(root: string, tools: string, env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
  fs.mkdirSync(tools, { recursive: true });
  const events = [path.join(tools, 'first'), path.join(tools, 'second')];
  for (const file of events) fs.writeFileSync(file, '');
  const realFlock = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(tools, 'flock'), `#!/bin/sh
case "$(readlink /proc/self/fd/3)" in
  */shared-init.lock)
    case "$1" in
      -xn)
        "$FIXTURE_FLOCK" "$@"
        result=$?
        printf 'attempt' > "$FIXTURE_EVENTS"
        exit "$result";;
      *) printf 'attempt' > "$FIXTURE_EVENTS";;
    esac;;
esac
exec "$FIXTURE_FLOCK" "$@"
`, { mode: 0o700 });
  const release = holdLock(path.join(root, '.codegraph', 'shared-init.lock'), 'exclusive');
  const gate = Promise.withResolvers<void>();
  const attempted = (file: string) => fs.readFileSync(file, 'utf8') === 'attempt';
  const check = () => { if (events.every(attempted)) gate.resolve(); };
  const watches = events.map(file => fs.watch(file, check));
  const workers = events.map(file => {
    const done = Promise.withResolvers<{ error: Error | null; stdout: string; stderr: string }>();
    execFile(process.execPath, [cli, ...args], {
      cwd: root, timeout: 45_000, encoding: 'utf8',
      env: { ...env, PATH: `${tools}:${env.PATH}`, FIXTURE_FLOCK: realFlock, FIXTURE_EVENTS: file },
    }, (error, stdout, stderr) => {
      if (!attempted(file)) gate.reject(new Error(`Command never attempted the checkout lock: ${stdout}${stderr}`));
      else check();
      done.resolve({ error, stdout, stderr });
    });
    return done.promise;
  });
  try {
    await gate.promise;
  } finally {
    for (const watch of watches) watch.close();
    release();
    for (const { error, stdout, stderr } of await Promise.all(workers)) {
      expect.soft(error, stdout + stderr).toBeNull();
    }
  }
}

test.runIf(process.platform === 'linux')('a configured checkout cannot use or create a standalone index', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-checkout-'));
  try {
    const home = path.join(tmp, 'home');
    const root = path.join(tmp, 'worktree');
    const store = path.join(tmp, 'store');
    const config = path.join(home, '.config', 'codegraph');
    fs.mkdirSync(root);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', 'git@github.com:example/shared-checkout.git');
    fs.writeFileSync(path.join(root, 'main.ts'), 'export function sharedFixture() { return 1; }\n');
    git('add', 'main.ts');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    const environment = (shared: boolean) => ({ ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: shared ? store : '', CODEGRAPH_TELEMETRY: '0',
      CODEGRAPH_AMBIGUOUS_NAME_CEILING: String(AMBIGUOUS_NAME_CEILING), NO_COLOR: '1' });
    const run = (shared: boolean, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 45_000, env: environment(shared),
    });
    const legacy = run(false, 'init', '--yes', '--local-only');
    expect(legacy.status, legacy.stderr).toBe(0);
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store: path.join(tmp, 'unused'), repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));
    const missing = run(true, 'status', '--json');
    expect(missing.status, missing.stderr).toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({ initialized: false, mode: 'shared', state: 'base-missing', repo, store });
    for (const args of [['init', '--yes'], ['sync'], ['index'], ['query', 'sharedFixture']]) {
      const missing = run(true, ...args);
      expect(missing.status).toBe(1);
      expect(missing.stdout + missing.stderr).toContain('base-missing');
    }
    const base = run(true, 'base', 'build', '--repo', repo);
    expect(base.status, base.stderr).toBe(0);
    const before = fs.statSync(path.join(root, '.codegraph', 'codegraph.db'));
    await runContending(root, path.join(tmp, 'init-tools'), environment(true), ['init', '--yes']);
    const overlays = fs.readdirSync(path.join(root, '.codegraph')).filter(name => /^overlay-.*\.db$/.test(name));
    expect.soft(overlays).toHaveLength(1);
    if (!overlays.length) {
      const initialized = run(true, 'init', '--yes');
      expect(initialized.status, initialized.stderr).toBe(0);
    }
    await runContending(root, path.join(tmp, 'sync-tools'), environment(true), ['sync']);
    const file = path.join(root, 'main.ts');
    const original = fs.readFileSync(file, 'utf8');
    const preload = path.join(tmp, 'edit-at-verification-end.cjs');
    const receipt = path.join(tmp, 'edit-at-verification-end.receipt');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      globalThis[Symbol.for('codegraph.harness.verification-window')] = ({ window, edge }) => {
        if (window === 'initial-verification' && edge === 'end') {
          if (process.env.CODEGRAPH_TEST_RACE_INDEX) {
            require('node:child_process').execFileSync('git', ['rm', '--cached', '--', 'main.ts']);
            fs.writeFileSync(${JSON.stringify(receipt)}, 'staged');
          } else {
            fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(original.replace('sharedFixture', 'racingFixture'))});
            fs.writeFileSync(${JSON.stringify(receipt)}, 'edited');
          }
        }
      };
    `);
    const edited = spawnSync(process.execPath, [cli, 'sync'], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...environment(true), NODE_OPTIONS: `--require=${preload}`, CODEGRAPH_HARNESS_FAULT: '{}' },
    });
    expect(fs.readFileSync(receipt, 'utf8')).toBe('edited');
    expect(Buffer.byteLength(fs.readFileSync(file, 'utf8'))).toBe(Buffer.byteLength(original));
    expect(edited.status, edited.stdout + edited.stderr).toBe(1);
    expect(run(true, 'query', 'sharedFixture', '--json').status).toBe(1);
    fs.writeFileSync(file, original);
    const resynced = run(true, 'sync');
    expect(resynced.status, resynced.stdout + resynced.stderr).toBe(0);
    const stagedEdit = spawnSync(process.execPath, [cli, 'sync'], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...environment(true), NODE_OPTIONS: `--require=${preload}`, CODEGRAPH_HARNESS_FAULT: '{}',
        CODEGRAPH_TEST_RACE_INDEX: '1' },
    });
    expect(fs.readFileSync(receipt, 'utf8')).toBe('staged');
    expect(stagedEdit.status, stagedEdit.stdout + stagedEdit.stderr).toBe(1);
    expect(stagedEdit.stderr).toContain('Checkout changed during overlay publication: Git index');
    git('reset', '-q', 'HEAD', '--', 'main.ts');
    expect(run(true, 'sync').status).toBe(0);
    const otherPolicy = spawnSync(process.execPath, [cli, 'init', '--yes'], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...environment(true), CODEGRAPH_AMBIGUOUS_NAME_CEILING: AMBIGUOUS_NAME_CEILING === 1 ? '2' : '1' },
    });
    expect(otherPolicy.status, otherPolicy.stdout + otherPolicy.stderr).toBe(1);
    expect(otherPolicy.stdout + otherPolicy.stderr).toContain('incompatible');
    expect(fs.statSync(path.join(root, '.codegraph', 'codegraph.db')).mtimeMs).toBe(before.mtimeMs);
    const repoDir = path.join(store, repo);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    const donor = path.join(repoDir, 'bases', generation, 'codegraph.db');
    fs.chmodSync(donor, 0o600);
    try {
      setMetadata(donor, 'shared_repo', 'github.com/example/wrong-donor');
      const sync = run(true, 'sync');
      expect.soft(sync.status, sync.stdout + sync.stderr).toBe(1);
      expect.soft(sync.stdout + sync.stderr).toContain('incompatible');
    } finally {
      setMetadata(donor, 'shared_repo', repo);
      fs.chmodSync(donor, 0o400);
    }
    const removed = run(true, 'uninit', '--force');
    expect(removed.status, removed.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, '.codegraph', 'codegraph.db'))).toBe(true);
    const src = path.join(root, 'main.ts');
    const st = fs.statSync(src);
    fs.writeFileSync(src, 'export function sharedFixture() { return 2; }\n');
    fs.utimesSync(src, st.atime, st.mtime);
    const changed = run(true, 'init', '--yes');
    expect(changed.status, changed.stdout + changed.stderr).toBe(0);
    // Source builds do not bundle the native scorer. Open the same pair the CLI
    // verified and test the logical graph; the release harness also runs search.
    const descriptor = { root, repoDir, store, repository: { repo, defaultBranch: 'main', sourceClone: root } };
    const readOverlay = (differences: number, present: boolean, refusal?: string) => {
      const { connection, status } = openSharedIndex(descriptor, 'verify');
      try {
        expect(status).toMatchObject({ state: 'ready', differences });
        expect(status.refusal).toBe(refusal);
        expect(connection).not.toBeNull();
        const found = connection!.getDb().prepare('SELECT file_path FROM nodes WHERE name = ?').all('localOnlySymbol');
        expect(found).toEqual(present ? [{ file_path: 'added.ts' }] : []);
      } finally { connection?.close(); }
    };
    readOverlay(1, false);
    const overlayFile = path.join(root, '.codegraph', overlays[0]!);
    const journal = `${overlayFile}-journal`;
    const journalWriter = spawnSync(process.execPath, ['-e', `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA journal_mode=DELETE; PRAGMA cache_size=1; PRAGMA cache_spill=1; BEGIN IMMEDIATE');
const write = db.prepare('INSERT INTO project_metadata VALUES (?, ?, 0)');
for (let i = 0; i < 300; i++) write.run('interrupted-' + i, 'x'.repeat(4096));
process.kill(process.pid, 'SIGKILL');
`, overlayFile], { encoding: 'utf8', timeout: 45_000, env: environment(true) });
    expect(journalWriter.signal, journalWriter.stderr).toBe('SIGKILL');
    expect(fs.statSync(journal).size).toBeGreaterThan(512);
    const healed = run(true, 'sync');
    expect(healed.status, healed.stdout + healed.stderr).toBe(0);
    expect(fs.existsSync(journal)).toBe(false);
    readOverlay(1, false);
    const added = path.join(root, 'added.ts');
    fs.writeFileSync(added, 'export function localOnlySymbol() { return 0; }\n');
    const editBeforePublication = path.join(tmp, 'edit-before-publication.cjs');
    fs.writeFileSync(editBeforePublication, `
const fs = require('node:fs');
globalThis[Symbol.for('codegraph.harness.verification-window')] = ({ window, edge }) => {
  if (window === 'late-revalidation' && edge === 'start') {
    fs.writeFileSync('racing.ts', 'export function racing() { return 3; }');
  }
};
`);
    const raced = spawnSync(process.execPath, [cli, 'sync'], {
      cwd: root, encoding: 'utf8', timeout: 45_000, env: {
        ...environment(true), NODE_OPTIONS: `--require=${editBeforePublication}`,
        CODEGRAPH_HARNESS_FAULT: '{}',
      },
    });
    expect(raced.status).toBe(1);
    const raceReason = 'Checkout changed during overlay build: racing.ts';
    expect(raced.stdout + raced.stderr).toContain(`needs-rebase: ${raceReason}`);
    expect(fs.existsSync(refusalMarkerPath(overlayFile))).toBe(false);
    readOverlay(1, false, raceReason);
    const refused = run(true, 'query', 'sharedFixture', '--json');
    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain(raceReason);
    fs.unlinkSync(path.join(root, 'racing.ts'));
    const heldAddition = path.join(tmp, 'added.ts');
    fs.renameSync(added, heldAddition);
    const recovered = run(true, 'sync');
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    readOverlay(1, false);
    fs.renameSync(heldAddition, added);
    const killBeforePublish = path.join(tmp, 'kill-before-publish.cjs');
    fs.writeFileSync(killBeforePublish, `
const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (/[/\\\\]overlay-[a-f0-9]+\\.db$/.test(to)) process.kill(process.pid, 'SIGKILL');
  return rename(from, to);
};
`);
    const interrupted = spawnSync(process.execPath, [cli, 'sync'], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...environment(true), NODE_OPTIONS: `--require=${killBeforePublish}` },
    });
    expect(interrupted.status).not.toBe(0);
    readOverlay(1, false);
    const local = path.join(root, '.codegraph');
    const abandoned = fs.readdirSync(local).filter(name => name.startsWith('.overlay-'));
    expect(abandoned).toHaveLength(1);
    const unrelated = path.join(local, '.overlay-keepMe');
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(unrelated, 'note'), 'keep');
    const synced = run(true, 'sync');
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    readOverlay(2, true);
    expect(fs.existsSync(path.join(local, abandoned[0]!))).toBe(false);
    expect(fs.readFileSync(path.join(unrelated, 'note'), 'utf8')).toBe('keep');
    fs.unlinkSync(added);
    fs.writeFileSync(src, 'export function sharedFixture() { return 1; }\n');
    const reverted = run(true, 'sync');
    expect(reverted.status, reverted.stdout + reverted.stderr).toBe(0);
    readOverlay(0, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);

test.runIf(process.platform === 'linux')('shared sync publishes an unrelated edit with an oversized generated Go file', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-go-oversize-'));
  try {
    const root = path.join(temporary, 'checkout');
    const config = path.join(temporary, 'config');
    const store = path.join(temporary, 'store');
    const write = (file: string, content: string) => {
      const full = path.join(root, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    write('go.mod', 'module example.com/app\n\ngo 1.22\n');
    write('api/types.go', 'package api\ntype Meta struct{}\nfunc (*Meta) String() string { return "" }\ntype Pod struct { Meta }\n');
    const generated = 'api/generated.pb.go';
    write(generated, `package api\nfunc (*Pod) String() string { return "" }\n/*${' '.repeat(4 * 1024 * 1024)}*/\n`);
    expect(fs.statSync(path.join(root, generated)).size).toBe(4_194_363);
    write('client/caller.go', 'package client\nimport "example.com/app/api"\nfunc caller(pod *api.Pod) string { return pod.String() }\n');
    const environment = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: environment, stdio: 'pipe' });
    git('init', '-q', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture');
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));

    const run = (shared: boolean, ...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: root, encoding: 'utf8', timeout: 45_000,
        env: { ...environment, XDG_CONFIG_HOME: shared ? config : path.join(temporary, 'fresh-config'),
          CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: shared ? store : '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    run(true, 'base', 'build', '--repo', repo);
    run(true, 'init', '--yes');
    // Source builds lack the bundled search extension needed by shared CLI
    // reads. Inspect the published pair through the same verifier as sync.
    const checkout = { root, repoDir: path.join(store, repo), store,
      repository: { repo, defaultBranch: 'main', sourceClone: root } };
    const before = openSharedIndex(checkout, 'verify');
    before.connection?.close();
    expect(before.status).toMatchObject({ mode: 'shared', state: 'ready', differences: 0 });
    expect(before.status.generation).toEqual(expect.any(String));

    const added = 'other/irrelevant.go';
    write(added, 'package other\nfunc Irrelevant() {}\n');
    run(true, 'sync');
    const published = openSharedIndex(checkout, 'verify');
    const callerEdges = `SELECT t.name AS name, t.file_path AS file, e.kind, e.line, e.col
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE s.file_path = 'client/caller.go' AND s.name = 'caller' ORDER BY e.kind, e.line, e.col, t.id`;
    try {
      expect(published.status).toMatchObject({
        mode: 'shared', state: 'ready', generation: before.status.generation, differences: 1,
      });
      expect(published.status.refusal).toBeUndefined();
      if (!published.connection) throw new Error('Published overlay did not open');
      const db = published.connection.getDb();
      expect(db.prepare('SELECT path FROM files WHERE path = ?').get(added)).toEqual({ path: added });
      const sharedEdges = db.prepare(callerEdges).all();
      expect(sharedEdges).toEqual([
        expect.objectContaining({ name: 'Pod', file: 'api/types.go', kind: 'references' }),
      ]);
      expect(run(false, 'init', '--yes', '--local-only')).toMatch(/over the .*size limit.*api\/generated\.pb\.go/);
      const fresh = createDatabase(path.join(root, '.codegraph', 'codegraph.db'), { readOnly: true }).db;
      try { expect(fresh.prepare(callerEdges).all()).toEqual(sharedEdges); } finally { fresh.close(); }
    } finally { published.connection?.close(); }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}, 85_000);

test.runIf(process.platform === 'linux')('shared init refuses installed packages and untracked config inputs outside the base', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-inputs-'));
  try {
    const source = path.join(tmp, 'source');
    const home = path.join(tmp, 'home');
    const config = path.join(home, '.config', 'codegraph');
    const store = path.join(tmp, 'store');
    fs.mkdirSync(source);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    fs.writeFileSync(path.join(source, '.gitignore'), 'node_modules/\ncodegraph.json\ngenerated.ts\n');
    fs.writeFileSync(path.join(source, 'tsconfig.json'), '{"extends":"../base-options.json"}\n');
    fs.writeFileSync(path.join(source, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(source, 'caller.ts'), [
      "import { parseToken } from 'tokenlib';",
      "import { generated } from './generated';",
      "export function useIt() { return parseToken('x') + generated(); }",
    ].join('\n'));
    fs.writeFileSync(path.join(source, 'definition.ts'), 'export function parseToken(s: string) { return s; }\n');
    const external = path.join(tmp, 'external.ts');
    fs.writeFileSync(external, 'export function beforeLink() { return 1; }\n');
    fs.symlinkSync(external, path.join(source, 'linked.ts'));
    git('add', '.gitignore', 'tsconfig.json', 'package.json', 'caller.ts', 'definition.ts', 'linked.ts');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const runWithEnv = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1', ...extra },
    });
    const run = (cwd: string, ...args: string[]) => runWithEnv(cwd, args);
    const built = run(source, 'base', 'build', '--repo', repo);
    expect(built.status, built.stderr).toBe(0);
    const parent = path.join(tmp, 'parent');
    const local = path.join(tmp, 'local');
    const child = path.join(parent, 'child');
    const configOnly = path.join(tmp, 'config');
    const aliasParent = path.join(tmp, 'alias-parent');
    const alias = path.join(aliasParent, 'alias');
    const unrelated = path.join(tmp, 'unrelated');
    const generated = path.join(tmp, 'generated');
    fs.mkdirSync(parent);
    fs.mkdirSync(aliasParent);
    git('worktree', 'add', '--detach', local, 'HEAD');
    git('worktree', 'add', '--detach', child, 'HEAD');
    git('worktree', 'add', '--detach', configOnly, 'HEAD');
    git('worktree', 'add', '--detach', alias, 'HEAD');
    git('worktree', 'add', '--detach', unrelated, 'HEAD');
    git('worktree', 'add', '--detach', generated, 'HEAD');
    const unrelatedPackage = path.join(unrelated, 'node_modules', 'unused-package');
    fs.mkdirSync(unrelatedPackage, { recursive: true });
    fs.writeFileSync(path.join(unrelatedPackage, 'package.json'), '{"name":"unused-package"}\n');
    fs.writeFileSync(path.join(generated, 'generated.ts'), 'export function generated() { return 1; }\n');
    for (const directory of [local, parent]) {
      const pkg = path.join(directory, 'node_modules', 'tokenlib');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"tokenlib","version":"1.0.0"}\n');
    }
    fs.writeFileSync(path.join(configOnly, 'codegraph.json'), '{"webRoot":"public"}\n');
    fs.writeFileSync(path.join(aliasParent, 'base-options.json'), '{"compilerOptions":{"baseUrl":".","paths":{"tokenlib":["./definition"]}}}\n');
    for (const checkout of [local, child, configOnly, alias, generated]) {
      expect(git('-C', checkout, 'status', '--porcelain')).toBe('');
      const refused = run(checkout, 'init', '--yes');
      expect(refused.status, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stdout + refused.stderr, checkout).toContain('needs-rebase');
      expect(fs.existsSync(path.join(checkout, '.codegraph')), checkout).toBe(false);
    }
    const accepted = run(unrelated, 'init', '--yes');
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const installed = path.join(unrelated, 'node_modules', 'tokenlib');
    fs.mkdirSync(installed);
    fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"tokenlib"}\n');
    const indexDir = path.join(unrelated, '.codegraph');
    const overlayName = fs.readdirSync(indexDir).find(name => /^overlay-.*\.db$/.test(name));
    expect(overlayName).toBeDefined();
    const overlay = path.join(indexDir, overlayName!);
    const reason = 'needs-rebase: input derived caller.ts';
    const { db: reader } = createDatabase(overlay, { readOnly: true });
    try {
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT value FROM project_metadata WHERE key = ?').get('shared_differences')).toMatchObject({ value: '0' });
      // Keep the real SQLite read transaction open until sync hits its write deadline.
      const locked = run(unrelated, 'sync');
      expect.soft(locked.status).toBe(1);
      expect.soft(locked.stdout + locked.stderr).toContain(reason);
      const readWhileLocked = run(unrelated, 'query', 'parseToken', '--json');
      expect(readWhileLocked.status, readWhileLocked.stdout + readWhileLocked.stderr).toBe(1);
      expect(readWhileLocked.stdout + readWhileLocked.stderr).toContain(reason);
      expect.soft(readWhileLocked.stdout).not.toContain('"name": "parseToken"');
    } finally { reader.close(); }
    const marker = `${overlay}.refusal`;
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({
      generation: fs.readFileSync(path.join(store, repo, 'newest'), 'utf8').trim(),
      head: git('-C', unrelated, 'rev-parse', 'HEAD').trim(),
      reason: reason.slice('needs-rebase: '.length),
    });
    const invalidated = run(unrelated, 'sync');
    expect(invalidated.status, invalidated.stdout + invalidated.stderr).toBe(1);
    expect(invalidated.stdout + invalidated.stderr).toContain(reason);
    const read = run(unrelated, 'query', 'parseToken', '--json');
    expect(read.status, read.stdout + read.stderr).toBe(1);
    expect(read.stdout + read.stderr).toContain(reason);
    const repeated = run(unrelated, 'init', '--yes');
    expect(repeated.status, repeated.stdout + repeated.stderr).toBe(1);
    expect(repeated.stdout + repeated.stderr).toContain(reason);
    const state = run(unrelated, 'status', '--json');
    expect(JSON.parse(state.stdout)).toMatchObject({ initialized: false, state: 'needs-rebase', differences: null });
    expect(JSON.parse(state.stdout).refusal).toBe(reason.slice('needs-rebase: '.length));
    fs.rmSync(installed, { recursive: true });
    setMetadata(overlay, 'shared_differences', 'invalid');
    const invalid = run(unrelated, 'sync');
    expect.soft(invalid.status, invalid.stdout + invalid.stderr).toBe(1);
    expect.soft(invalid.stdout + invalid.stderr).toContain('incompatible: Invalid overlay difference count');
    const stillRefused = run(unrelated, 'status', '--json');
    expect.soft(JSON.parse(stillRefused.stdout)).toMatchObject({ state: 'needs-rebase' });
    setMetadata(overlay, 'shared_differences', '0');
    const recovered = run(unrelated, 'sync');
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    fs.mkdirSync(installed);
    fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"tokenlib"}\n');
    const failRename = path.join(tmp, 'fail-marker.cjs');
    // Sync first stores its pending record through the same rename; fail only
    // the concrete refusal, so the chain still reaches the removal case.
    fs.writeFileSync(failRename, `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to.endsWith('.db.refusal') && JSON.parse(fs.readFileSync(from, 'utf8')).pending !== true) {
    throw Object.assign(new Error('injected marker rename failure'), { code: 'EIO' });
  }
  return rename(from, to);
};
`);
    const { db: held } = createDatabase(overlay, { readOnly: true });
    try {
      held.exec('BEGIN');
      expect(held.prepare('SELECT value FROM project_metadata WHERE key = ?').get('shared_differences')).toMatchObject({ value: '0' });
      const removed = runWithEnv(unrelated, ['sync'], { NODE_OPTIONS: `--require=${failRename}` });
      expect(removed.status, removed.stdout + removed.stderr).toBe(1);
      expect(removed.stdout + removed.stderr).toContain(`${reason}; removed the overlay`);
      expect(fs.existsSync(overlay)).toBe(false);
      const unavailable = run(unrelated, 'status', '--json');
      expect(JSON.parse(unavailable.stdout)).toMatchObject({ initialized: false, state: 'not-initialized', differences: null });
      const staleRead = run(unrelated, 'query', 'parseToken', '--json');
      expect(staleRead.status).toBe(1);
      expect(staleRead.stdout + staleRead.stderr).toContain('not-initialized');
    } finally { held.close(); }
    const refusedInit = run(unrelated, 'init', '--yes');
    expect(refusedInit.status).toBe(1);
    expect(refusedInit.stdout + refusedInit.stderr).toContain(reason);
    const linked = path.join(tmp, 'linked');
    git('worktree', 'add', '--detach', linked, 'HEAD');
    fs.writeFileSync(external, 'export function afterLink() { return 2; }\n');
    expect(git('-C', linked, 'status', '--porcelain')).toBe('');
    const changedTarget = run(linked, 'init', '--yes');
    expect(changedTarget.status, changedTarget.stdout + changedTarget.stderr).toBe(1);
    expect(changedTarget.stdout + changedTarget.stderr).toContain('needs-rebase');
    expect(fs.existsSync(path.join(linked, '.codegraph'))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);

test.runIf(process.platform === 'linux')('base build retries a stopped build after the default branch advances', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-retry-'));
  try {
    const source = path.join(tmp, 'source');
    const home = path.join(tmp, 'home');
    const config = path.join(home, '.config', 'codegraph');
    const store = path.join(tmp, 'store');
    const repoDir = path.join(store, repo);
    const worktree = path.join(repoDir, 'source');
    const staging = path.join(repoDir, 'bases', '.building-Ab123Z');
    const stopped = path.join(worktree, '.codegraph-build-11111111-1111-4111-8111-111111111111');
    fs.mkdirSync(source);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    const commit = (body: string) => {
      fs.writeFileSync(path.join(source, 'main.ts'), body);
      git('add', 'main.ts');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
      return git('rev-parse', 'HEAD').trim();
    };
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    const old = commit('export function retryBase() { return 1; }\n');
    git('worktree', 'add', '--detach', worktree, old);
    fs.mkdirSync(staging, { recursive: true });
    fs.mkdirSync(stopped);
    fs.writeFileSync(path.join(stopped, '.gitignore'), '*\n!.gitignore\n');
    fs.writeFileSync(path.join(stopped, 'codegraph.db'), 'incomplete staging data');
    const current = commit('export function retryBase() { return 2; }\n');
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const build = () => spawnSync(process.execPath, [cli, 'base', 'build', '--repo', repo], {
      cwd: source, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
        CODEGRAPH_TRACE_REFERENCE_WITNESS: '1',
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
    });
    const unknown = path.join(worktree, 'not-owned-by-build.txt');
    fs.writeFileSync(unknown, 'keep');
    const dirty = build();
    expect(dirty.status).toBe(1);
    expect(fs.readFileSync(unknown, 'utf8')).toBe('keep');
    expect(git('-C', worktree, 'rev-parse', 'HEAD').trim()).toBe(old);
    fs.unlinkSync(unknown);
    const retried = build();
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
    expect(manifest.commit).toBe(current);
    expect(fs.existsSync(stopped)).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
    const priorManifestPath = path.join(repoDir, 'bases', generation, 'manifest.json');
    delete manifest.engine.baseFormat;
    fs.chmodSync(priorManifestPath, 0o600);
    fs.writeFileSync(priorManifestPath, JSON.stringify(manifest));
    fs.chmodSync(priorManifestPath, 0o400);
    const rebuilt = build();
    expect(rebuilt.status, rebuilt.stdout + rebuilt.stderr).toBe(0);
    const sealPhases = rebuilt.stderr.split('\n')
      .filter(line => line.startsWith('[base-build-progress] '))
      .map(line => JSON.parse(line.slice('[base-build-progress] '.length)))
      .filter(event => event.stage === 'read-statistics-seal');
    expect(sealPhases).toEqual([
      { stage: 'read-statistics-seal', event: 'start' },
      { stage: 'read-statistics-seal', event: 'done', wallMs: expect.any(Number), databasePageBytesAdded: expect.any(Number) },
    ]);
    expect(sealPhases[1].databasePageBytesAdded).toBeGreaterThanOrEqual(0);
    const newGeneration = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    expect(newGeneration).not.toBe(generation);
    expect(JSON.parse(fs.readFileSync(priorManifestPath, 'utf8'))).toEqual(manifest);
    const newBase = path.join(repoDir, 'bases', newGeneration);
    expect(JSON.parse(fs.readFileSync(path.join(newBase, 'manifest.json'), 'utf8')).engine.baseFormat).toBe(2);
    const sealed = createDatabase(path.join(newBase, 'codegraph.db'), { readOnly: true }).db;
    try {
      const sameFileEdges = sealed.prepare('SELECT count(*) AS count FROM edges').get().count;
      expect(sameFileEdges).toBeGreaterThan(0);
      expect(sealed.prepare('SELECT * FROM shared_file_edge_totals').all()).toEqual([
        { file_path: 'main.ts', edge_count: sameFileEdges },
      ]);
      const documents = sealed.prepare('SELECT count(*) AS count FROM nodes').get().count;
      expect(documents).toBeGreaterThan(0);
      expect(sealed.prepare('SELECT count(*) AS count FROM shared_node_fts_tokens').get().count).toBe(documents);
    } finally { sealed.close(); }

    const interruptedStore = path.join(tmp, 'interrupted-store');
    const preload = path.join(tmp, 'interrupt-worktree-add.cjs');
    fs.writeFileSync(preload, `
      const cp = require('node:child_process');
      const original = cp.execFileSync;
      cp.execFileSync = function(cmd, args, options) {
        const i = args?.indexOf('worktree') ?? -1;
        if (cmd === 'git' && i >= 0 && args[i + 1] === 'add') {
          original(cmd, [...args.slice(0, i + 2), '--no-checkout', ...args.slice(i + 2)], options);
          process.kill(process.pid, 'SIGKILL');
        }
        return original(cmd, args, options);
      };
    `);
    const recoveryBuild = (extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, 'base', 'build', '--repo', repo], {
      cwd: source, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config), CODEGRAPH_SHARED_DIR: interruptedStore, ...extra },
    });
    const killed = recoveryBuild({ NODE_OPTIONS: `--require=${preload}` });
    expect(killed.signal === 'SIGKILL' || (killed.status === 137 && /killed by SIGKILL/.test(killed.stderr))).toBe(true);
    const interruptedSource = path.join(interruptedStore, repo, 'source');
    expect(fs.statSync(path.join(interruptedSource, '.git')).isFile()).toBe(true);
    expect(fs.existsSync(path.join(interruptedSource, 'main.ts'))).toBe(false);
    const recovered = recoveryBuild();
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(fs.readFileSync(path.join(interruptedSource, 'main.ts'), 'utf8')).toContain('return 2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);
