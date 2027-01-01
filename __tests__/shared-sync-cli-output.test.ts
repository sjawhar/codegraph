// F1 (INFRA-6812 R9 repair, PR b1): `codegraph sync` on a shared checkout says
// what the sync did, from the route that its sync record holds (ruling 191a).
// A sync that publishes an edit names the keyed route and the count of changed
// paths; a sync with nothing to publish says "Up to date on shared base
// <generation>"; every other route the record can hold has its own text. The
// text holds no path and no file content. Before this, every successful shared
// sync printed "Up to date", also a sync that published an edit (C1Lead2's
// tester, /work/c1lead2.veogjj/tester-nm.md lines 115 and 170).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { git } from '../src/shared/config';
import * as record from '../src/shared/sync-record';

const repoRoot = path.resolve(__dirname, '..');
const cli = path.join(repoRoot, 'dist/bin/codegraph.js');
const repo = 'github.com/example/sync-cli-output';
const directories: string[] = [];

const goFiles = {
  'go.mod': 'module example.com/hooks\n\ngo 1.22\n',
  'hook.go': 'package hooks\n\ntype Hook struct {\n    Run any\n}\n\nfunc checkHook() { checkWiring() }\n',
  'dispatch.go': 'package hooks\nfunc dispatchLater(h *Hook) { h.Run() }\nfunc dispatchEarlier(h *Hook) { h.Run() }\nfunc checkWiring() {}\n',
  'wiring.go': 'package hooks\nfunc first() {}\nfunc second() {}\nfunc newHook() *Hook {\n    checkWiring()\n    return &Hook{Run: first}\n}\n',
};

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A shared checkout of the Go fixture, built and initialized by the real CLI, as shared-sync-record.test.ts does. */
function cliFixture(name: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-sync-cli-output-${name}-`));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const home = path.join(directory, 'home');
  const config = path.join(home, '.config', 'codegraph');
  fs.mkdirSync(root);
  fs.mkdirSync(config, { recursive: true });
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(goFiles)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config), CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1',
    DO_NOT_TRACK: '1', NO_COLOR: '1' };
  for (const variable of ['CODEGRAPH_SYNC_RECORD', 'CODEGRAPH_SYNC_RECORD_ID', 'CODEGRAPH_HARNESS_FAULT', 'CODEGRAPH_FAULT_PLAN',
    'NODE_OPTIONS', 'CODEGRAPH_NO_RELAUNCH', 'CODEGRAPH_WASM_RELAUNCHED', 'CODEGRAPH_LAUNCHER_PID']) {
    delete env[variable];
  }
  // With the runtime flags the CLI runs the sync itself, without a relaunched child.
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...env, ...extra },
  });
  let init = '';
  for (const args of [['base', 'build', '--repo', repo], ['init', '--yes']]) {
    const result = run(args);
    expect(result.status, `${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0);
    init = result.stdout;
  }
  // The generation the checkout is attached to, as init prints it.
  const generation = /Ready on shared base (\S+)/.exec(init)?.[1];
  expect(generation, init).toBeTruthy();
  return { directory, root, run, generation: generation as string };
}

/** One CLI sync with its record written, and the route that record holds (the fixture's own check). */
function recordedCliSync(fixture: ReturnType<typeof cliFixture>, name: string) {
  const file = path.join(fixture.directory, `${name}.json`);
  const synced = fixture.run(['sync'], { CODEGRAPH_SYNC_RECORD: file, CODEGRAPH_SYNC_RECORD_ID: name });
  expect(synced.status, synced.stdout + synced.stderr).toBe(0);
  const route = (JSON.parse(fs.readFileSync(file, 'utf8')) as { route: unknown }).route;
  return { stdout: synced.stdout, route };
}

/** Text of the fixture that must never appear in what sync prints: paths and file content. */
function fixtureText(root: string): string[] {
  return [root, ...Object.keys(goFiles), 'Run func()', 'dispatchNever'];
}

test.runIf(process.platform === 'linux')('a CLI sync that publishes an edit names the keyed route and the count of changed paths', () => {
  const fixture = cliFixture('keyed');
  // Two changed paths in one sync: an edited type and a new function in a second file.
  fs.writeFileSync(path.join(fixture.root, 'hook.go'), goFiles['hook.go'].replace('Run any', 'Run func()'));
  fs.appendFileSync(path.join(fixture.root, 'dispatch.go'), 'func dispatchNever() {}\n');
  const { stdout, route } = recordedCliSync(fixture, 'keyed');
  expect(route, stdout).toBe('keyed');
  expect(stdout).not.toContain('Up to date');
  expect(stdout).toContain(fixture.generation);
  const words = stdout.replace(fixture.generation, '<generation>');
  expect(words).toMatch(/\bkeyed\b/);
  expect(words).toMatch(/\b2 changed paths\b/);
  for (const text of fixtureText(fixture.root)) expect(stdout).not.toContain(text);
}, 240_000);

test.runIf(process.platform === 'linux')('a CLI sync with nothing to publish says it is up to date', () => {
  const fixture = cliFixture('unchanged');
  const { stdout, route } = recordedCliSync(fixture, 'unchanged');
  expect(route, stdout).toBe('unchanged');
  expect(stdout).toContain(`Up to date on shared base ${fixture.generation}`);
  const words = stdout.replace(fixture.generation, '<generation>');
  expect(words).not.toMatch(/\bkeyed\b|changed path|[Rr]ebuil/);
  for (const text of fixtureText(fixture.root)) expect(stdout).not.toContain(text);
}, 240_000);

// Every route the record can hold (src/shared/sync-record.ts SyncRoute, and no
// route), with the state the record is written from. Each has its own text.
test('each route the sync record can hold has its own text, with its reason code and no path', () => {
  const message = (record as Record<string, unknown>).sharedSyncMessage as
    ((generation: string, state: Pick<record.SyncRecordState, 'route' | 'reason'> & { changedPaths: number | null }) => string);
  expect(typeof message, 'sync-record.ts exports sharedSyncMessage').toBe('function');
  const generation = 'g-0123abcd';
  const leak = '/home/someone/checkout/secret.go: token = 1';
  const cases: Array<[string, record.SyncRoute | null, string | null, number | null]> = [
    ['unchanged', 'unchanged', null, 0],
    ['keyed, one path', 'keyed', null, 1],
    ['keyed, two paths', 'keyed', null, 2],
    ['rebuild', 'rebuild:damaged-dependency-receipt', 'damaged-dependency-receipt', null],
    ['edit-shape fallback', 'edit-shape-fallback', 'unproved-overlay-patch', null],
    ['refused', 'refused:overlay-lock-unavailable', 'overlay-lock-unavailable', null],
    ['no route', null, null, null],
    ['edit-shape fallback with a reason that is not a code', 'edit-shape-fallback', leak, null],
  ];
  expect(cases).toHaveLength(8);
  const texts = new Map(cases.map(([name, route, reason, changedPaths]) => [name, message(generation, { route, reason, changedPaths })]));
  // Each route's text differs from every other route's (the two keyed counts differ by their count).
  expect(new Set(texts.values()).size).toBe(cases.length);
  for (const [name, text] of texts) {
    expect(text, name).toContain(generation);
    expect(text.replace(generation, ''), name).not.toMatch(/[/\\]/);
    expect(text, name).not.toContain('secret.go');
    expect(text.includes('Up to date'), name).toBe(name === 'unchanged');
  }
  expect(texts.get('keyed, one path')).toMatch(/\bkeyed\b.*|.*\bkeyed\b/);
  expect(texts.get('keyed, one path')).toMatch(/\b1 changed path\b/);
  expect(texts.get('keyed, two paths')).toMatch(/\b2 changed paths\b/);
  expect(texts.get('rebuild')).toMatch(/[Rr]ebuil/);
  for (const [name, , reason] of cases.slice(3, 6)) expect(texts.get(name), name).toContain(reason);
});
