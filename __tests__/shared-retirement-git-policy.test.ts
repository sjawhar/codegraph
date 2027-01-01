import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, normalizeOrigin, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared } from '../src/shared/init';
import { RETIREMENT_GIT_IGNORE_SCOPE_KEY } from '../src/shared/retirement-content';
import { overlayPath } from '../src/shared/store';

// Only the source test's ranking loader differs from the packaged CLI.
vi.mock('../src/db/fts-scorer', () => ({
  ...require('../dist/db/fts-scorer'),
  loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
}));

const repo = 'github.com/example/retirement-publication';
const url = `https://${repo}.git`;
const revisionKey = 'shared_overlay_publication_revision';
const match = { contentCheck: 'match', mismatched: [], unreadable: [] };
const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const dist = path.dirname(path.dirname(cli));
// The native verifier needs descriptor-relative reads on the ext4 claim.
const ext4 = process.platform === 'linux' && fs.statfsSync(os.tmpdir()).type === 0xef53;
const owners = process.platform === 'linux' ? new Set([0, process.geteuid!(), 65534]) : new Set<number>();
// A regular file that another account owns, on images that ship one.
const otherUserFile = ['/var/cache/man/CACHEDIR.TAG', '/var/cache/man/index.db']
  .find(file => { try { return fs.statSync(file).isFile() && !owners.has(fs.statSync(file).uid); } catch { return false; } });

function withDatabase<T>(file: string, read: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(file, { readOnly: true, mustExist: true });
  try { return read(db); } finally { db.close(); }
}

describe.runIf(process.platform === 'linux')('shared retirement Git policy', () => {
  let temp = '';
  let root: string;
  let checkout: SharedCheckout;

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-git-policy-'));
    root = path.join(temp, 'checkout');
    const store = path.join(temp, 'store');
    const config = path.join(temp, 'shared.json');
    fs.mkdirSync(root);
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }] }));
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"extensions":{".custom":"typescript"}}');
    fs.writeFileSync(path.join(root, 'override.custom'), 'export const overrideWitness = 1;\n');
    fs.writeFileSync(path.join(root, 'target.ts'), 'export function retireTarget() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'target.test.ts'), 'import { retireTarget } from "./target";\nexport function retireTest() { return retireTarget(); }\n');
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['remote', 'add', 'origin', url]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    await buildBase(repo);
    const configured = sharedCheckout(root);
    if (!configured) throw new Error('Missing shared retirement test fixture');
    checkout = configured;
  });

  beforeEach(async () => {
    if (!ext4) return;
    // The native verifier refuses reads in the file's ctime tick. Fixtures
    // restored by the previous case must be old enough for a positive control.
    const latest = Math.max(...fs.readdirSync(root, { withFileTypes: true })
      .filter(file => file.isFile())
      .map(file => fs.statSync(path.join(root, file.name)).ctimeMs));
    const waitMs = Math.ceil(latest + 1100 - Date.now());
    if (waitMs > 0) await delay(waitMs);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  });

  function runNative(authorized: string, preload?: string, requestRoot = root, env?: NodeJS.ProcessEnv) {
    const request = JSON.stringify({ checkout: requestRoot, directory: '.codegraph', budgetMS: 30_000, route: 'microvm' });
    const fd = fs.openSync(authorized, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const result = spawnSync(process.execPath, [
        ...WASM_RUNTIME_FLAGS, ...(preload ? ['--require', preload] : []), cli, 'retirement-verifier', '--native-root-fd', '3',
      ], {
        cwd: requestRoot, encoding: 'utf8', input: `${request}\n`, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 40_000,
        env: { ...process.env, CODEGRAPH_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...env },
      });
      expect(result.error).toBeUndefined();
      return result;
    } finally { fs.closeSync(fd); }
  }

  function nativeStatus(env?: NodeJS.ProcessEnv, preload?: string) {
    const result = runNative(root, preload, root, env);
    expect(result.status, result.stderr).toBe(0);
    return { reply: JSON.parse(result.stdout), stderr: result.stderr };
  }

  async function withGitPolicy<T>(env: NodeJS.ProcessEnv, action: () => Promise<T>) {
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    const apply = (values: NodeJS.ProcessEnv) => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    apply(env);
    try { return await action(); }
    finally { apply(previous); }
  }

  function publishWithGitPolicy(env: NodeJS.ProcessEnv) {
    return withGitPolicy(env, () => initShared(checkout, { force: true }));
  }

  function systemGit(args: string[], env: NodeJS.ProcessEnv = {}) {
    return spawnSync('/usr/bin/git', args, {
      cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...env },
    });
  }

  function gitIgnores(file: string, env: NodeJS.ProcessEnv): boolean {
    const result = systemGit(['check-ignore', '-q', file], env);
    expect([0, 1], result.stderr).toContain(result.status);
    return result.status === 0;
  }

  function publishedPaths(): string[] {
    const opened = CodeGraph.openShared(checkout);
    try { return opened.graph?.getRetirementSnapshot()?.records.map(row => row.path) ?? []; }
    finally { opened.graph?.close(); }
  }

  /**
   * Publish the current policy and require the verifier to agree with Git's own
   * decision about one untracked source. An ignored source stays out of both
   * censuses. A visible one is published without it, then reappears as a
   * mismatch, because the native census lists it.
   */
  async function expectCensusAsGit(label: string, probe: string, text: string, env: NodeJS.ProcessEnv, preload?: string) {
    const filename = path.join(root, probe);
    fs.writeFileSync(filename, text);
    const ignored = gitIgnores(probe, env);
    if (!ignored) fs.rmSync(filename);
    await publishWithGitPolicy(env);
    expect(publishedPaths(), label).not.toContain(probe);
    const clean = nativeStatus(env, preload);
    expect(clean.reply, `${label}: ${clean.stderr}`).toMatchObject(match);
    if (!ignored) {
      fs.writeFileSync(filename, text);
      const visible = nativeStatus(env);
      expect(visible.reply, `${label}: ${visible.stderr}`)
        .toMatchObject({ contentCheck: 'mismatch', mismatched: [probe], unreadable: [] });
    }
    return ignored;
  }

  /** Record payload opens of the named files, after the descriptor resolves. */
  function openSpy(directory: string, watched: string[]) {
    const preload = path.join(directory, 'trace-policy-opens.cjs');
    const opens = path.join(directory, 'policy-opens');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const open = fs.openSync;
fs.openSync = (...args) => {
  const fd = open(...args);
  const filename = fs.readlinkSync('/proc/self/fd/' + fd);
  if (${JSON.stringify(watched)}.includes(filename) && (Number(args[1]) & 0o10000000) === 0) {
    fs.appendFileSync(${JSON.stringify(opens)}, filename + '\\n');
  }
  return fd;
};
`);
    const take = () => {
      const lines = fs.existsSync(opens) ? fs.readFileSync(opens, 'utf8').trim().split('\n').filter(Boolean) : [];
      fs.rmSync(opens, { force: true });
      return lines;
    };
    return { preload, take };
  }

  it.runIf(ext4)('names the repository of Git’s longest URL rewrite when its base holds a Unicode line separator', async () => {
    await initShared(checkout, { force: true });
    const config = path.join(root, '.git/config');
    const savedConfig = fs.readFileSync(config);
    const list = process.env.CODEGRAPH_SHARED_CONFIG!;
    const savedList = fs.readFileSync(list);
    const settings = JSON.parse(savedList.toString('utf8'));
    const other = 'github.com/other/retirement-publication';
    settings.repositories.push({ repo: other, defaultBranch: 'main' });
    fs.writeFileSync(list, JSON.stringify(settings));
    const getURL = () => {
      const result = systemGit(['remote', 'get-url', 'origin']);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.replace(/\n$/, '');
    };
    try {
      for (const separator of ['\u2028', '\u2029', '\u0085']) {
        fs.writeFileSync(config, savedConfig);
        git(root, ['config', 'remote.origin.url', 'cache:retirement-publication.git']);
        git(root, ['config', '--add', 'url.https://github.com/other/.insteadOf', 'cache:']);
        expect(getURL()).toBe(`https://${other}.git`);
        // The longer prefix wins in Git. Its base names the published repository.
        const longer = `https://fixture${separator}reader@github.com/example/retirement-publication.git`;
        git(root, ['config', '--add', `url.${longer}.insteadOf`, 'cache:retirement-publication.git']);
        expect(getURL()).toBe(longer);
        expect(normalizeOrigin(longer)).toBe(repo);
        const { reply, stderr } = nativeStatus();
        expect(reply, `${JSON.stringify(separator)}: ${stderr}`).toMatchObject({ ...match, repo });
      }
    } finally {
      fs.writeFileSync(config, savedConfig);
      fs.writeFileSync(list, savedList);
    }
  }, 120_000);

  it.runIf(ext4)('applies a pod onbranch include as Git does and never reads a target whose branch does not match', async () => {
    const pod = fs.mkdtempSync(path.join(temp, 'onbranch-policy-'));
    const config = path.join(pod, 'gitconfig');
    const onMain = path.join(pod, 'on-main');
    const offBranch = path.join(pod, 'off-branch');
    const rules = path.join(pod, 'git/ignore');
    const probe = 'onbranch-ignored.ts';
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, `${probe}\n`);
    fs.writeFileSync(config, '[core]\n excludesFile = /dev/null\n' +
      '[includeIf "onbranch:main"]\n path = on-main\n[includeIf "onbranch:release/**"]\n path = off-branch\n');
    fs.writeFileSync(onMain, `[core]\n excludesFile = ${rules}\n`);
    // Reading this target would make the verifier refuse its permissions.
    fs.writeFileSync(offBranch, '[core]\n excludesFile = /dev/null\n');
    fs.chmodSync(offBranch, 0o666);
    const env = { XDG_CONFIG_HOME: pod, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    const spy = openSpy(pod, [onMain, offBranch]);
    const heads = [
      { name: 'main', select: () => git(root, ['checkout', '-q', 'main']), ignored: true },
      { name: 'another branch', select: () => git(root, ['checkout', '-q', '-B', 'elsewhere']), ignored: false },
      { name: 'detached HEAD', select: () => git(root, ['checkout', '-q', '--detach', 'main']), ignored: false },
    ];
    try {
      for (const head of heads) {
        head.select();
        spy.take();
        const ignored = await expectCensusAsGit(head.name, probe, 'export const onbranchProbe = 1;\n', env, spy.preload);
        expect(ignored, head.name).toBe(head.ignored);
        // The spy sees the matching target in both scope reads, so it would
        // see the other target too.
        expect([...new Set(spy.take())], head.name).toEqual(head.ignored ? [onMain] : []);
      }
    } finally {
      fs.rmSync(path.join(root, probe), { force: true });
      git(root, ['checkout', '-q', 'main']);
      if (git(root, ['branch', '--list', 'elsewhere']).trim()) git(root, ['branch', '-q', '-D', 'elsewhere']);
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it.runIf(ext4)('refuses an onbranch include whose matched target is unsafe', async () => {
    await initShared(checkout, { force: true });
    const pod = fs.mkdtempSync(path.join(temp, 'onbranch-unsafe-'));
    const config = path.join(pod, 'gitconfig');
    const target = path.join(pod, 'target');
    const inside = path.join(root, '.git', 'onbranch-target');
    fs.writeFileSync(inside, '# A pod include cannot reach this checkout file\n');
    const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    const arms = [
      { name: 'link into the checkout', make: () => fs.symlinkSync(inside, target), error: 'Pod Git policy enters the held checkout' },
      {
        name: 'group-writable file',
        make: () => { fs.writeFileSync(target, '# No settings\n'); fs.chmodSync(target, 0o664); },
        error: 'Unsafe ownership or permissions on pod Git policy',
      },
    ];
    try {
      for (const arm of arms) {
        fs.rmSync(target, { force: true });
        arm.make();
        for (const [branch, refused] of [['main', true], ['release/**', false]] as const) {
          fs.writeFileSync(config, `[includeIf "onbranch:${branch}"]\n path = target\n`);
          const { reply, stderr } = nativeStatus(env);
          if (refused) {
            expect(reply, `${arm.name}: ${stderr}`).toMatchObject({ contentCheck: 'unknown' });
            expect(stderr, arm.name).toContain(arm.error);
          } else {
            expect(reply, `${arm.name} on a branch that does not match: ${stderr}`).toMatchObject(match);
          }
        }
      }
    } finally { fs.rmSync(inside, { force: true }); }
  }, 120_000);

  it.runIf(ext4 && otherUserFile !== undefined)('refuses an onbranch include whose target belongs to another user', async () => {
    await initShared(checkout, { force: true });
    const pod = fs.mkdtempSync(path.join(temp, 'onbranch-other-user-'));
    const config = path.join(pod, 'gitconfig');
    fs.writeFileSync(config, `[includeIf "onbranch:main"]\n path = ${otherUserFile}\n`);
    const { reply, stderr } = nativeStatus({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' });
    expect(reply, stderr).toMatchObject({ contentCheck: 'unknown' });
    expect(stderr).toContain('Unsafe ownership or permissions on pod Git policy');
  }, 120_000);

  it.runIf(ext4)('refuses gitdir include conditions and names the condition kind', async () => {
    await initShared(checkout, { force: true });
    const pod = fs.mkdtempSync(path.join(temp, 'gitdir-policy-'));
    const config = path.join(pod, 'gitconfig');
    fs.writeFileSync(path.join(pod, 'included'), '# No settings\n');
    const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    for (const kind of ['gitdir', 'gitdir/i']) {
      // Git's matcher would compare the real path of the Git directory, which
      // depends on links outside the checkout. Both a match and a miss refuse.
      for (const pattern of [`${root}/.git`, '/unmatched/']) {
        fs.writeFileSync(config, `[includeIf "${kind}:${pattern}"]\n path = included\n`);
        const { reply, stderr } = nativeStatus(env);
        expect(reply, stderr).toMatchObject({ contentCheck: 'unknown' });
        expect(stderr).toContain(`Git include condition kind ${kind}\n`);
      }
    }
  }, 120_000);

  it.runIf(ext4)('refuses a matched onbranch include whose effect the verifier cannot reproduce', async () => {
    await initShared(checkout, { force: true });
    const pod = fs.mkdtempSync(path.join(temp, 'onbranch-unmodeled-'));
    const config = path.join(pod, 'gitconfig');
    const target = path.join(pod, 'target');
    fs.writeFileSync(config, '[includeIf "onbranch:main"]\n path = target\n');
    const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    try {
      // Git applies this URL, or fails on it when a hasconfig include runs its pre-scan.
      fs.writeFileSync(target, '[remote "other"]\n url = https://github.com/other/remote.git\n');
      const remote = nativeStatus(env);
      expect(remote.reply, remote.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(remote.stderr).toContain('Remote URL in a conditional Git include');

      // Git follows HEAD through symbolic refs to main, inside or outside
      // refs/heads. The scratch repository holds HEAD alone and would not.
      fs.writeFileSync(target, '[include]\n probe = matched\n');
      for (const alias of ['refs/heads/alias', 'refs/worktree/alias']) {
        git(root, ['symbolic-ref', alias, 'refs/heads/main']);
        git(root, ['symbolic-ref', 'HEAD', alias]);
        expect(systemGit(['config', '--get', 'include.probe'], env).stdout, alias).toBe('matched\n');
        const symbolic = nativeStatus(env);
        expect.soft(symbolic.reply, `${alias}: ${symbolic.stderr}`).toMatchObject({ contentCheck: 'unknown' });
        expect.soft(symbolic.stderr, alias).toContain('Cannot qualify a symbolic branch behind the checkout HEAD');
        git(root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
        git(root, ['update-ref', '--no-deref', '-d', alias]);
      }

      // These are the HEAD bytes a reftable repository leaves for older Git.
      const reftable = path.join(pod, 'reftable');
      if (systemGit(['init', '-q', '--ref-format=reftable', reftable]).status === 0) {
        expect(fs.readFileSync(path.join(reftable, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/.invalid\n');
      }
      fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
      const placeholder = nativeStatus(env);
      expect(placeholder.reply, placeholder.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(placeholder.stderr).toContain('Cannot qualify the checkout HEAD for a Git onbranch include');
    } finally {
      git(root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      for (const alias of ['refs/heads/alias', 'refs/worktree/alias']) {
        if (systemGit(['symbolic-ref', '-q', alias]).status === 0) git(root, ['update-ref', '--no-deref', '-d', alias]);
      }
    }
  }, 120_000);

  it.runIf(ext4)('refuses empty remote URLs before any graph open and opens the graph for MATCH controls', async () => {
    await initShared(checkout, { force: true });
    const work = fs.mkdtempSync(path.join(temp, 'graph-opens-'));
    const counts = path.join(work, 'opens');
    const preload = path.join(work, 'count-graph-opens.cjs');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const record = kind => fs.appendFileSync(${JSON.stringify(counts)}, kind + '\\n');
const Database = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends Database {
  constructor(...args) { record('sqlite'); super(...args); }
};
const { default: CodeGraph } = require(${JSON.stringify(path.join(dist, 'index.js'))});
const openShared = CodeGraph.openShared;
CodeGraph.openShared = function (...args) { record('graph'); return openShared.apply(this, args); };
`);
    const opens = () => {
      const lines = fs.existsSync(counts) ? fs.readFileSync(counts, 'utf8').trim().split('\n').filter(Boolean) : [];
      fs.rmSync(counts, { force: true });
      return { graph: lines.filter(line => line === 'graph').length, sqlite: lines.filter(line => line === 'sqlite').length };
    };
    const localConfig = path.join(root, '.git/config');
    const originalConfig = fs.readFileSync(localConfig);
    // `reason` is the refusal's cause on stderr: every arm here is refused for its empty URL.
    const emptyURL = /Error: [^\n]*\bempty\b/i;
    const arms: Array<{ name: string; configure: () => void; refused: boolean; reason?: RegExp }> = [
      ...[['', url], [url, '']].map(urls => ({
        name: `origin URLs ${JSON.stringify(urls)}`,
        refused: true,
        reason: emptyURL,
        configure: () => {
          git(root, ['config', '--unset-all', 'remote.origin.url']);
          for (const value of urls) git(root, ['config', '--add', 'remote.origin.url', value]);
        },
      })),
      {
        name: 'an empty URL on another remote with a hasconfig include',
        refused: true,
        reason: emptyURL,
        configure: () => {
          git(root, ['config', '--add', 'remote.other.url', '']);
          fs.writeFileSync(path.join(root, '.git/no-url-included'), '# A legal hasconfig target\n');
          fs.appendFileSync(localConfig, `[includeIf "hasconfig:remote.*.url:${url}"]\n path = no-url-included\n`);
        },
      },
      { name: 'an ordinary single URL', refused: false, configure: () => undefined },
      {
        name: 'an insteadOf rewrite',
        refused: false,
        configure: () => {
          git(root, ['config', 'remote.origin.url', 'cache:retirement-publication.git']);
          git(root, ['config', '--add', 'url.https://github.com/other/.insteadOf', 'cache:']);
          git(root, ['config', '--add', `url.${url}.insteadOf`, 'cache:retirement-publication.git']);
          expect(systemGit(['remote', 'get-url', 'origin']).stdout.trim()).toBe(url);
        },
      },
    ];
    try {
      for (const arm of arms) {
        fs.writeFileSync(localConfig, originalConfig);
        arm.configure();
        opens();
        const { reply, stderr } = nativeStatus(undefined, preload);
        const counted = opens();
        // Soft assertions report every arm, so a missing refusal shows its opens.
        if (arm.refused) {
          // What a caller sees (ruling 186 item 1): unknown, with no graph or SQLite open. The reply alone cannot tell
          // the empty-value guard from the "no origin" refusal that a verifier without it reaches for the empty URL
          // before the real one, so the cause on stderr must be the empty URL.
          expect.soft(reply, `${arm.name}: ${stderr}`).toMatchObject({ contentCheck: 'unknown' });
          expect.soft(counted, arm.name).toEqual({ graph: 0, sqlite: 0 });
          if (arm.reason) expect.soft(stderr, arm.name).toMatch(arm.reason);
        } else {
          expect.soft(reply, `${arm.name}: ${stderr}`).toMatchObject({ ...match, repo });
          expect.soft(counted.graph, arm.name).toBeGreaterThan(0);
          expect.soft(counted.sqlite, arm.name).toBeGreaterThan(0);
        }
      }
    } finally {
      fs.writeFileSync(localConfig, originalConfig);
      fs.rmSync(path.join(root, '.git/no-url-included'), { force: true });
    }
  }, 120_000);

  it.runIf(ext4)('decides hasconfig includes as the local Git does', async () => {
    const pod = fs.mkdtempSync(path.join(temp, 'hasconfig-policy-'));
    const config = path.join(pod, 'gitconfig');
    const rules = path.join(pod, 'git/ignore');
    const probe = 'hasconfig-ignored.ts';
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, `${probe}\n`);
    fs.writeFileSync(path.join(pod, 'active'), `[core]\n excludesFile = ${rules}\n`);
    const env = { XDG_CONFIG_HOME: pod, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    // The answers come from /usr/bin/git, so the test holds on any Git version.
    const patterns = [
      'https://github.com/example/**', 'https://github.com/*/retirement-publication.git',
      'https://github.com/example/retirement-*', 'https://**/retirement-publication.git',
      'https://github.com/EXAMPLE/**', 'https://github.com/other/**', 'https://github.com/example',
      'github.com/example/**',
    ];
    const decisions: Record<string, boolean> = {};
    try {
      for (const pattern of patterns) {
        fs.writeFileSync(config, '[core]\n excludesFile = /dev/null\n' +
          `[includeIf "hasconfig:remote.*.url:${pattern}"]\n path = active\n`);
        decisions[pattern] = await expectCensusAsGit(pattern, probe, 'export const hasconfigProbe = 1;\n', env);
      }
      const values = Object.values(decisions);
      expect(values.filter(Boolean).length, JSON.stringify(decisions)).toBeGreaterThanOrEqual(2);
      expect(values.filter(value => !value).length, JSON.stringify(decisions)).toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(path.join(root, probe), { force: true });
      await initShared(checkout, { force: true });
    }
  }, 240_000);

  it.runIf(ext4)('keeps the predecessor receipt when policy-only sync fails before or after the rename', async () => {
    const xdg = fs.mkdtempSync(path.join(temp, 'policy-only-rollback-'));
    const env = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const rules = path.join(xdg, 'git/ignore');
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, '# Before the policy-only edit\n');
    const marker = path.join(xdg, 'faults');
    const preload = path.join(xdg, 'publication-fault.cjs');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const registry = require(${JSON.stringify(path.join(dist, 'shared/registry.js'))});
const fault = process.env.FIXTURE_PUBLICATION_FAULT;
const rename = fs.renameSync;
let renamed = false;
fs.renameSync = (from, to) => {
  if (String(from).endsWith('/overlay.db') && /\\/overlay-[a-f0-9]{64}\\.db$/.test(String(to))) {
    if (fault === 'before-rename') {
      fs.appendFileSync(${JSON.stringify(marker)}, fault + '\\n');
      throw new Error('Injected fault before the live overlay rename');
    }
    rename(from, to);
    renamed = true;
    return;
  }
  return rename(from, to);
};
// Checkout registration is the last step of the publication after its rename.
const register = registry.registerOverlay;
registry.registerOverlay = (...args) => {
  if (fault === 'after-rename' && renamed) {
    fs.appendFileSync(${JSON.stringify(marker)}, fault + '\\n');
    throw new Error('Injected fault after the live overlay rename');
  }
  return register(...args);
};
`);
    const receipt = () => withDatabase(overlayPath(checkout), db => {
      const read = (key: string) => (db.prepare('SELECT value FROM project_metadata WHERE key = ?')
        .get(key) as { value: string } | undefined)?.value;
      return { revision: read(revisionKey), scope: read(RETIREMENT_GIT_IGNORE_SCOPE_KEY) };
    });
    const sync = (fault?: string) => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, 'sync', root], {
      cwd: root, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, ...env, CODEGRAPH_TELEMETRY: '0', FIXTURE_PUBLICATION_FAULT: fault ?? '' },
    });
    try {
      await publishWithGitPolicy(env);
      const predecessor = receipt();
      expect(predecessor.revision).toMatch(/^\d+$/);
      expect(predecessor.scope).toMatch(new RegExp(`^${predecessor.revision}:[0-9a-f]{64}$`));
      fs.writeFileSync(rules, '# Only the external ignore bytes changed\n');
      for (const fault of ['before-rename', 'after-rename']) {
        fs.rmSync(marker, { force: true });
        const failed = sync(fault);
        expect(failed.status, failed.stderr + failed.stdout).not.toBe(0);
        expect(failed.stderr + failed.stdout, fault).toContain(`Injected fault ${fault.replace('-', ' the live overlay ')}`);
        expect(fs.readFileSync(marker, 'utf8'), fault).toBe(`${fault}\n`);
        expect(receipt(), fault).toEqual(predecessor);
      }
      // The same sync without a fault republishes the policy alone.
      const synced = sync();
      expect(synced.status, synced.stderr + synced.stdout).toBe(0);
      const successor = receipt();
      expect(Number(successor.revision)).toBeGreaterThan(Number(predecessor.revision));
      expect(successor.scope?.split(':')[1]).not.toBe(predecessor.scope?.split(':')[1]);
    } finally { await initShared(checkout, { force: true }); }
  }, 180_000);

  it.runIf(ext4)('detects a pod ignore change that leaves every stat field unchanged', async () => {
    const xdg = fs.mkdtempSync(path.join(temp, 'dirty-mapping-policy-'));
    const env = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const rules = path.join(xdg, 'git/ignore');
    const original = '# racy-policy-a\n';
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, original);
    const trigger = path.join(xdg, 'trigger');
    const done = path.join(xdg, 'done.json');
    const preload = path.join(xdg, 'write-through-mapping.cjs');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const git = require(${JSON.stringify(path.join(dist, 'shared/retirement-native-git.js'))});
const native = require(${JSON.stringify(path.join(dist, 'shared/retirement-native-check.js'))});
const readScope = git.readNativeGitScope;
let firstRead;
git.readNativeGitScope = (...args) => {
  firstRead ??= Date.now();
  return readScope(...args);
};
const verify = native.verifyNativeRetirementContent;
native.verifyNativeRetirementContent = (...args) => {
  const result = verify(...args);
  if (result.contentCheck === 'match') {
    fs.writeFileSync(${JSON.stringify(trigger)}, String(firstRead));
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(${JSON.stringify(done)}) && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
  }
  return result;
};
`);
    // One process keeps a shared mapping whose page is already dirty, so its
    // second store changes the bytes without a new fault or timestamp. The
    // kernel cleans the page at its dirty expiry, so the store must come first.
    const mappingWriter = `
import json, mmap, os, sys, time
filename, trigger, done = sys.argv[1:]
fd = os.open(filename, os.O_RDWR)
mapped = mmap.mmap(fd, 0, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
mapped[0:1] = mapped[0:1]
print('ready', flush=True)
deadline = time.time() + 60
while not os.path.exists(trigger) and time.time() < deadline:
    time.sleep(0.002)
fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
before = os.stat(filename)
index = mapped.find(b'-a\\n')
mapped[index + 1:index + 2] = b'b'
after = os.stat(filename)
with open(trigger) as stream:
    first_read = int(stream.read() or 0)
with open(done + '.tmp', 'w') as stream:
    json.dump({'sameStat': [getattr(before, f) for f in fields] == [getattr(after, f) for f in fields],
               'ctimeAgeAtFirstReadNs': first_read * 1000000 - before.st_ctime_ns,
               'dirtyForNs': time.time_ns() - before.st_ctime_ns}, stream)
os.rename(done + '.tmp', done)
mapped.close()
os.close(fd)
`;
    try {
      await publishWithGitPolicy(env);
      const attempts: object[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        fs.writeFileSync(rules, original);
        fs.rmSync(trigger, { force: true });
        fs.rmSync(done, { force: true });
        const writer = spawn('python3', ['-I', '-c', mappingWriter, rules, trigger, done], { stdio: ['ignore', 'pipe', 'pipe'] });
        const exit = Promise.withResolvers<number | null>();
        const ready = Promise.withResolvers<void>();
        let stderr = '';
        writer.stderr.on('data', chunk => { stderr += chunk; });
        writer.stdout.on('data', chunk => { if (String(chunk).includes('ready')) ready.resolve(); });
        writer.on('exit', code => {
          exit.resolve(code);
          ready.reject(new Error(`Mapping writer exited ${code}: ${stderr}`));
        });
        try {
          await ready.promise;
          const policyAgeNs = () => BigInt(Date.now()) * 1_000_000n - fs.statSync(rules, { bigint: true }).ctimeNs;
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline && policyAgeNs() <= 1_000_000_000n) await delay(10);
          expect(Date.now(), 'policy ctime did not age past one second within ten seconds').toBeLessThan(deadline);
          expect(policyAgeNs(), 'policy ctime before starting the verifier').toBeGreaterThan(1_000_000_000n);
          const { reply, stderr: verifierError } = nativeStatus(env, preload);
          expect(await exit.promise, stderr).toBe(0);
          const written = JSON.parse(fs.readFileSync(done, 'utf8'));
          attempts.push(written);
          expect(fs.readFileSync(rules, 'utf8')).toBe('# racy-policy-b\n');
          expect(reply, verifierError).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'] });
          // A writeback between the stores makes the change visible to stat.
          // Only an invisible change tests the content comparison.
          if (written.sameStat) break;
        } finally { writer.kill(); }
      }
      const invisible = attempts.find(written => (written as { sameStat: boolean }).sameStat);
      expect(invisible, JSON.stringify(attempts)).toBeDefined();
      expect((invisible as { ctimeAgeAtFirstReadNs: number }).ctimeAgeAtFirstReadNs, JSON.stringify(attempts))
        .toBeGreaterThan(1_000_000_000);
    } finally {
      fs.writeFileSync(rules, original);
      await initShared(checkout, { force: true });
    }
  }, 120_000);
});
