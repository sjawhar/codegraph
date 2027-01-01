import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import { createDatabase } from '../src/db/sqlite-adapter';
import { AMBIGUOUS_NAME_CEILING } from '../src/resolution/semantic-settings';
import type { PublicationStep, VerificationRoute, VerificationWindow } from '../src/shared/phases';
import { openSharedIndex } from '../src/shared/store';

const cli = path.resolve('dist/bin/codegraph.js');
const repo = 'github.com/example/publication-inputs';
const temporary: string[] = [];
const source = 'export function addedDuringSync() { return 4; }\n';
const provider = 'def existing_action():\n    return 1\n';
const background = [0, 1, 2, 3];
const linuxTest = test.runIf(process.platform === 'linux');

type Census = 'combined' | 'separate';
type Window = { window: VerificationWindow; route?: VerificationRoute | null; edge: 'start' | 'end'; publish?: PublicationStep };
type Injection = Window | { listing: number; edge: 'before' | 'after' };
type Edit = { file: string; content?: string };
type RaceResult = { result: SpawnSyncReturns<string>; details: string };
type Scope = 'include' | 'embedded' | 'ignored-embedded';

afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(options: { wal?: boolean; link?: boolean; occupied?: boolean; scope?: Scope } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-publication-inputs-'));
  temporary.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  const write = (file: string, body: string) => fs.writeFileSync(path.join(root, file), body);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  git('init', '-q', '--initial-branch=main');
  git('remote', 'add', 'origin', `https://${repo}.git`);
  const excluded = options.scope === 'include' || options.scope === 'ignored-embedded';
  write('.gitignore', excluded ? '*.log\n/pkg/\n' : '*.log\n');
  if (options.scope === 'include') write('codegraph.json', '{"include":["pkg/"]}\n');
  if (options.scope === 'ignored-embedded') write('codegraph.json', '{"includeIgnored":["pkg/"]}\n');
  write('unresolved.ts', 'export function unresolvedFixture() { return missingPublicationFixture(); }\n');
  // The real WAL route uses the warm predecessor from scripts/shared-graph/sync-controls.mjs.
  if (options.wal) {
    write('changing_provider.py', provider);
    write('reader.py', 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n');
    write('go.mod', 'module example.com/background\n\ngo 1.22\n');
    for (const i of background) write(`background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`);
  } else {
    write('main.ts', 'export function sharedFixture() { return 1; }\n');
    write('src/lib.ts', 'export function libFixture() { return 2; }\n');
    if (options.link) fs.symlinkSync('src', path.join(root, 'source-link'));
  }
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture');
  fs.mkdirSync(path.join(root, 'pkg'));
  if (options.occupied) write('pkg/old.log', 'ignored\n');
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
  }));
  const environment = {
    ...process.env, XDG_CONFIG_HOME: config, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store,
    CODEGRAPH_TELEMETRY: '0', CODEGRAPH_AMBIGUOUS_NAME_CEILING: String(AMBIGUOUS_NAME_CEILING), NO_COLOR: '1',
    GIT_CONFIG: undefined, GIT_TEST_FSMONITOR: undefined, GIT_FSMONITOR_TEST: undefined,
  };
  const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...environment, ...overrides },
  });
  const ok = (args: string[], overrides?: NodeJS.ProcessEnv) => {
    const result = run(args, overrides);
    expect(result.status, `${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
  };
  ok(['base', 'build', '--repo', repo]);
  if (options.scope === 'embedded' || options.scope === 'ignored-embedded') {
    const nested = path.join(root, 'pkg');
    git('-C', nested, 'init', '-q', '--initial-branch=main');
    write('pkg/prior.ts', 'export function nestedFixture() { return 5; }\n');
    git('-C', nested, 'add', 'prior.ts');
    git('-C', nested, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Nested fixture');
  }
  ok(['init', '--yes', '--local-only']);
  if (options.wal) {
    for (const i of background) write(`established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
    ok(['sync']);
  }

  function race(census: Census, injection: Injection, edits: Edit[], fallback = false): RaceResult {
    const preload = path.join(directory, 'race.cjs');
    const fired = path.join(directory, 'fired');
    const receipts = path.join(directory, 'windows.jsonl');
    const listings = path.join(directory, 'listings');
    const patchStorage = path.resolve('dist/shared/replay-patch-storage.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const cp = require('node:child_process');
const original = cp.spawnSync;
const injection = ${JSON.stringify(injection)};
const fire = () => {
  if (fs.existsSync(${JSON.stringify(fired)})) return;
  for (const { file, content } of ${JSON.stringify(edits)}) {
    if (content === undefined) fs.utimesSync(file, 0, 0);
    else fs.writeFileSync(file, content);
  }
  fs.writeFileSync(${JSON.stringify(fired)}, 'written');
};
let count = 0;
cp.spawnSync = function (cmd, args) {
  const listing = cmd === 'git' && args?.includes('ls-files') && args.includes('--others');
  if (listing) {
    count++;
    fs.appendFileSync(${JSON.stringify(listings)}, (args.includes('--stage') ? 'combined' : 'separate') + '\\n');
  }
  const hit = listing && injection.listing === count;
  if (hit && injection.edge === 'before') fire();
  const result = original.apply(this, arguments);
  if (hit && injection.edge === 'after' && result.status === 0) fire();
  return result;
};
globalThis[Symbol.for('codegraph.harness.verification-window')] = receipt => {
  if (${fallback} && receipt.window === 'late-revalidation' && receipt.route === 'wal' && receipt.edge === 'start') {
    const { UnprovedOverlayPatch } = require(${JSON.stringify(patchStorage)});
    throw new UnprovedOverlayPatch('test-private-swap-backup');
  }
  if (Object.entries(injection).every(([key, value]) => receipt[key] === value)) fire();
};
`);
    const result = run(['sync'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts }),
      // Git still reads this checkout's config. CodeGraph takes the separate census when GIT_CONFIG is set.
      GIT_CONFIG: census === 'separate' ? path.join(root, '.git', 'config') : undefined,
    });
    const windows = fs.existsSync(receipts) ? fs.readFileSync(receipts, 'utf8') : '';
    const trace = fs.existsSync(listings) ? fs.readFileSync(listings, 'utf8').trim().split('\n') : [];
    const details = `${result.stdout}${result.stderr}\n${windows}\n${JSON.stringify(trace)}`;
    expect(trace[0], details).toBe(census);
    expect(fs.existsSync(fired), details).toBe(true);
    return { result, details };
  }

  function expectFresh(added?: string) {
    ok(['init', '--yes', '--local-only'], {
      XDG_CONFIG_HOME: path.join(directory, 'standalone-config'), CODEGRAPH_SHARED_DIR: '', CODEGRAPH_DIR: '.codegraph-fresh',
    });
    const checkout = { root, store, repoDir: path.join(store, repo), repository: { repo, defaultBranch: 'main', sourceClone: root } };
    const { connection, status } = openSharedIndex(checkout, 'verify');
    const { db: fresh } = createDatabase(path.join(root, '.codegraph-fresh', 'codegraph.db'), { readOnly: true });
    try {
      expect(status).toMatchObject({ state: 'ready' });
      expect(status.refusal).toBeUndefined();
      expect(connection).not.toBeNull();
      const tracked = options.wal ? 'changing_provider.py' : 'main.ts';
      expect(fresh.prepare('SELECT path FROM files WHERE path = ?').get(tracked)).toEqual({ path: tracked });
      expect(fresh.prepare('SELECT file_path FROM unresolved_refs WHERE reference_name = ?').all('missingPublicationFixture'))
        .toEqual([{ file_path: 'unresolved.ts' }]);
      if (added) {
        expect(fresh.prepare('SELECT file_path FROM nodes WHERE name = ?').all('addedDuringSync')).toEqual([{ file_path: added }]);
      }
      expect(fresh.prepare("SELECT path FROM files WHERE path LIKE '%.log'").all()).toEqual([]);
      compareRows(fresh, connection!.getDb(), 'temp', 'published graph versus fresh standalone index');
    } finally {
      fresh.close();
      connection?.close();
    }
  }

  function expectRefusal({ result, details }: RaceResult, file?: string) {
    expect(result.status, details).toBe(1);
    expect(result.stderr, details).toMatch(/needs-rebase: Checkout changed during overlay (?:build|publication)/);
    if (file) expect(result.stderr, details).toContain(file);
    const query = run(['query', 'sharedFixture', '--json']);
    expect(query.status, query.stdout + query.stderr).toBe(1);
    expect(query.stderr).toContain('needs-rebase');
    if (file) expect(query.stderr).toContain(file);
  }
  return { git, write, ok, race, expectRefusal, expectFresh };
}

const initialEnd = { window: 'initial-verification', route: null, edge: 'end' } as const;
const atPublicationEnd = (route: VerificationRoute, publish: PublicationStep): Window =>
  ({ window: 'publication', route, edge: 'end', publish });

for (const census of ['combined', 'separate'] as const) {
  linuxTest(`${census} R1a unchanged: rejects an addition to a preexisting empty directory`, () => {
    const f = fixture();
    f.expectRefusal(f.race(census, initialEnd, [{ file: 'pkg/added.ts', content: source }]), 'pkg/added.ts');
    f.ok(['sync']);
    f.expectFresh('pkg/added.ts');
  }, 45_000);

  linuxTest(`${census} R1a root control: rejects the same addition at the checkout root`, () => {
    const f = fixture();
    f.expectRefusal(f.race(census, initialEnd, [{ file: 'added.ts', content: source }]));
    f.ok(['sync']);
    f.expectFresh('added.ts');
  }, 45_000);

  linuxTest(`${census} R1a published edit: rejects an addition at the end of a private rename`, () => {
    const f = fixture({ occupied: true });
    f.write('main.ts', 'export function sharedFixture() { return 3; }\n');
    f.expectRefusal(f.race(census, atPublicationEnd('private-swap', 'rename'),
      [{ file: 'pkg/added.ts', content: source }]), 'pkg/added.ts');
    f.ok(['sync']);
    f.expectFresh('pkg/added.ts');
  }, 45_000);

  linuxTest(`${census} publication: rejects an addition when a prior overlay skips replay`, () => {
    const f = fixture({ wal: true });
    const race = f.race(census, initialEnd, [{ file: 'pkg/added.ts', content: source }]);
    expect(race.details).not.toContain('"window":"late-revalidation"');
    f.expectRefusal(race, 'pkg/added.ts');
    f.ok(['sync']);
    f.expectFresh('pkg/added.ts');
  }, 45_000);

  for (const publish of ['commit', 'backup'] as const) {
    linuxTest(`${census} publication: rejects an addition at the end of ${publish}`, () => {
      const f = fixture({ wal: true });
      f.write('changing_provider.py', `${provider}\ndef new_action():\n    return 2\n`);
      const fallback = publish === 'backup';
      f.expectRefusal(f.race(census, atPublicationEnd(fallback ? 'private-swap' : 'wal', publish),
        [{ file: 'pkg/added.ts', content: source }], fallback), 'pkg/added.ts');
      f.ok(['sync']);
      f.expectFresh('pkg/added.ts');
    }, 45_000);
  }

  linuxTest(`${census} R1c: an ignored file at the root leaves the graph ready`, () => {
    const f = fixture();
    const { result, details } = f.race(census, initialEnd, [{ file: 'debug.log', content: 'ignored\n' }]);
    expect(result.status, details).toBe(0);
    f.expectFresh();
  }, 45_000);

  linuxTest(`${census} R1c: an ignored write and timestamp change at a tracked link target leave the graph ready`, () => {
    const f = fixture({ link: true });
    const { result, details } = f.race(census, initialEnd, [
      { file: 'src/debug.log', content: 'ignored\n' }, { file: 'src' },
    ]);
    expect(result.status, details).toBe(0);
    f.expectFresh();
  }, 45_000);

  for (const edge of ['before', 'after'] as const) {
    linuxTest(`${census} R1d: an addition ${edge} the first untracked listing`, () => {
      const f = fixture();
      const file = 'src/late.ts';
      const race = f.race(census, { listing: 1, edge }, [{ file, content: source }]);
      if (edge === 'before') {
        expect(race.result.status, race.details).toBe(0);
      } else if (race.result.status !== 0) {
        // Separate discovery may already have included the file. Either way a successful sync must serve it.
        f.expectRefusal(race, file);
        f.ok(['sync']);
      }
      f.expectFresh(file);
    }, 45_000);
  }

  linuxTest(`${census} late census: rejects an addition just after the publication snapshot's listing`, () => {
    const f = fixture();
    const file = 'src/late.ts';
    f.write('main.ts', 'export function sharedFixture() { return 3; }\n');
    f.expectRefusal(f.race(census, { listing: 2, edge: 'after' }, [{ file, content: source }]), file);
    f.ok(['sync']);
    f.expectFresh(file);
  }, 45_000);

  for (const scope of ['include', 'embedded', 'ignored-embedded'] as const) {
    linuxTest(`${census} publication: detects an addition under ${scope} outside the root Git listing`, () => {
      const f = fixture({ scope });
      const file = 'pkg/added.ts';
      const args = ['ls-files', '--others', '--exclude-standard', '-z', '--', 'pkg'];
      const rootListing = scope === 'embedded' ? 'pkg/\0' : '';
      expect(f.git(...args)).toBe(rootListing);
      f.write('main.ts', 'export function sharedFixture() { return 3; }\n');
      f.expectRefusal(f.race(census, { window: 'publication', edge: 'end' }, [{ file, content: source }]), file);
      expect(f.git(...args)).toBe(rootListing);
      f.ok(['sync']);
      f.expectFresh(file);
    }, 45_000);
  }
}
