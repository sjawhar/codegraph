import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

/**
 * Where a shared-mode refusal or fault lands: stdout, stderr and the exit
 * status of the built CLI. The pi-codegraph adapter (sjawhar/pi-codegraph
 * 5d144ef, src/shared_index.ts) reads them by the rules below, so the rules
 * are the oracle here, not the CLI's own message text.
 */

const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const repo = 'github.com/example/refusal-streams';
const temporary: string[] = [];

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

const ESC = String.fromCharCode(0x1b);
const ANSI = new RegExp(`${ESC}\\[[0-9;]*[a-zA-Z]`, 'g');
const OSC = new RegExp(`${ESC}\\].*?(?:\\x07|${ESC}\\\\)`, 'g');
const REFUSAL = /\b(base-missing|disk-low|base-withdrawn):/;

function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(OSC, '').trim();
}

/**
 * Rules (a) and (c): the refusal label the adapter reads, if any. A nonzero
 * exit is read from stderr and stdout together; an exit 0 only from a line
 * that starts with the warning glyph and the label.
 */
function adapterRefusal(run: Run): string | undefined {
  const output = stripAnsi(run.status === 0 ? run.stdout : `${run.stderr}\n${run.stdout}`);
  const match = REFUSAL.exec(output);
  if (!match) return undefined;
  if (run.status === 0 && !/^(?:⚠|\[!\])?$/.test(output.slice(0, match.index).trim())) return undefined;
  return match[1];
}

/** The one JSON object on stdout, or undefined. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* not JSON */ }
  return undefined;
}

/**
 * Rule (b): what the adapter takes from `status --json`. It reads readiness
 * only from an exit 0; a shared report must then carry these fields.
 */
function adapterReadiness(run: Run): { mode: 'shared'; state: string } | 'not-read' | 'invalid' {
  if (run.status !== 0) return 'not-read';
  const data = jsonObject(run.stdout);
  if (!data || data.mode !== 'shared' || typeof data.state !== 'string' ||
      typeof data.projectPath !== 'string' || typeof data.initialized !== 'boolean') {
    return 'invalid';
  }
  return { mode: 'shared', state: data.state };
}

function expectSharedReport(data: Record<string, unknown> | undefined, checkout: string): Record<string, unknown> {
  expect(data, 'stdout holds one JSON object').toBeDefined();
  expect(data).toMatchObject({
    mode: 'shared', state: expect.any(String), projectPath: checkout, initialized: expect.any(Boolean),
  });
  return data!;
}

function jsonFile(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value));
}

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-refusal-')));
  temporary.push(root);
  const checkout = path.join(root, 'checkout');
  const tools = path.join(root, 'bin');
  const consumer = path.join(root, 'consumer');
  const config = path.join(consumer, 'shared.json');
  const store = path.join(consumer, 'a'.repeat(64));
  const repoDir = path.join(store, repo);
  const commands = path.join(root, 'commands');
  fs.mkdirSync(checkout);
  fs.mkdirSync(tools);
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(commands, '');
  fs.writeFileSync(path.join(checkout, 'main.ts'), 'export function refusalFixture() { return 1; }\n');
  git(checkout, 'init', '--initial-branch=main');
  git(checkout, 'remote', 'add', 'origin', 'git@github.com:example/refusal-streams.git');
  git(checkout, 'add', 'main.ts');
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
  // A consumer tool whose bucket cannot be read: `sources` fails and changes nothing.
  fs.writeFileSync(path.join(tools, 'codegraph-bases'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_COMMANDS"
case "$1" in
  sources) echo 'fixture bucket unavailable' >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEGRAPH_SHARED_CONFIG: config,
    CODEGRAPH_BASES_IMAGE_LIST: path.join(root, 'no-image-list.json'),
    CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_TELEMETRY: '0',
    NO_COLOR: '1',
    PATH: `${tools}:${process.env.PATH}`,
    FIXTURE_COMMANDS: commands,
  };
  for (const name of ['CODEGRAPH_SHARED_DIR', 'CODEGRAPH_BASES_BUCKETS', 'CODEGRAPH_PARSE_TIMEOUT_MS',
    'CODEGRAPH_VALUE_REFS', 'CODEGRAPH_AMBIGUOUS_NAME_CEILING', 'CODEGRAPH_ASCII', 'CODEGRAPH_UNICODE']) {
    delete env[name];
  }
  function run(args: string[], vars: NodeJS.ProcessEnv = {}): Run {
    const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], {
      cwd: checkout, env: { ...env, ...vars }, encoding: 'utf8', timeout: 40_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }
  const listed = { store, listRevision: 4, repositories: [{ repo, defaultBranch: 'main' }] };
  return { root, checkout, config, store, repoDir, listed, run };
}

afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('shared refusal and fault streams', () => {
  test('status reports a shared fault as a JSON object with a nonzero exit, and a state with exit 0', () => {
    const f = fixture();
    jsonFile(f.config, f.listed);

    // Control: a listed checkout with no base in the store is a state, not a fault.
    const state = f.run(['status', '--json']);
    expect(state.status, state.stderr).toBe(0);
    const report = expectSharedReport(jsonObject(state.stdout), f.checkout);
    expect(adapterReadiness(state)).toEqual({ mode: 'shared', state: report.state });
    expect(report.state).toBe('base-missing');
    const plain = f.run(['status']);
    expect(plain.status, plain.stderr).toBe(0);
    expect(adapterRefusal(plain), plain.stdout).toBe('base-missing');

// Faults: the store cannot be read safely, so status cannot report the checkout's state.
    // A fault that carries a state label reports that label; any other reports `unknown`.
    const newest = path.join(f.repoDir, 'newest');
    const faults: Array<{ name: string; inject: () => void; remove: () => void; labelled: boolean }> = [
      { name: 'an unreadable newest pointer', labelled: true,
        inject: () => fs.writeFileSync(newest, 'not-a-generation\n'), remove: () => fs.unlinkSync(newest) },
      { name: 'an index directory link to nowhere', labelled: true,
        inject: () => fs.symlinkSync(path.join(f.root, 'missing-index'), path.join(f.checkout, '.codegraph')),
        remove: () => fs.unlinkSync(path.join(f.checkout, '.codegraph')) },
      { name: 'a newest pointer that is a directory', labelled: false,
        inject: () => fs.mkdirSync(newest), remove: () => fs.rmdirSync(newest) },
    ];
    for (const { name, inject, remove, labelled } of faults) {
      inject();
      const json = f.run(['status', '--json']);
      expect(json.status, `${name}: ${json.stderr}`).not.toBe(0);
      expect(adapterReadiness(json), name).toBe('not-read');
      expect(adapterRefusal(json), name).toBeUndefined();
      const fault = expectSharedReport(jsonObject(json.stdout), f.checkout);
      expect(fault.initialized, name).toBe(false);
      expect(fault.state, name).not.toBe('ready');
      // stderr names the fault: its label, the same one the report carries, or else the entry that failed.
      const named = labelled ? `${fault.state}: ` : newest;
      if (labelled) expect(fault.state, name).not.toBe('unknown');
      else expect(fault.state, name).toBe('unknown');
      expect(stripAnsi(json.stderr), name).toContain(named);

      const text = f.run(['status']);
      expect(text.status, `${name}: ${text.stderr}`).not.toBe(0);
      expect(text.stdout, name).toBe('');
      expect(stripAnsi(text.stderr), name).toContain(named);
      expect(adapterRefusal(text), name).toBeUndefined();
      remove();
    }

    // Control: with every fault removed, the same checkout reports its state again.
    const again = f.run(['status', '--json']);
    expect(again.status, again.stderr).toBe(0);
    expect(adapterReadiness(again)).toEqual({ mode: 'shared', state: 'base-missing' });
  }, 60_000);

  test('sync refuses an unverifiable source list on stderr, not as an unhandled rejection', () => {
    const f = fixture();
    // The only list that names the checkout carries no bucket provenance for the configured pair.
    jsonFile(f.config, f.listed);
    const managed = { CODEGRAPH_BASES_BUCKETS: 'us-west1=fixture-west,us-central1=fixture-central' };

    // Control: index takes the command's own error path for the same refusal.
    const runs: Array<[string, Run]> = [
      ['index --quiet', f.run(['index', '--quiet'], managed)],
      ['sync', f.run(['sync'], managed)],
      ['sync --quiet', f.run(['sync', '--quiet'], managed)],
    ];
    for (const [name, run] of runs) {
      expect(run.status, `${name}: ${run.stdout}${run.stderr}`).not.toBe(0);
      expect(adapterRefusal(run), name).toBe('base-missing');
      expect(stripAnsi(run.stdout), name).not.toMatch(REFUSAL);
      expect(stripAnsi(run.stderr), name).toMatch(REFUSAL);
      expect(run.stderr, name).not.toContain('Unhandled rejection');
    }
    expect(fs.existsSync(path.join(f.checkout, '.codegraph')), 'no index was built').toBe(false);
  }, 60_000);

  test('init refuses an unverifiable source list on stderr with a nonzero exit', () => {
    const f = fixture();
    jsonFile(f.config, f.listed);
    const managed = { CODEGRAPH_BASES_BUCKETS: 'us-west1=fixture-west,us-central1=fixture-central' };

    const run = f.run(['init', '--yes'], managed);
    expect(run.status, run.stdout + run.stderr).not.toBe(0);
    expect(adapterRefusal(run)).toBe('base-missing');
    expect(stripAnsi(run.stdout), 'stdout carries no refusal').not.toMatch(REFUSAL);
    expect(stripAnsi(run.stderr)).toMatch(REFUSAL);
    expect(run.stderr).not.toContain('Unhandled rejection');
    expect(fs.existsSync(path.join(f.checkout, '.codegraph', 'codegraph.db')), 'no index was built').toBe(false);

    // A list that cannot be read fails the lookup the same way, with no refusal label.
    jsonFile(f.config, { store: f.store, repositories: null });
    const unread = f.run(['init', '--yes']);
    expect(unread.status, unread.stdout + unread.stderr).not.toBe(0);
    expect(stripAnsi(unread.stderr), 'stderr names the list it could not read').toContain(f.config);
    expect(unread.stdout, 'stdout carries no failure').not.toContain(f.config);
    expect(unread.stderr).not.toContain('Unhandled rejection');
    expect(adapterRefusal(unread)).toBeUndefined();
    expect(fs.existsSync(path.join(f.checkout, '.codegraph', 'codegraph.db')), 'no index was built').toBe(false);
  }, 60_000);

  test.each([
    ['index'], ['index', '--quiet'], ['sync'], ['sync', '--quiet'],
    ['status'], ['status', '--json'], ['status', '--json', '--verify-content'], ['uninit', '--force'], ['unlock'],
    ['query', 'refusalFixture'], ['explore', 'refusalFixture'], ['context', 'refusalFixture'],
    ['node', 'refusalFixture'], ['files'], ['callers', 'refusalFixture'], ['callees', 'refusalFixture'],
    ['impact', 'refusalFixture'], ['implementations', 'refusalFixture'], ['affected', 'main.ts'], ['cycles'],
    ['serve', '--mcp', '--path', '.'], ['ui', '--no-open', '--port', '0'],
  ].map(args => [args.join(' '), args] as const))('%s reports a failed shared checkout lookup on its own error path', (_name, args) => {
    const f = fixture();
    // The consumer list cannot be read, so no command can tell whether the checkout is shared.
    jsonFile(f.config, { store: f.store, repositories: null });

    // The viewer is opt-in in this release.
    const run = f.run(args, args[0] === 'ui' ? { CODEGRAPH_UI: '1' } : {});
    expect(run.status, run.stdout + run.stderr).not.toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).not.toContain('Unhandled rejection');
    expect(run.stderr, 'stderr names the list it could not read').toContain(f.config);
    expect(adapterRefusal(run)).toBeUndefined();
  }, 30_000);
});

describe.runIf(process.platform === 'linux')('a checkout that only an untagged source list names', () => {
  // A bucket pair is configured, `sources` cannot read it, and the installed list has no bucket
  // provenance. The writers count the checkout as listed and refuse it with base-missing (spec
  // R10), so status and the read commands must classify it the same way.
  const managed = { CODEGRAPH_BASES_BUCKETS: 'us-west1=fixture-west,us-central1=fixture-central' };
  // The fields of the listed, no-base `status --json` report, as the CLI at 20b92f5a6 printed them.
  const listedFields = ['differences', 'engine', 'generation', 'indexPath', 'initialized', 'lastIndexed', 'mode',
    'projectPath', 'publicationRevision', 'repo', 'state', 'store', 'version'];

  /** Each entry under the fixture with its size, except the consumer tool's own call log. */
  function entries(root: string): string[] {
    return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => name !== 'commands').map(name => {
      const stat = fs.lstatSync(path.join(root, name));
      return `${name} ${stat.isFile() ? stat.size : stat.isDirectory() ? 'directory' : 'other'}`;
    }).sort();
  }

  /** An image list verified for the configured pair, at a revision below the installed list's. */
  function imageList(f: ReturnType<typeof fixture>, repositories: string[]): NodeJS.ProcessEnv {
    const file = path.join(f.root, 'image-list.json');
    jsonFile(file, {
      revision: 1, buckets: { 'us-west1': 'fixture-west', 'us-central1': 'fixture-central' },
      sources: repositories.map((name, index) => ({ repo: name, defaultBranch: 'main', repositoryId: index + 1 })),
    });
    return { ...managed, CODEGRAPH_BASES_IMAGE_LIST: file };
  }

  /** Legion's consumer tool names each engine's store <consumer root>/<engine> (codegraphbases/consumer.go). */
  function engineStore(f: ReturnType<typeof fixture>, report: Record<string, unknown>): string {
    return path.join(path.dirname(f.config), String(report.engine));
  }

  test('status reports it as a listed checkout with no base, and writes nothing', () => {
    const f = fixture();
    jsonFile(f.config, f.listed);
    // Reference: with no bucket pair configured, the same list lists the checkout, which has no base.
    const listed = f.run(['status', '--json']);
    expect(listed.status, listed.stderr).toBe(0);
    const reference = expectSharedReport(jsonObject(listed.stdout), f.checkout);
    expect(Object.keys(reference).sort()).toEqual(listedFields);
    expect(reference.state).toBe('base-missing');
    const listedStrict = f.run(['status', '--json', '--strict']);
    expect(listedStrict.status).toBe(1);
    const listedContent = f.run(['status', '--json', '--verify-content']);
    expect(listedContent.status, listedContent.stderr).toBe(0);
    const contentReference = jsonObject(listedContent.stdout);
    expect(contentReference).toMatchObject({ mode: 'shared', state: 'base-missing' });

    const before = entries(f.root);
    const json = f.run(['status', '--json'], managed);
    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect(adapterReadiness(json)).toEqual({ mode: 'shared', state: 'base-missing' });
    const report = expectSharedReport(jsonObject(json.stdout), f.checkout);
    expect(Object.keys(report).sort()).toEqual(listedFields);
    expect(report).toEqual({ ...reference, store: engineStore(f, reference) });

    const strict = f.run(['status', '--json', '--strict'], managed);
    expect(strict.status, 'a gate with no index to read fails as the listed form does').toBe(listedStrict.status);
    expect(jsonObject(strict.stdout)).toEqual(report);
    const content = f.run(['status', '--json', '--verify-content'], managed);
    expect(content.status, content.stdout + content.stderr).toBe(listedContent.status);
    expect(jsonObject(content.stdout)).toEqual({ ...contentReference, store: engineStore(f, reference) });

    const text = f.run(['status'], managed);
    expect(text.status, text.stderr).toBe(0);
    expect(adapterRefusal(text), text.stdout).toBe('base-missing');
    expect(stripAnsi(text.stdout), 'status does not advise a build that init refuses').not.toContain('codegraph init');
    expect(entries(f.root), 'status takes no lock file and writes nothing').toEqual(before);
  }, 60_000);

  test.each([
    ['query', 'refusalFixture'], ['explore', 'refusalFixture'], ['context', 'refusalFixture'],
    ['node', 'refusalFixture'], ['files'], ['callers', 'refusalFixture'], ['callees', 'refusalFixture'],
    ['impact', 'refusalFixture'], ['implementations', 'refusalFixture'], ['affected', 'main.ts'], ['cycles'],
  ].map(args => [args.join(' '), args] as const))('%s refuses it with base-missing on its error path', (name, args) => {
    const f = fixture();
    jsonFile(f.config, f.listed);
    const before = entries(f.root);
    const run = f.run(args, managed);
    expect(run.status, run.stdout + run.stderr).not.toBe(0);
    expect(adapterRefusal(run), run.stderr).toBe('base-missing');
    expect(stripAnsi(run.stdout), name).not.toMatch(REFUSAL);
    expect(run.stderr, name).not.toContain('Unhandled rejection');
    expect(entries(f.root), `${name} writes nothing`).toEqual(before);
  }, 30_000);

  test('a checkout that no list names keeps the per-checkout report', () => {
    const f = fixture();
    jsonFile(f.config, { ...f.listed, repositories: [{ repo: 'github.com/example/another', defaultBranch: 'main' }] });
    const json = f.run(['status', '--json'], managed);
    expect(json.status, json.stderr).toBe(0);
    expect(jsonObject(json.stdout)).toMatchObject({ initialized: false, projectPath: f.checkout });
    expect(jsonObject(json.stdout), 'no shared mode').not.toHaveProperty('mode');
    const text = f.run(['status'], managed);
    expect(text.status, text.stderr).toBe(0);
    expect(adapterRefusal(text), text.stdout).toBeUndefined();
    const query = f.run(['query', 'refusalFixture'], managed);
    expect(query.status).not.toBe(0);
    expect(adapterRefusal(query), query.stderr).toBeUndefined();
  }, 60_000);

  test('a verified list for the configured pair that omits the repository supersedes the untagged list', () => {
    const f = fixture();
    jsonFile(f.config, f.listed);
    const env = imageList(f, ['github.com/example/another']);
    const json = f.run(['status', '--json'], env);
    expect(json.status, json.stderr).toBe(0);
    expect(jsonObject(json.stdout)).toMatchObject({ initialized: false, projectPath: f.checkout });
    expect(jsonObject(json.stdout), 'no shared mode').not.toHaveProperty('mode');
    const text = f.run(['status'], env);
    expect(text.status, text.stderr).toBe(0);
    expect(adapterRefusal(text), text.stdout).toBeUndefined();
    const query = f.run(['query', 'refusalFixture'], env);
    expect(query.status).not.toBe(0);
    expect(adapterRefusal(query), query.stderr).toBeUndefined();
  }, 60_000);

  test('a verified image list that names the repository reports it as the installed list does', () => {
    const f = fixture();
    jsonFile(f.config, f.listed);
    // Reference: the installed list, read with no bucket pair configured.
    const listedJson = f.run(['status', '--json']);
    const listedText = f.run(['status']);
    const listedQuery = f.run(['query', 'refusalFixture']);
    const reference = expectSharedReport(jsonObject(listedJson.stdout), f.checkout);
    expect(reference.state).toBe('base-missing');

    const env = imageList(f, [repo]);
    const json = f.run(['status', '--json'], env);
    expect(json.status, json.stderr).toBe(listedJson.status);
    // The image's list names no store, so its checkouts use the consumer tool's store for this engine.
    expect(jsonObject(json.stdout)).toEqual({ ...reference, store: engineStore(f, reference) });
    const text = f.run(['status'], env);
    expect(text.status, text.stderr).toBe(listedText.status);
    expect(text.stdout).toBe(listedText.stdout);
    const query = f.run(['query', 'refusalFixture'], env);
    expect(query.status).toBe(listedQuery.status);
    expect(stripAnsi(listedQuery.stderr)).toMatch(REFUSAL);
    expect(stripAnsi(query.stderr)).toContain(stripAnsi(listedQuery.stderr));
  }, 60_000);
});
