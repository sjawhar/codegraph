import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type TestContext } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared } from '../src/shared/init';
import { retirementScopeDigest } from '../src/shared/retirement-native-check';

// Only the source test's ranking loader differs from the packaged CLI.
vi.mock('../src/db/fts-scorer', () => ({
  ...require('../dist/db/fts-scorer'),
  loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
}));

const repo = 'github.com/example/retirement-routes';
const shmRepo = 'github.com/example/retirement-routes-shm';
/**
 * `uname -a` as the gVisor qualification Job infra-6812-s1l4-walk-7a448473 recorded it in its sandbox
 * (run gvisor-7a448473-14nnp3zq, terminal.json line 106). The spy reports this kernel, not the verifier's own constant.
 */
const recordedGVisorUname = 'Linux infra-6812-s1l4-walk-7a448473-z6bqn-pdrpm 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux';
/** `uname -a` prints the kernel name, host, release, version, machine and operating system; only the version has spaces. */
const gVisorKernel = (() => {
  const words = recordedGVisorUname.split(' ');
  return { release: words[2]!, version: words.slice(3, -2).join(' ') };
})();
const extFilesystem = 0xef53;
const tmpfsFilesystem = 0x01021994;
const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const distShared = path.resolve(path.dirname(cli), '../shared');
const distIndex = path.resolve(path.dirname(cli), '../index.js');
const sources: Record<string, string> = {
  'alpha.ts': 'export function alphaWitness() { return 1; }\n',
  'beta.ts': 'export function betaWitness() { return 2; }\n',
  'linked.ts': 'export function linkedWitness() { return 3; }\n',
  'sub/role.ts': 'export const roleWitness = 4;\n',
  'mnt/inner.ts': 'export const innerWitness = 5;\n',
};
const oversize = 5_000_000;
/** A source with a hole well past one page, so a dense read and an extent read differ in bytes read. */
const sparseHead = '/*';
const sparseTail = '*/\nexport const sparseWitness = 1;\n';
const sparseTailOffset = 1_048_578;
/** Every path the fixture indexes, listed by the fixture rather than read back from the base. */
const fixturePaths = [...Object.keys(sources), 'big.ts', 'alias.ts'];
/** The timestamp granularity that the verifier allows a change time on both qualified mounts; `settle` waits past it. */
const timestampGranularityNs = 1_000_000_000n;

/** A host without user namespaces reports the mount controls as skipped, not passed. */
function canBindInNamespace(): boolean {
  if (process.platform !== 'linux') return false;
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-routes-probe-'));
  try {
    fs.mkdirSync(path.join(probe, 'a'));
    fs.mkdirSync(path.join(probe, 'b'));
    fs.writeFileSync(path.join(probe, 'b', 'f'), 'x');
    const result = spawnSync('unshare', ['-Urm', 'sh', '-c', 'mount --bind "$1/b" "$1/a" && test -f "$1/a/f"', 'probe', probe]);
    return result.status === 0;
  } catch {
    return false;
  } finally { fs.rmSync(probe, { recursive: true, force: true }); }
}

const bindMounts = canBindInNamespace();
const shmIsTmpfs = process.platform === 'linux' && fs.existsSync('/dev/shm') && fs.statfsSync('/dev/shm').type === tmpfsFilesystem;

function sortBytewise(paths: Iterable<string>): string[] {
  return [...paths].map(name => Buffer.from(name)).sort(Buffer.compare).map(name => name.toString());
}

function s7ScopeDigest(paths: Iterable<string>): string {
  const hash = createHash('sha256');
  for (const name of sortBytewise(paths)) hash.update(name).update(Buffer.from([0]));
  return hash.digest('hex');
}

function hex(text: string): string {
  return Buffer.from(text).toString('hex');
}

function writeFixture(directory: string, origin: string, withSparse = false) {
  fs.mkdirSync(directory, { recursive: true });
  const sparsePath = path.join(directory, 'sparse.ts');
  if (withSparse) {
    const sparse = fs.openSync(sparsePath, 'w');
    try {
      fs.writeSync(sparse, sparseHead);
      fs.writeSync(sparse, sparseTail, sparseTailOffset);
    } finally { fs.closeSync(sparse); }
  }
  const written = withSparse ? fs.statSync(sparsePath).mtime : undefined;
  for (const [name, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  }
  fs.writeFileSync(path.join(directory, 'big.ts'), '');
  fs.truncateSync(path.join(directory, 'big.ts'), oversize);
  fs.mkdirSync(path.join(directory, 'extra'));
  fs.writeFileSync(path.join(directory, 'extra', '.keep'), '');
  fs.symlinkSync('alpha.ts', path.join(directory, 'alias.ts'));
  git(directory, ['init', '-q', '--initial-branch=main']);
  git(directory, ['remote', 'add', 'origin', `https://${origin}.git`]);
  if (withSparse) {
    // Git reads an entry again through mmap, which fills tmpfs holes, when its mtime
    // is not older than the index file. Date the sparse file back so that its entry
    // is never racily clean, however soon the commit follows the write.
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(sparsePath, past, past);
  }
  git(directory, ['add', '.']);
  git(directory, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  if (withSparse) {
    // As on a fast machine, the commit lands in the same second as the write.
    fs.utimesSync(path.join(directory, '.git', 'index'), written!, written!);
    // Git hashes through mmap, which fills tmpfs holes. Punch them again and keep
    // the indexed size and mtime; without the ctime check Git still sees a clean entry.
    git(directory, ['config', 'core.trustctime', 'false']);
    const file = sparsePath;
    const times = path.join(directory, '.git', 'sparse-times');
    execFileSync('touch', ['-r', file, times]);
    execFileSync('fallocate', ['--punch-hole', '--offset', '4096', '--length', String(Math.floor(sparseTailOffset / 4096) * 4096 - 4096), file]);
    execFileSync('touch', ['-r', times, file]);
  }
}

function withDatabase<T>(file: string, read: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(file, { readOnly: true, mustExist: true });
  try { return read(db); } finally { db.close(); }
}

interface Reply {
  contentCheck: string;
  mismatched: string[];
  unreadable: string[];
  route?: string;
  sandboxOnly?: string[];
  records?: Array<{ path: string; version: string; language: string; link?: { key: string; text: string };
    readStartNs: string; stable: boolean }>;
  census?: { digest: string; startNs: string };
  publication?: { baseGeneration: string; overlayRevision: number; overlayDigest: string; scopeDigest: string };
  verificationCheckpoint?: { cursor: string; checkedFiles: number; reason: string };
  [key: string]: unknown;
}

interface SpyEvent {
  read?: string;
  bytes?: number;
  payload?: string;
  via?: string;
  walk?: string;
  receipt?: string;
  crossed?: boolean;
  rootMount?: string;
  seek?: boolean;
  lease?: boolean;
}

describe.runIf(process.platform === 'linux')('shared retirement routes', () => {
  let temp = '';
  let root: string;
  let outside: string;
  let held: string;
  let base: string;
  let spy: string;
  let checkout: SharedCheckout;
  let shmTemp = '';
  let shmRoot = '';
  let shmCheckout: SharedCheckout | null = null;

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-routes-'));
    root = path.join(temp, 'checkout');
    outside = path.join(temp, 'outside');
    held = path.join(temp, 'held');
    const store = path.join(temp, 'store');
    const config = path.join(temp, 'shared.json');
    fs.mkdirSync(outside);
    fs.mkdirSync(held);
    writeFixture(root, repo);
    const repositories = [{ repo, defaultBranch: 'main', sourceClone: root }];
    if (shmIsTmpfs) {
      shmTemp = fs.mkdtempSync('/dev/shm/codegraph-retirement-routes-');
      shmRoot = path.join(shmTemp, 'checkout');
      writeFixture(shmRoot, shmRepo, true);
      repositories.push({ repo: shmRepo, defaultBranch: 'main', sourceClone: shmRoot });
    }
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(config, JSON.stringify({ store, repositories }));
    const { generation } = await buildBase(repo);
    base = path.join(store, repo, 'bases', generation, 'codegraph.db');
    const configured = sharedCheckout(root);
    if (!configured) throw new Error('Missing shared retirement routes fixture');
    checkout = configured;
    if (shmIsTmpfs) {
      await buildBase(shmRepo);
      shmCheckout = sharedCheckout(shmRoot);
    }
    for (const [name, text] of Object.entries(sources)) {
      fs.mkdirSync(path.dirname(path.join(outside, name)), { recursive: true });
      fs.writeFileSync(path.join(outside, name), text);
    }
    spy = path.join(temp, 'spy.cjs');
    fs.writeFileSync(spy, `
const fs = require('node:fs');
const os = require('node:os');
const native = require(${JSON.stringify(path.join(distShared, 'source-witness-linux.js'))});
const log = process.env.SPY_LOG;
const roots = JSON.parse(process.env.SPY_ROOTS || '[]');
const write = event => { if (log) fs.appendFileSync(log, JSON.stringify(event) + '\\n'); };
const resolved = fd => { try { return fs.readlinkSync('/proc/self/fd/' + fd); } catch { return ''; } };
const watched = name => roots.some(prefix => name.startsWith(prefix + '/')) && !/\\/(\\.git|\\.codegraph)(\\/|$)/.test(name);
if (process.env.SPY_GVISOR === '1') {
  os.version = () => ${JSON.stringify(gVisorKernel.version)};
  os.release = () => ${JSON.stringify(gVisorKernel.release)};
}
const openSync = fs.openSync;
fs.openSync = (name, flags, ...rest) => {
  const fd = openSync(name, flags, ...rest);
  if ((Number(flags || 0) & (native.O_PATH | fs.constants.O_DIRECTORY)) === 0) {
    const target = resolved(fd);
    if (watched(target)) write({ payload: target, via: 'openSync' });
  }
  return fd;
};
const readSync = fs.readSync;
fs.readSync = (fd, ...rest) => {
  const count = readSync(fd, ...rest);
  const target = resolved(fd);
  if (count > 0 && watched(target)) write({ read: target, bytes: count });
  return count;
};
require('node:module').syncBuiltinESMExports();
if (typeof native.openPayloadAt === 'function') {
  const original = native.openPayloadAt;
  native.openPayloadAt = (...args) => {
    const fd = original(...args);
    write({ payload: resolved(fd), via: 'openPayloadAt' });
    return fd;
  };
}
for (const method of ['openWalkedSourceAt', 'openWalkedDirectoryAt']) {
  const original = native[method];
  if (typeof original !== 'function') continue;
  native[method] = (...args) => {
    const opened = original(...args);
    write({ walk: args[1], receipt: opened.receipt, crossed: opened.crossed, rootMount: native.sourceMountId(args[0]) });
    return opened;
  };
}
const seek = native.seekSourceExtent;
native.seekSourceExtent = (...args) => { write({ seek: true }); return seek(...args); };
const lease = native.readWithSourceWitness;
native.readWithSourceWitness = (...args) => { write({ lease: true }); return lease(...args); };
`);
  });

  beforeEach(async () => {
    await initShared(checkout);
    await settle();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (temp) {
      for (const name of fs.readdirSync(outside, { recursive: true }) as string[]) {
        try { fs.chmodSync(path.join(outside, name), 0o700); } catch { /* best effort */ }
      }
      fs.rmSync(temp, { recursive: true, force: true });
    }
    if (shmTemp) fs.rmSync(shmTemp, { recursive: true, force: true });
  });

  function requireExt4(ctx: TestContext) {
    if (fs.statfsSync(root).type !== extFilesystem) ctx.skip();
  }

  /** The verifier refuses reads in the ctime tick of a file; let fixture edits age past it. */
  async function settle(...extra: string[]) {
    const times: number[] = [];
    const visit = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === '.codegraph') continue;
        const filename = path.join(directory, entry.name);
        times.push(fs.lstatSync(filename).ctimeMs);
        if (entry.isDirectory()) visit(filename);
      }
    };
    for (const directory of [root, outside, ...extra]) visit(directory);
    const waitMs = Math.ceil(Math.max(...times) + 1100 - Date.now());
    if (waitMs > 0) await delay(waitMs);
  }

  /** Replace a checkout entry with a symbolic link for one test; the original inode is kept and restored. */
  function linkInPlace(name: string, target: string): () => void {
    const filename = path.join(root, name);
    const saved = path.join(held, name.replaceAll('/', '__'));
    fs.renameSync(filename, saved);
    fs.symlinkSync(target, filename);
    return () => {
      fs.rmSync(filename, { force: true });
      fs.renameSync(saved, filename);
    };
  }

  interface RunOptions {
    preload?: string[];
    env?: NodeJS.ProcessEnv;
    checkout?: string;
    /** Shell commands run in a new user and mount namespace before the verifier starts there. */
    namespace?: string;
    /** The process ID of a held namespace (see `holdNamespace`); the verifier runs in its user and mount namespace. */
    enter?: number;
    log?: string;
  }

  function runVerifier(request: Record<string, unknown>, options: RunOptions = {}) {
    const requestRoot = options.checkout ?? root;
    const body = JSON.stringify({ checkout: requestRoot, directory: '.codegraph', budgetMS: 30_000, ...request });
    const node = [...WASM_RUNTIME_FLAGS, ...(options.preload ?? []).flatMap(file => ['--require', file]),
      cli, 'retirement-verifier', '--native-root-fd', '3'];
    const env = {
      ...process.env, CODEGRAPH_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      SPY_ROOTS: JSON.stringify([requestRoot, outside]), ...(options.log ? { SPY_LOG: options.log } : {}), ...options.env,
    };
    let result: SpawnSyncReturns<string>;
    if (options.namespace !== undefined || options.enter !== undefined) {
      const enter = options.enter === undefined
        ? ['unshare', '-Urm'] : ['nsenter', '-t', String(options.enter), '-U', '-m', '--preserve-credentials'];
      result = spawnSync(enter[0]!, [...enter.slice(1), 'sh', '-ec', `${options.namespace ?? ''}\nexec "$0" "$@" 3<"$ROUTES_ROOT"`,
        process.execPath, ...node], {
        cwd: requestRoot, encoding: 'utf8', input: `${body}\n`, timeout: 60_000, env: { ...env, ROUTES_ROOT: requestRoot },
      });
    } else {
      const fd = fs.openSync(requestRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        result = spawnSync(process.execPath, node, {
          cwd: requestRoot, encoding: 'utf8', input: `${body}\n`, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 60_000, env,
        });
      } finally { fs.closeSync(fd); }
    }
    expect(result.error).toBeUndefined();
    expect(result.status, String(result.stderr)).toBe(0);
    return { reply: JSON.parse(String(result.stdout)) as Reply, stderr: String(result.stderr) };
  }

  function progressCheckpoint(reply: Reply): NonNullable<Reply['verificationCheckpoint']> {
    expect(reply).toMatchObject({ contentCheck: 'unknown', mismatched: [], unreadable: [] });
    expect(reply.verificationCheckpoint?.reason).toBe('time-cap');
    expect(reply.verificationCheckpoint!.checkedFiles).toBeGreaterThan(0);
    return reply.verificationCheckpoint!;
  }

  function spyLog(name: string): { file: string; events: () => SpyEvent[] } {
    const file = path.join(temp, `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
    return {
      file,
      events: () => fs.existsSync(file)
        ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as SpyEvent) : [],
    };
  }

  function manifestPaths(): string[] {
    return withDatabase(base, db => db.prepare('SELECT path FROM retirement_content').all().map(row => String(row.path)));
  }

  /** Run `action` inside the final validation, right before the reply is released. */
  function finalValidationHook(name: string, action: string): string {
    const file = path.join(temp, `${name}.cjs`);
    fs.writeFileSync(file, `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const check = require(${JSON.stringify(path.join(distShared, 'retirement-native-check.js'))});
const verify = check.verifyNativeRetirementContent;
check.verifyNativeRetirementContent = (...args) => {
  const result = verify(...args);
  const validate = result.validate;
  if (validate) result.validate = (...rest) => {
    ${action}
    return validate(...rest);
  };
  return result;
};
`);
    return file;
  }

  it('computes the scope digest with the S7 formula', () => {
    expect(retirementScopeDigest(['linked/outside.go', 'indexed.go']))
      .toBe('3ea1704f850d38db2a13c3c87cec2a402f4e0454375d83465e57a5846a67e9f9');
    expect(retirementScopeDigest(['linked/outside.go', 'indexed.go'])).toBe(s7ScopeDigest(['indexed.go', 'linked/outside.go']));
  });

  it('microvm: a manifest path that is an untracked link to a file outside the checkout gives match with the walk recorded', async ctx => {
    requireExt4(ctx);
    const target = path.join(outside, 'linked.ts');
    const restore = linkInPlace('linked.ts', target);
    try {
      const log = spyLog('microvm-link');
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file });
      expect(reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [], route: 'microvm' });
      expect(reply.sandboxOnly).toBeUndefined();
      const walks = log.events().filter(event => event.walk === 'linked.ts');
      expect(walks.length).toBeGreaterThan(0);
      expect(walks.every(event => event.crossed && event.receipt?.includes(hex(target)))).toBe(true);
      expect(log.events().filter(event => event.payload === target).map(event => event.via)).toContain('openPayloadAt');
    } finally { restore(); }
  }, 120_000);

  it('native-runc: the same link gives sandbox-required naming exactly that path, with records for every other manifest path', async ctx => {
    requireExt4(ctx);
    const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
    try {
      const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] });
      expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['linked.ts'], mismatched: [], unreadable: [],
        route: 'native-runc' });
      const manifest = manifestPaths();
      const recorded = reply.records!.map(record => record.path);
      expect(new Set(recorded).size).toBe(recorded.length);
      expect(recorded.filter(name => reply.sandboxOnly!.includes(name))).toEqual([]);
      expect(sortBytewise([...recorded, ...reply.sandboxOnly!])).toEqual(sortBytewise(manifest));
      expect(reply.publication).toMatchObject({ scopeDigest: s7ScopeDigest(manifest), overlayRevision: expect.any(Number) });
      expect(reply.publication!.overlayDigest).toMatch(/^[0-9a-f]{64}$/);
      for (const record of reply.records!) {
        expect(record).toMatchObject({ version: expect.any(String), language: expect.any(String), readStartNs: expect.stringMatching(/^[0-9]+$/),
          stable: expect.any(Boolean) });
      }
      // One census per pass, taken before any record's read.
      expect(reply.census).toMatchObject({ digest: expect.stringMatching(/^[0-9a-f]{64}$/), startNs: expect.stringMatching(/^[0-9]+$/) });
      expect(reply.records!.every(record => BigInt(record.readStartNs) >= BigInt(reply.census!.startNs))).toBe(true);
      expect(reply.records!.find(record => record.path === 'alias.ts')?.link).toMatchObject({ key: expect.any(String), text: hex('alpha.ts') });
    } finally { restore(); }
  }, 120_000);

  it('native-runc: a directory role mount puts its manifest file in sandboxOnly', async ctx => {
    requireExt4(ctx);
    const { reply } = runVerifier({ route: 'native-runc', roleMounts: ['sub'] });
    expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['sub/role.ts'] });
    expect(reply.records!.map(record => record.path)).not.toContain('sub/role.ts');
  }, 120_000);

  it('native-runc: a file role mount puts that manifest file in sandboxOnly', async ctx => {
    requireExt4(ctx);
    const { reply } = runVerifier({ route: 'native-runc', roleMounts: ['sub/role.ts'] });
    expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['sub/role.ts'] });
  }, 120_000);

  it('native-runc: a request without roleMounts gives unknown', async ctx => {
    requireExt4(ctx);
    expect(runVerifier({ route: 'native-runc', roleMounts: [] }).reply.contentCheck).toBe('match');
    expect(runVerifier({ route: 'native-runc' }).reply).toMatchObject({ contentCheck: 'unknown' });
  }, 120_000);

  it.for([
    [['not-in-manifest.ts'], ['not-in-manifest.ts']],
    [['../x'], ['../x']],
    [['alpha.ts', 'alpha.ts'], ['alpha.ts']],
  ])('filter %j outside the scope gives unknown before any source payload open', async ([paths, bad], ctx) => {
    requireExt4(ctx);
    const log = spyLog('filter-outside');
    const { reply } = runVerifier({ route: 'microvm', paths }, { preload: [spy], log: log.file });
    expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: bad });
    expect(log.events().filter(event => event.payload)).toEqual([]);
  }, 120_000);

  it('microvm: a filter [p] opens only p for payload and still matches', async ctx => {
    requireExt4(ctx);
    const log = spyLog('filter-one');
    const { reply } = runVerifier({ route: 'microvm', paths: ['beta.ts'] }, { preload: [spy], log: log.file });
    expect(reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
    const opened = new Set(log.events().filter(event => event.payload).map(event => event.payload));
    expect([...opened]).toEqual([path.join(root, 'beta.ts')]);
    const empty = spyLog('filter-empty');
    expect(runVerifier({ route: 'microvm', paths: [] }, { preload: [spy], log: empty.file }).reply.contentCheck).toBe('match');
    expect(empty.events().filter(event => event.payload)).toEqual([]);
  }, 120_000);

  describe('native-runc final pass', () => {
    function firstPass(options?: RunOptions) {
      const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] }, options);
      expect(reply.contentCheck).toBe('sandbox-required');
      return reply;
    }

    function finalPass(first: Reply, overrides: Record<string, unknown> = {}, options: RunOptions = {}) {
      return runVerifier({
        route: 'native-runc', roleMounts: [], finalPass: true, records: first.records, census: first.census,
        publication: first.publication, ...overrides,
      }, options).reply;
    }

    it('records round trip: with every manifest path on the role side, an unchanged census entry gives match', async ctx => {
      requireExt4(ctx);
      expect(sortBytewise(manifestPaths())).toEqual(sortBytewise(fixturePaths));
      // The role mounts every indexed path and the census directory, so the native reader reads no file.
      const roleMounts = [...fixturePaths, 'extra'];
      const first = runVerifier({ route: 'native-runc', roleMounts }).reply;
      expect(first).toMatchObject({ contentCheck: 'sandbox-required', records: [], route: 'native-runc' });
      expect(sortBytewise(first.sandboxOnly!)).toEqual(sortBytewise(fixturePaths));
      const { reply: standIn } = runVerifier({ route: 'microvm', paths: first.sandboxOnly, publication: first.publication });
      expect(standIn).toMatchObject({ contentCheck: 'match', route: 'microvm', publication: first.publication });
      const final = () => finalPass(first, { roleMounts });
      expect(final()).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [], route: 'native-runc' });
      // The census entry changes after the first pass, so the sandbox may not have read what is there now.
      const added = path.join(root, 'extra', 'added.txt');
      fs.writeFileSync(added, 'x\n');
      try {
        await settle();
        expect(final()).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { fs.rmSync(added, { force: true }); }
    }, 180_000);

    it('records round trip: a census entry changed within the timestamp granularity before the census start gives unknown', async ctx => {
      requireExt4(ctx);
      const roleMounts = [...fixturePaths, 'extra'];
      const extra = path.join(root, 'extra');
      const added = path.join(extra, 'racy.txt');
      // The change lands in the first pass right before it reads the census clock. On a mount with coarse
      // timestamps, a change right after that read can carry the same change time.
      const hook = path.join(temp, `census-racy-${Date.now()}.cjs`);
      fs.writeFileSync(hook, `
const fs = require('node:fs');
const native = require(${JSON.stringify(path.join(distShared, 'source-witness-linux.js'))});
const clock = native.retirementClockNs;
let done = false;
native.retirementClockNs = () => {
  if (!done) {
    done = true;
    fs.writeFileSync(${JSON.stringify(added)}, 'x\\n');
  }
  return clock();
};
`);
      const censusAge = (reply: Reply) => BigInt(reply.census!.startNs) - fs.lstatSync(extra, { bigint: true }).ctimeNs;
      try {
        const racy = runVerifier({ route: 'native-runc', roleMounts }, { preload: [hook] }).reply;
        expect(racy).toMatchObject({ contentCheck: 'sandbox-required', records: [], route: 'native-runc' });
        expect(fs.existsSync(added)).toBe(true);
        // The entry changed before the census start, but not by more than the granularity.
        expect(censusAge(racy)).toBeGreaterThan(0n);
        expect(censusAge(racy)).toBeLessThanOrEqual(timestampGranularityNs);
        expect(finalPass(racy, { roleMounts })).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
        // The same entry, older than the granularity at a new census, still gives match.
        await settle();
        const aged = runVerifier({ route: 'native-runc', roleMounts }).reply;
        expect(aged).toMatchObject({ contentCheck: 'sandbox-required', records: [], route: 'native-runc' });
        expect(censusAge(aged)).toBeGreaterThan(timestampGranularityNs);
        expect(finalPass(aged, { roleMounts })).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [], route: 'native-runc' });
      } finally { fs.rmSync(added, { force: true }); }
    }, 180_000);

    it('native-runc final pass: first-pass records give match', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const reply = finalPass(firstPass());
        expect(reply).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [], route: 'native-runc' });
        expect(reply.sandboxOnly).toBeUndefined();
        expect(reply.records).toBeUndefined();
      } finally { restore(); }
    }, 120_000);

    it('native-runc final pass: a recorded file edited between the passes is not match', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      const beta = path.join(root, 'beta.ts');
      try {
        const first = firstPass();
        fs.writeFileSync(beta, sources['beta.ts']!.replace('2', '7'));
        await settle();
        expect(finalPass(first)).toMatchObject({ contentCheck: 'unknown', unreadable: ['beta.ts'], route: 'native-runc' });
      } finally {
        fs.writeFileSync(beta, sources['beta.ts']!);
        restore();
      }
    }, 120_000);

    it('native-runc final pass: a different publication gives unknown', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass();
        const publication = { ...first.publication!, overlayRevision: first.publication!.overlayRevision + 1 };
        expect(finalPass(first, { publication })).toMatchObject({ contentCheck: 'unknown' });
        expect(finalPass(first, { publication: undefined })).toMatchObject({ contentCheck: 'unknown' });
      } finally { restore(); }
    }, 120_000);

    it('native-runc final pass: a census that is missing or not the first pass\'s gives unknown', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass();
        const forged = { ...first.census!, digest: '0'.repeat(64) };
        expect(finalPass(first, { census: forged })).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'], route: 'native-runc' });
        // A final pass without a census is refused as an invalid request, before the checkout is opened.
        const refused = finalPass(first, { census: undefined });
        expect(refused).toMatchObject({ contentCheck: 'unknown' });
        expect(refused.route).toBeUndefined();
        expect(finalPass(first)).toMatchObject({ contentCheck: 'match', route: 'native-runc' });
      } finally { restore(); }
    }, 120_000);

    it('native-runc final pass: a new symlink gives unknown, never sandbox-required', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass();
        const restoreBeta = linkInPlace('beta.ts', path.join(outside, 'beta.ts'));
        try {
          await settle();
          expect(finalPass(first)).toMatchObject({ contentCheck: 'unknown' });
        } finally { restoreBeta(); }
        const added = path.join(root, 'added.ts');
        fs.symlinkSync(path.join(outside, 'beta.ts'), added);
        try {
          await settle();
          expect(finalPass(first)).toMatchObject({ contentCheck: 'unknown' });
        } finally { fs.rmSync(added); }
      } finally { restore(); }
    }, 120_000);

    it('native-runc final pass: a racily clean record is read again after the timestamp tick', async ctx => {
      requireExt4(ctx);
      const subject = path.join(root, 'alpha.ts');
      const racy = path.join(temp, 'racy-alpha.cjs');
      fs.writeFileSync(racy, `
const fs = require('node:fs');
const native = require(${JSON.stringify(path.join(distShared, 'source-witness-linux.js'))});
const observe = native.readWithSourceWitness;
native.readWithSourceWitness = (fd, read) => {
  const result = observe(fd, read);
  if (result.witness && fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(subject)}) {
    result.witness.startRealtimeNs = fs.fstatSync(fd, { bigint: true }).ctimeNs + 1n;
  }
  return result;
};
`);
      const wrongDigest = path.join(temp, 'wrong-alpha-digest.cjs');
      fs.writeFileSync(wrongDigest, `
const fs = require('node:fs');
const sparse = require(${JSON.stringify(path.join(distShared, 'retirement-sparse-source.js'))});
const read = sparse.readRetirementContent;
sparse.readRetirementContent = (fd, ...rest) => {
  const result = read(fd, ...rest);
  if (fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(subject)}) {
    fs.appendFileSync(${JSON.stringify(path.join(temp, 'alpha-reads.log'))}, 'read\\n');
    return { ...result, canonicalDigest: '0'.repeat(64) };
  }
  return result;
};
`);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const { reply: first } = runVerifier({ route: 'native-runc', roleMounts: [] }, { preload: [racy] });
        expect(first.contentCheck).toBe('sandbox-required');
        expect(first.records!.filter(record => !record.stable).map(record => record.path)).toEqual(['alias.ts', 'alpha.ts']);
        expect(finalPass(first)).toMatchObject({ contentCheck: 'match' });
        fs.rmSync(path.join(temp, 'alpha-reads.log'), { force: true });
        expect(finalPass(first, {}, { preload: [wrongDigest] })).toMatchObject({ contentCheck: 'mismatch', mismatched: ['alias.ts', 'alpha.ts'] });
        expect(fs.readFileSync(path.join(temp, 'alpha-reads.log'), 'utf8')).toBe('read\n');
        expect(finalPass(first, {}, { preload: [racy] })).toMatchObject({ contentCheck: 'unknown', unreadable: ['alias.ts', 'alpha.ts'] });
      } finally { restore(); }
    }, 180_000);

    function racyCheckpointPreloads() {
      const alpha = path.join(root, 'alpha.ts');
      const role = path.join(root, 'sub/role.ts');
      const racy = path.join(temp, 'racy-checkpoint.cjs');
      fs.writeFileSync(racy, `
const fs = require('node:fs');
const native = require(${JSON.stringify(path.join(distShared, 'source-witness-linux.js'))});
const observe = native.readWithSourceWitness;
native.readWithSourceWitness = (fd, read) => {
  const result = observe(fd, read);
  if (result.witness && ${JSON.stringify([alpha, role])}.includes(fs.readlinkSync('/proc/self/fd/' + fd))) {
    result.witness.startRealtimeNs = fs.fstatSync(fd, { bigint: true }).ctimeNs + 1n;
  }
  return result;
};
`);
      const cap = path.join(temp, 'cap-final-pass.cjs');
      fs.writeFileSync(cap, `
const { performance } = require('node:perf_hooks');
const scope = require(${JSON.stringify(path.join(distShared, 'retirement-native-scope.js'))});
const sparse = require(${JSON.stringify(path.join(distShared, 'retirement-sparse-source.js'))});
const expire = () => { performance.now = () => Number.MAX_SAFE_INTEGER; };
const stage = process.env.FIXTURE_CAP;
const scan = scope.scanNativeRetirementScope;
let scans = 0;
scope.scanNativeRetirementScope = (...args) => {
  scans++;
  if ((stage === 'initial-scan' && scans === 1) || (stage === 'validation-scan' && scans === 2)) expire();
  const result = scan(...args);
  if (stage === 'before-reread' && scans === 1) expire();
  return result;
};
const read = sparse.readRetirementContent;
sparse.readRetirementContent = (...args) => {
  const result = read(...args);
  if (stage === 'after-reread') expire();
  return result;
};
`);
      return { alpha, role, racy, cap };
    }

    it('native-runc final pass makes progress even if the cap expires before rereads', async ctx => {
      requireExt4(ctx);
      const { alpha, role, racy, cap } = racyCheckpointPreloads();
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass({ preload: [racy] });
        expect(first.records!.filter(record => !record.stable).map(record => record.path))
          .toEqual(['alias.ts', 'alpha.ts', 'sub/role.ts']);

        // Every final-pass request compares every record, so each of its checkpoints counts them all.
        const compared = first.records!.length;
        expect(compared).toBe(fixturePaths.length - first.sandboxOnly!.length);
        const capped = (stage: string, cursor?: string) =>
          finalPass(first, { cursor }, { preload: [cap], env: { FIXTURE_CAP: stage } });
        const initial = progressCheckpoint(capped('before-reread'));
        expect(initial).toMatchObject({ cursor: '1', checkedFiles: compared });
        const cursor = initial.cursor;
        expect(progressCheckpoint(capped('before-reread', cursor))).toMatchObject({ cursor: '2', checkedFiles: compared });
        expect(progressCheckpoint(capped('validation-scan', cursor))).toMatchObject({ cursor: '2', checkedFiles: compared });
        // The initial scope scan cannot count a reread until it finishes.
        expect(capped('initial-scan', cursor)).toMatchObject({
          contentCheck: 'unknown', mismatched: [], unreadable: [],
          verificationCheckpoint: { cursor: '1', checkedFiles: 0, reason: 'time-cap' },
        });
        for (const invalid of ['-1', '1.5', '3', 'bad']) {
          expect(progressCheckpoint(capped('after-reread', invalid)), invalid).toMatchObject({ cursor: '1', checkedFiles: compared });
        }

        const log = spyLog('resume-racy');
        expect(finalPass(first, { cursor }, { preload: [spy], log: log.file }))
          .toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
        expect(log.events().flatMap(event => event.payload ? [event.payload] : [])).toEqual([role]);
        fs.writeFileSync(alpha, sources['alpha.ts']!.replace('1', '7'));
        try {
          expect(finalPass(first, { cursor })).toMatchObject({ contentCheck: 'unknown', unreadable: ['alias.ts', 'alpha.ts'] });
        } finally { fs.writeFileSync(alpha, sources['alpha.ts']!); }
      } finally { restore(); }
    }, 180_000);

    it('native-runc final pass resumed at the end of the rereads still validates within the time cap', async ctx => {
      requireExt4(ctx);
      const { racy, cap } = racyCheckpointPreloads();
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass({ preload: [racy] });
        const compared = first.records!.length;
        const validationCap = { preload: [cap], env: { FIXTURE_CAP: 'validation-scan' } };
        const saved = progressCheckpoint(finalPass(first, {}, validationCap));
        expect(saved).toMatchObject({ cursor: '2', checkedFiles: compared });

        // Only validation is left at this cursor, and a cap before or during its scan saves the same checkpoint.
        for (const stage of ['before-reread', 'validation-scan']) {
          const resumed = finalPass(first, { cursor: saved.cursor }, { preload: [cap], env: { FIXTURE_CAP: stage } });
          expect(progressCheckpoint(resumed), stage).toMatchObject({ cursor: saved.cursor, checkedFiles: compared });
        }
        const log = spyLog('resume-at-end');
        const resumed = finalPass(first, { cursor: saved.cursor }, { preload: [spy], log: log.file });
        expect(resumed).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
        expect(resumed.verificationCheckpoint).toBeUndefined();
        // No reread is left, so the resume opens no payload.
        expect(log.events().filter(event => event.payload || event.read)).toEqual([]);
      } finally { restore(); }
    }, 180_000);

    it('native-runc final pass with only stable records: validation at the time cap gives a checkpoint, and its resume gives match', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        await settle();
        const first = firstPass();
        expect(first.records!.length).toBeGreaterThan(0);
        expect(first.records!.filter(record => !record.stable)).toEqual([]);
        // With no racy record the final pass rereads nothing: all its work is validation.
        const log = spyLog('stable-final');
        expect(finalPass(first, {}, { preload: [spy], log: log.file })).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
        expect(log.events().filter(event => event.payload || event.read)).toEqual([]);
        const expire = finalValidationHook('stable-final-cap', `
const { performance } = require('node:perf_hooks');
performance.now = () => Number.MAX_SAFE_INTEGER;`);
        const saved = progressCheckpoint(finalPass(first, {}, { preload: [expire] }));
        expect(saved).toMatchObject({ cursor: '0', checkedFiles: first.records!.length });
        const resumed = finalPass(first, { cursor: saved.cursor });
        expect(resumed).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
        expect(resumed.verificationCheckpoint).toBeUndefined();
      } finally { restore(); }
    }, 120_000);

    const roundTrips: Array<[string, string, 'match' | 'unknown']> = [
      ['nothing changes', '', 'match'],
      ['a native-proven file changes its bytes', 'fs.writeFileSync(beta, changed);', 'unknown'],
      ['a native-proven file is replaced by a new inode with the same bytes',
        'fs.writeFileSync(staged, same); fs.renameSync(staged, beta);', 'unknown'],
    ];

    it.for(roundTrips)('records round trip: native-runc first pass, microvm stand-in for paths = sandboxOnly while %s, native-runc final pass',
      async ([, action, outcome], ctx) => {
        requireExt4(ctx);
        const beta = path.join(root, 'beta.ts');
        const original = fs.readFileSync(beta);
        const marker = path.join(temp, `stand-in-${Date.now()}.log`);
        const hook = path.join(temp, `stand-in-${Date.now()}.cjs`);
        // The change lands while the stand-in reader reads the sandbox-only path, after the native first pass.
        fs.writeFileSync(hook, `
const fs = require('node:fs');
const sparse = require(${JSON.stringify(path.join(distShared, 'retirement-sparse-source.js'))});
const beta = ${JSON.stringify(beta)};
const staged = ${JSON.stringify(path.join(root, '.beta-staged'))};
const same = ${JSON.stringify(sources['beta.ts'])};
const changed = ${JSON.stringify(sources['beta.ts']!.replace('2', '7'))};
const read = sparse.readRetirementContent;
let done = false;
sparse.readRetirementContent = (...args) => {
  const result = read(...args);
  if (!done) {
    done = true;
    ${action}
    fs.appendFileSync(${JSON.stringify(marker)}, 'read\\n');
  }
  return result;
};
`);
        const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
        try {
          await settle();
          const first = firstPass();
          const recorded = first.records!.map(record => record.path);
          expect(first.sandboxOnly).toEqual(['linked.ts']);
          expect(recorded.filter(name => first.sandboxOnly!.includes(name))).toEqual([]);
          expect(sortBytewise([...recorded, ...first.sandboxOnly!])).toEqual(sortBytewise(manifestPaths()));
          const { reply: standIn } = runVerifier(
            { route: 'microvm', paths: first.sandboxOnly, publication: first.publication }, { preload: [hook] });
          expect(standIn).toMatchObject({ contentCheck: 'match', route: 'microvm', publication: first.publication });
          expect(fs.readFileSync(marker, 'utf8')).toBe('read\n');
          const final = finalPass(first);
          if (outcome === 'match') expect(final).toMatchObject({ contentCheck: 'match', route: 'native-runc', publication: first.publication });
          else expect(final).toMatchObject({ contentCheck: 'unknown', unreadable: ['beta.ts'], route: 'native-runc' });
        } finally {
          fs.writeFileSync(beta, original);
          restore();
        }
      }, 180_000);

    it('records round trip: a native-runc final pass without records gives unknown as a contract fault', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      try {
        const first = firstPass();
        const { reply } = runVerifier({
          route: 'native-runc', roleMounts: [], finalPass: true, census: first.census, publication: first.publication,
        });
        expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'] });
        // Refused as an invalid request, before the checkout is opened, so the reply names no route.
        expect(reply.route).toBeUndefined();
      } finally { restore(); }
    }, 120_000);

    it('native-runc final pass: a tracked link target replaced by a hard link to equal bytes is never match', async ctx => {
      requireExt4(ctx);
      const alpha = path.join(root, 'alpha.ts');
      const copy = path.join(outside, 'alpha.ts');
      const original = path.join(held, 'alpha.original');
      const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
      fs.linkSync(alpha, original);
      try {
        await settle();
        const first = firstPass();
        const staged = path.join(root, '.alpha-replacement');
        fs.linkSync(copy, staged);
        fs.renameSync(staged, alpha);
        await settle();
        expect(fs.statSync(alpha).ino).toBe(fs.statSync(copy).ino);
        expect(finalPass(first).contentCheck).toBe('unknown');
      } finally {
        fs.renameSync(original, alpha);
        restore();
      }
    }, 120_000);
  });

  it('microvm: a same-content retarget of a link between the first read and the final pass gives unknown', async ctx => {
    requireExt4(ctx);
    const second = path.join(outside, 'linked-copy.ts');
    fs.writeFileSync(second, sources['linked.ts']!);
    const filename = path.join(root, 'linked.ts');
    const restore = linkInPlace('linked.ts', path.join(outside, 'linked.ts'));
    try {
      await settle();
      const hook = finalValidationHook('retarget-same-content', `
fs.unlinkSync(${JSON.stringify(filename)});
fs.symlinkSync(${JSON.stringify(second)}, ${JSON.stringify(filename)});`);
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [hook] });
      expect(fs.readlinkSync(filename)).toBe(second);
      expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['linked.ts'] });
    } finally {
      restore();
      fs.rmSync(second, { force: true });
    }
  }, 120_000);

  it('microvm: changed link text that reaches the same file between the first read and the final pass gives unknown', async ctx => {
    requireExt4(ctx);
    const target = path.join(outside, 'linked.ts');
    const filename = path.join(root, 'linked.ts');
    const restore = linkInPlace('linked.ts', target);
    try {
      await settle();
      const hook = finalValidationHook('retarget-same-file', `
fs.unlinkSync(${JSON.stringify(filename)});
fs.symlinkSync(${JSON.stringify(`${outside}/./sub/../linked.ts`)}, ${JSON.stringify(filename)});`);
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [hook] });
      expect(fs.realpathSync(filename)).toBe(target);
      expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['linked.ts'] });
    } finally { restore(); }
  }, 120_000);

  it('microvm: an oversize mode-000 file reached through a link outside the checkout gets its stamp from statx alone', async ctx => {
    requireExt4(ctx);
    expect(process.getuid?.()).not.toBe(0);
    const target = path.join(outside, 'big.ts');
    fs.writeFileSync(target, '');
    fs.truncateSync(target, oversize);
    fs.chmodSync(target, 0o000);
    const restore = linkInPlace('big.ts', target);
    try {
      await settle();
      expect(() => fs.openSync(target, 'r')).toThrow(/EACCES/);
      const log = spyLog('oversize-walk');
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file });
      expect(reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
      expect(log.events().some(event => event.walk === 'big.ts' && event.receipt?.includes(hex(target)))).toBe(true);
      expect(log.events().filter(event => event.payload === target)).toEqual([]);
    } finally {
      restore();
      fs.chmodSync(target, 0o600);
      fs.rmSync(target);
    }
  }, 120_000);

  describe('route and view gate', () => {
    /** The request's reply and the payloads it opened or read, with the spy's kernel identity as `env` sets it. */
    function gatedRun(name: string, request: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
      const log = spyLog(name);
      const { reply } = runVerifier(request, { preload: [spy], log: log.file, env });
      return { reply, payloads: log.events().filter(event => event.payload || event.read) };
    }

    it('route gate: the sandbox route on a native ext4 view gives unknown before any payload open', async ctx => {
      requireExt4(ctx);
      const refused = gatedRun('gate-sandbox', { route: 'sandbox' });
      expect(refused.reply).toMatchObject({ contentCheck: 'unknown', mismatched: [], unreadable: ['.'], route: 'sandbox' });
      expect(refused.payloads).toEqual([]);
      // Control: the same native view on the microvm route reads the payloads and matches.
      const read = gatedRun('gate-sandbox-control', { route: 'microvm' });
      expect(read.reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
      expect(read.payloads.length).toBeGreaterThan(0);
    }, 60_000);

    it.for([
      ['microvm', { route: 'microvm' }],
      ['native-runc', { route: 'native-runc', roleMounts: [] }],
    ] as const)('route gate: the %s route under the recorded gVisor kernel gives unknown before any payload open', async ([route, request], ctx) => {
      requireExt4(ctx);
      const refused = gatedRun(`gate-gvisor-${route}`, request, { SPY_GVISOR: '1' });
      expect(refused.reply).toMatchObject({ contentCheck: 'unknown', mismatched: [], unreadable: ['.'], route });
      expect(refused.payloads).toEqual([]);
      // Control: without the recorded gVisor kernel the same request reads the payloads and matches.
      const read = gatedRun(`gate-gvisor-${route}-control`, request);
      expect(read.reply).toMatchObject({ contentCheck: 'match', route });
      expect(read.payloads.length).toBeGreaterThan(0);
    }, 60_000);

    it('route gate: a missing or unknown route gives unknown', async ctx => {
      requireExt4(ctx);
      expect(runVerifier({}).reply).toMatchObject({ contentCheck: 'unknown' });
      expect(runVerifier({ route: 'pod' }).reply).toMatchObject({ contentCheck: 'unknown' });
    }, 60_000);

    it('route gate: microvm on tmpfs reads every logical byte, without extents, and gives match', async ctx => {
      if (!shmIsTmpfs || !shmCheckout) ctx.skip();
      await initShared(shmCheckout!);
      await settle(shmRoot);
      const sparse = path.join(shmRoot, 'sparse.ts');
      const { size, blocks } = fs.statSync(sparse);
      expect(size).toBe(sparseTailOffset + Buffer.byteLength(sparseTail));
      // The fixture really has a hole on tmpfs, so an extent read would skip bytes.
      expect(blocks * 512).toBeLessThan(size);
      const log = spyLog('tmpfs-dense');
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file, checkout: shmRoot });
      expect(reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
      expect(log.events().filter(event => event.seek || event.lease)).toEqual([]);
      const bytes = log.events().filter(event => event.read === sparse).reduce((sum, event) => sum + event.bytes!, 0);
      expect(bytes).toBe(size);
    }, 120_000);

    it('route gate: native-runc on tmpfs gives unknown before any payload open', async ctx => {
      if (!shmIsTmpfs || !shmCheckout) ctx.skip();
      await initShared(shmCheckout!);
      await settle(shmRoot);
      const log = spyLog('tmpfs-native-runc');
      const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] },
        { preload: [spy], log: log.file, checkout: shmRoot });
      // Its control is the microvm route on the same tmpfs checkout, which reads every byte and gives match.
      expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'], route: 'native-runc' });
      expect(log.events().filter(event => event.payload || event.read)).toEqual([]);
    }, 120_000);

    it('route gate: microvm on ext4 reads extents and gives match', async ctx => {
      requireExt4(ctx);
      const log = spyLog('ext4-extents');
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file });
      expect(reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
      expect(log.events().some(event => event.seek)).toBe(true);
      expect(log.events().some(event => event.lease)).toBe(true);
    }, 60_000);
  });

  it('the time cap gives unknown with a checkpoint, never pending', async ctx => {
    requireExt4(ctx);
    const expire = path.join(temp, 'expire-after-first-read.cjs');
    fs.writeFileSync(expire, `
const { performance } = require('node:perf_hooks');
if (process.env.FIXTURE_CAP === 'after-scope') {
  const scope = require(${JSON.stringify(path.join(distShared, 'retirement-native-scope.js'))});
  const scan = scope.scanNativeRetirementScope;
  scope.scanNativeRetirementScope = (...args) => {
    const result = scan(...args);
    performance.now = () => Number.MAX_SAFE_INTEGER;
    return result;
  };
} else {
  const sparse = require(${JSON.stringify(path.join(distShared, 'retirement-sparse-source.js'))});
  const read = sparse.readRetirementContent;
  sparse.readRetirementContent = (...args) => {
    const result = read(...args);
    performance.now = () => Number.MAX_SAFE_INTEGER;
    return result;
  };
}
`);
    for (const stage of ['after-first-read', 'after-scope']) {
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [expire], env: { FIXTURE_CAP: stage } });
      progressCheckpoint(reply);
    }
  }, 60_000);

  it('a first pass checkpoints when the scope scan reaches the time cap', async ctx => {
    requireExt4(ctx);
    const expire = path.join(temp, 'expire-during-scope.cjs');
    fs.writeFileSync(expire, `
const { performance } = require('node:perf_hooks');
const scope = require(${JSON.stringify(path.join(distShared, 'retirement-native-scope.js'))});
const scan = scope.scanNativeRetirementScope;
scope.scanNativeRetirementScope = (...args) => {
  performance.now = () => Number.MAX_SAFE_INTEGER;
  return scan(...args);
};
`);
    expect(runVerifier({ route: 'microvm' }, { preload: [expire] }).reply).toMatchObject({
      contentCheck: 'unknown', mismatched: [], unreadable: [],
      verificationCheckpoint: { cursor: '0', checkedFiles: 0, reason: 'time-cap' },
    });
  }, 60_000);

  it('a first pass checkpoints when validation reaches the time cap', async ctx => {
    requireExt4(ctx);
    const expire = finalValidationHook('expire-at-validation', `
const { performance } = require('node:perf_hooks');
performance.now = () => Number.MAX_SAFE_INTEGER;
`);
    const { reply } = runVerifier({ route: 'microvm', paths: ['beta.ts'] }, { preload: [expire] });
    expect(progressCheckpoint(reply)).toMatchObject({ cursor: '0', checkedFiles: 1 });
    const empty = runVerifier({ route: 'microvm', paths: [] }, { preload: [expire] }).reply;
    expect(empty).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
    expect(empty.verificationCheckpoint).toBeUndefined();
  }, 60_000);

  /** Where `censusCapPreload` expires the time cap inside one scope scan. */
  const censusCapEvents: Record<string, Array<{ event: string; threw?: boolean }>> = {
    // Before the first directory is listed.
    directory: [{ event: 'scan' }, { event: 'end', threw: true }],
    // After a directory is listed, before its entries are checked.
    entry: [{ event: 'scan' }, { event: 'readdir' }, { event: 'end', threw: true }],
    // Inside the Git ignore census, before Git runs.
    git: [{ event: 'scan' }, { event: 'readdir' }, { event: 'ignored' }, { event: 'ignored-end', threw: true }, { event: 'end', threw: true }],
    // After the Git ignore census, before its results are used.
    loop: [{ event: 'scan' }, { event: 'readdir' }, { event: 'ignored' }, { event: 'ignored-end', threw: false }, { event: 'end', threw: true }],
  };
  const censusCaps = (['microvm', 'native-runc'] as const).flatMap(route =>
    Object.keys(censusCapEvents).flatMap(site => [1, 2].map(scan => [route, site, scan] as const)));

  /** Expire the time cap at FIXTURE_SITE in scope scan FIXTURE_SCAN (1: the request's own scan, 2: release validation). */
  function censusCapPreload(): string {
    const file = path.join(temp, 'census-cap.cjs');
    fs.writeFileSync(file, `
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const scope = require(${JSON.stringify(path.join(distShared, 'retirement-native-scope.js'))});
const { RetirementGitIgnoreCensus } = require(${JSON.stringify(path.join(distShared, 'retirement-git-ignore-census.js'))});
const site = process.env.FIXTURE_SITE;
const at = Number(process.env.FIXTURE_SCAN);
const write = event => fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(event) + '\\n');
const expire = () => { performance.now = () => Number.MAX_SAFE_INTEGER; };
let scans = 0;
let active = false;
const scan = scope.scanNativeRetirementScope;
scope.scanNativeRetirementScope = (...args) => {
  active = ++scans === at;
  if (active) write({ event: 'scan' });
  if (active && site === 'directory') expire();
  let threw = true;
  try {
    const result = scan(...args);
    threw = false;
    return result;
  } finally {
    if (active) write({ event: 'end', threw });
    active = false;
  }
};
const readdirSync = fs.readdirSync;
fs.readdirSync = (name, ...rest) => {
  const entries = readdirSync(name, ...rest);
  if (active && String(name).startsWith('/proc/self/fd/')) {
    write({ event: 'readdir' });
    if (site === 'entry') expire();
  }
  return entries;
};
require('node:module').syncBuiltinESMExports();
const ignored = RetirementGitIgnoreCensus.prototype.ignored;
RetirementGitIgnoreCensus.prototype.ignored = function (...args) {
  if (!active) return ignored.apply(this, args);
  write({ event: 'ignored' });
  if (site === 'git') expire();
  let threw = true;
  try {
    const result = ignored.apply(this, args);
    threw = false;
    return result;
  } finally {
    write({ event: 'ignored-end', threw });
    if (site === 'loop') expire();
  }
};
`);
    return file;
  }

  it.for(censusCaps)('%s: the time cap at census site %s in scope scan %i gives a checkpoint, never unreadable', async ([route, site, scan], ctx) => {
    requireExt4(ctx);
    const native = route === 'native-runc';
    const restore = native ? linkInPlace('linked.ts', path.join(outside, 'linked.ts')) : () => undefined;
    try {
      await settle();
      // The native route's cap is in its final pass, the request whose release validation is scan 2.
      const first = native ? runVerifier({ route, roleMounts: [] }).reply : undefined;
      if (first) expect(first).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['linked.ts'] });
      const request = first
        ? { route, roleMounts: [], finalPass: true, records: first.records, census: first.census, publication: first.publication }
        : { route };
      const log = path.join(temp, `census-cap-${route}-${site}-${scan}-${Date.now()}.log`);
      const { reply } = runVerifier(request, {
        preload: [censusCapPreload()], env: { FIXTURE_SITE: site, FIXTURE_SCAN: String(scan), FIXTURE_LOG: log },
      });
      // The scan under test stopped right after the cap expired at the named site.
      const events = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { event: string; threw?: boolean });
      expect(events).toEqual(censusCapEvents[site]);
      if (scan === 1) {
        // No file is checked before the request's own scan finishes.
        expect(reply).toMatchObject({
          contentCheck: 'unknown', mismatched: [], unreadable: [],
          verificationCheckpoint: { cursor: '0', checkedFiles: 0, reason: 'time-cap' },
        });
      } else {
        const checkpoint = progressCheckpoint(reply);
        if (first) expect(checkpoint.checkedFiles).toBe(first.records!.length);
        else expect(checkpoint).toMatchObject({ cursor: '0', checkedFiles: fixturePaths.length });
      }
    } finally { restore(); }
  }, 120_000);

  it('microvm: a chain of more than 40 links gives unknown', async ctx => {
    requireExt4(ctx);
    const chain = path.join(outside, 'chain');
    fs.mkdirSync(chain);
    for (let i = 0; i < 41; i++) fs.symlinkSync(`l${i + 1}`, path.join(chain, `l${i}`));
    fs.symlinkSync('../linked.ts', path.join(chain, 'l41'));
    const restore = linkInPlace('linked.ts', path.join(chain, 'l0'));
    try {
      await settle();
      expect(runVerifier({ route: 'microvm' }).reply).toMatchObject({ contentCheck: 'unknown' });
    } finally {
      restore();
      fs.rmSync(chain, { recursive: true });
    }
  }, 120_000);

  it('microvm: a link into /proc gives unknown with no payload open', async ctx => {
    requireExt4(ctx);
    const restore = linkInPlace('linked.ts', `/proc/self/root${path.join(outside, 'linked.ts')}`);
    try {
      await settle();
      const log = spyLog('proc-link');
      expect(runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file }).reply).toMatchObject({ contentCheck: 'unknown' });
      expect(log.events().filter(event => event.payload?.endsWith('/linked.ts'))).toEqual([]);
    } finally { restore(); }
  }, 120_000);

  it('refuses an invalid manifest path before codegraph.json is opened', async ctx => {
    requireExt4(ctx);
    const policy = path.join(root, 'codegraph.json');
    const inject = path.join(temp, 'invalid-manifest-path.cjs');
    fs.writeFileSync(inject, `
const CodeGraph = require(${JSON.stringify(distIndex)}).default;
const open = CodeGraph.openShared;
CodeGraph.openShared = function (...args) {
  const opened = open.apply(this, args);
  const graph = opened.graph;
  if (graph) {
    const snapshot = graph.getRetirementSnapshot;
    graph.getRetirementSnapshot = function () {
      const expected = snapshot.call(this);
      if (expected) expected.records.push({ ...expected.records[0], path: 'sub/../alpha.ts' });
      return expected;
    };
  }
  return opened;
};
`);
    fs.writeFileSync(policy, '{}');
    try {
      await settle();
      const log = spyLog('invalid-manifest-path');
      const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy, inject], log: log.file });
      expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['sub/../alpha.ts'] });
      expect(log.events().filter(event => event.payload)).toEqual([]);
    } finally { fs.rmSync(policy, { force: true }); }
  }, 60_000);

  describe('tracked links', () => {
    it('microvm: a tracked link target replaced by a hard link to equal bytes between the passes is never match', async ctx => {
      requireExt4(ctx);
      const alpha = path.join(root, 'alpha.ts');
      const copy = path.join(outside, 'alpha.ts');
      const original = path.join(held, 'alpha.original');
      fs.linkSync(alpha, original);
      try {
        // The extra link changes the ctime; a racy first read would refuse before the hook runs.
        await settle();
        const hook = finalValidationHook('hard-link-target', `
fs.linkSync(${JSON.stringify(copy)}, ${JSON.stringify(`${alpha}.staged`)});
fs.renameSync(${JSON.stringify(`${alpha}.staged`)}, ${JSON.stringify(alpha)});`);
        const { reply } = runVerifier({ route: 'microvm' }, { preload: [hook] });
        expect(fs.statSync(alpha).ino).toBe(fs.statSync(copy).ino);
        expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['alias.ts', 'alpha.ts'], route: 'microvm' });
      } finally { fs.renameSync(original, alpha); }
    }, 120_000);

    const retargets: Array<[string, (outsideDir: string, checkoutDir: string) => string, string[]]> = [
      ['link text with a .. component', () => 'sub/../alpha.ts', []],
      ['absolute link text', (_outside, checkoutDir) => path.join(checkoutDir, 'alpha.ts'), []],
      ['a link to a link', () => 'hop.lnk', ['hop.lnk']],
    ];

    it.for(retargets)('native-runc: a tracked link with %s is sandbox-required, never match', async ([, text, hops], ctx) => {
      requireExt4(ctx);
      for (const hop of hops) fs.symlinkSync('alpha.ts', path.join(root, hop));
      const restore = linkInPlace('alias.ts', text(outside, root));
      try {
        await settle();
        const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] });
        expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['alias.ts'], route: 'native-runc' });
      } finally {
        restore();
        for (const hop of hops) fs.rmSync(path.join(root, hop));
      }
    }, 120_000);

    it.for(retargets)('microvm: a tracked link with %s resolves as the kernel does and gives match with the walk recorded',
      async ([, text, hops], ctx) => {
        requireExt4(ctx);
        for (const hop of hops) fs.symlinkSync('alpha.ts', path.join(root, hop));
        const linkText = text(outside, root);
        const restore = linkInPlace('alias.ts', linkText);
        try {
          await settle();
          const log = spyLog('tracked-retarget');
          const { reply } = runVerifier({ route: 'microvm' }, { preload: [spy], log: log.file });
          expect(reply).toMatchObject({ contentCheck: 'match' });
          const walks = log.events().filter(event => event.walk === 'alias.ts');
          expect(walks.length).toBeGreaterThan(0);
          expect(walks.every(event => event.receipt?.includes(hex(linkText)))).toBe(true);
          if (hops.length > 0) expect(walks.every(event => event.receipt?.includes(hex('alpha.ts')))).toBe(true);
        } finally {
          restore();
          for (const hop of hops) fs.rmSync(path.join(root, hop));
        }
      }, 120_000);

    it('native-runc: a tracked link to a directory gives unknown', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('alias.ts', 'sub');
      try {
        await settle();
        expect(runVerifier({ route: 'native-runc', roleMounts: [] }).reply).toMatchObject({ contentCheck: 'unknown', route: 'native-runc' });
      } finally { restore(); }
    }, 120_000);

    it('microvm: a tracked link to a directory is never match', async ctx => {
      requireExt4(ctx);
      const restore = linkInPlace('alias.ts', 'sub');
      try {
        await settle();
        const { reply } = runVerifier({ route: 'microvm' });
        expect(reply.route).toBe('microvm');
        expect(reply.contentCheck).not.toBe('match');
        expect(reply.contentCheck).not.toBe('sandbox-required');
      } finally { restore(); }
    }, 120_000);

    it('microvm: a same-content retarget of the second link in a chain between the passes gives unknown', async ctx => {
      requireExt4(ctx);
      const hop = path.join(root, 'hop.lnk');
      fs.symlinkSync('alpha.ts', hop);
      const restore = linkInPlace('alias.ts', 'hop.lnk');
      try {
        await settle();
        const hook = finalValidationHook('retarget-chain', `
fs.unlinkSync(${JSON.stringify(hop)});
fs.symlinkSync('./alpha.ts', ${JSON.stringify(hop)});`);
        const { reply } = runVerifier({ route: 'microvm' }, { preload: [hook] });
        expect(fs.readlinkSync(hop)).toBe('./alpha.ts');
        expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['alias.ts'] });
      } finally {
        restore();
        fs.rmSync(hop, { force: true });
      }
    }, 120_000);
  });

  describe('mount views', () => {
    function copyOf(name: string): string {
      const directory = fs.mkdtempSync(path.join(temp, `${name}-copy-`));
      for (const [file, text] of Object.entries(sources)) {
        if (file.startsWith(`${name}/`)) fs.writeFileSync(path.join(directory, file.slice(name.length + 1)), text);
      }
      return directory;
    }

    it.runIf(bindMounts)('native-runc: a bind-mounted directory inside the checkout puts its manifest paths in sandboxOnly', async ctx => {
      requireExt4(ctx);
      const copy = copyOf('mnt');
      await settle(copy);
      const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] }, {
        namespace: `mount --bind ${JSON.stringify(copy)} ${JSON.stringify(path.join(root, 'mnt'))}`,
      });
      expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: ['mnt/inner.ts'] });
    }, 120_000);

    it.runIf(bindMounts)('native-runc: a census directory on another mount with no manifest path gives sandbox-required with no paths', async ctx => {
      requireExt4(ctx);
      const empty = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      await settle(empty);
      const { reply } = runVerifier({ route: 'native-runc', roleMounts: [] }, {
        namespace: `mount --bind ${JSON.stringify(empty)} ${JSON.stringify(path.join(root, 'extra'))}`,
      });
      expect(reply).toMatchObject({ contentCheck: 'sandbox-required', sandboxOnly: [] });
      expect(reply.records!.length).toBe(manifestPaths().length);
    }, 120_000);

    /**
     * A native-runc first pass in a held namespace with `source` bind-mounted on the census directory `extra`.
     * These tests need a user and mount namespace (`unshare -Urm`); without one they are reported as skipped.
     */
    async function censusMount(source: string, roleMounts: string[] = []) {
      const extra = path.join(root, 'extra');
      const held = await holdNamespace(`mount --bind ${JSON.stringify(source)} ${JSON.stringify(extra)}`);
      const first = runVerifier({ route: 'native-runc', roleMounts }, { enter: held.pid }).reply;
      expect(first).toMatchObject({ contentCheck: 'sandbox-required' });
      expect(sortBytewise(first.sandboxOnly!)).toEqual(sortBytewise(roleMounts));
      return {
        first,
        remount: (next: string) => held.run(`umount ${JSON.stringify(extra)} && mount --bind ${JSON.stringify(next)} ${JSON.stringify(extra)}`),
        finalPass: (options: RunOptions = {}) => runVerifier({
          route: 'native-runc', roleMounts, finalPass: true, records: first.records, census: first.census, publication: first.publication,
        }, { ...options, enter: held.pid }).reply,
        close: held.close,
      };
    }

    it.runIf(bindMounts)('native-runc final pass with no native records: an older directory mounted on the census entry between the passes gives unknown', async ctx => {
      requireExt4(ctx);
      const old = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      const other = fs.mkdtempSync(path.join(temp, 'extra-other-'));
      await settle(old, other);
      const census = await censusMount(old, fixturePaths);
      try {
        expect(census.first.records).toEqual([]);
        expect(census.finalPass()).toMatchObject({ contentCheck: 'match', route: 'native-runc' });
        census.remount(other);
        expect(census.finalPass()).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { census.close(); }
    }, 120_000);

    it.runIf(bindMounts)('native-runc final pass: an older directory mounted on the census entry during release validation gives unknown', async ctx => {
      requireExt4(ctx);
      const old = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      const other = fs.mkdtempSync(path.join(temp, 'extra-other-'));
      await settle(old, other);
      const census = await censusMount(old);
      try {
        expect(census.finalPass()).toMatchObject({ contentCheck: 'match', route: 'native-runc' });
        // Its ctime predates every first read, so only the entry's identity tells it from the mount the sandbox read.
        const earliest = census.first.records!.map(record => BigInt(record.readStartNs)).reduce((a, b) => (a < b ? a : b));
        expect(fs.statSync(other, { bigint: true }).ctimeNs).toBeLessThan(earliest);
        const extra = path.join(root, 'extra');
        const marker = path.join(temp, `census-release-${Date.now()}.log`);
        const hook = finalValidationHook(`census-release-${Date.now()}`, `
const before = String(fs.statSync(${JSON.stringify(extra)}).ino);
const remount = spawnSync('sh', ['-ec', 'umount "$1" && mount --bind "$2" "$1"', 'remount', ${JSON.stringify(extra)}, ${JSON.stringify(other)}]);
if (remount.status !== 0) throw new Error('remount failed: ' + remount.stderr);
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ before, after: String(fs.statSync(${JSON.stringify(extra)}).ino) }) + '\\n');`);
        const reply = census.finalPass({ preload: [hook] });
        const moved = fs.readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { before: string; after: string });
        expect(moved).toHaveLength(1);
        expect(moved[0]!.after).not.toBe(moved[0]!.before);
        expect(moved[0]!.after).toBe(String(fs.statSync(other).ino));
        expect(reply).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { census.close(); }
    }, 120_000);

    it.runIf(bindMounts)('native-runc final pass: a census mount older than the first read is tolerated, a mount of a newer directory gives unknown', async ctx => {
      requireExt4(ctx);
      const old = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      await settle(old);
      const census = await censusMount(old);
      try {
        expect(census.finalPass()).toMatchObject({ contentCheck: 'match', route: 'native-runc' });
        const late = fs.mkdtempSync(path.join(temp, 'extra-late-'));
        await settle(late);
        census.remount(late);
        expect(census.finalPass()).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { census.close(); }
    }, 120_000);

    it.runIf(bindMounts)('native-runc final pass: a directory made before the first read and mounted between the passes gives unknown', async ctx => {
      requireExt4(ctx);
      const old = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      const other = fs.mkdtempSync(path.join(temp, 'extra-other-'));
      await settle(old, other);
      const census = await censusMount(old);
      try {
        // Its ctime predates the first read, so only the entry's identity tells it from the mount the sandbox read.
        census.remount(other);
        expect(census.finalPass()).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { census.close(); }
    }, 120_000);

    it.runIf(bindMounts)('native-runc final pass: a census mount whose directory changes after the first read gives unknown', async ctx => {
      requireExt4(ctx);
      const old = fs.mkdtempSync(path.join(temp, 'extra-copy-'));
      await settle(old);
      const census = await censusMount(old);
      try {
        // The same mount and inode; only the directory's ctime shows the entry the sandbox may not have seen.
        fs.writeFileSync(path.join(old, 'added.ts'), 'export const added = 1;\n');
        await settle(old);
        expect(census.finalPass()).toMatchObject({ contentCheck: 'unknown', unreadable: ['extra'], route: 'native-runc' });
      } finally { census.close(); }
    }, 120_000);

    it.runIf(bindMounts)('microvm: a manifest path across a bind mount gives match with the mount recorded', async ctx => {
      requireExt4(ctx);
      const copy = copyOf('mnt');
      await settle(copy);
      const log = spyLog('microvm-mount');
      const { reply } = runVerifier({ route: 'microvm' }, {
        namespace: `mount --bind ${JSON.stringify(copy)} ${JSON.stringify(path.join(root, 'mnt'))}`, preload: [spy], log: log.file,
      });
      expect(reply).toMatchObject({ contentCheck: 'match', route: 'microvm' });
      const walk = log.events().find(event => event.walk === 'mnt/inner.ts');
      expect(walk?.crossed).toBe(true);
      const mounts = new Set([...walk!.receipt!.matchAll(/m(\d+)/g)].map(found => found[1]));
      expect(mounts.size).toBeGreaterThan(1);
      expect(mounts.has(walk!.rootMount)).toBe(true);
    }, 120_000);

    it.runIf(bindMounts)('microvm: a remount of a same-content copy between the first read and the final pass gives unknown', async ctx => {
      requireExt4(ctx);
      const copy = copyOf('mnt');
      const second = copyOf('mnt');
      await settle(copy, second);
      const mountPoint = path.join(root, 'mnt');
      const hook = finalValidationHook('remount', `
const remount = spawnSync('sh', ['-ec', 'umount "$1" && mount --bind "$2" "$1"', 'remount', ${JSON.stringify(mountPoint)}, ${JSON.stringify(second)}]);
if (remount.status !== 0) throw new Error('remount failed: ' + remount.stderr);`);
      const { reply } = runVerifier({ route: 'microvm' }, {
        namespace: `mount --bind ${JSON.stringify(copy)} ${JSON.stringify(mountPoint)}`, preload: [hook],
      });
      expect(reply).toMatchObject({ contentCheck: 'unknown' });
      expect(reply.unreadable).toContain('mnt/inner.ts');
    }, 120_000);

    /** A user and mount namespace that outlives one verifier run, so several runs see the same mounts. */
    async function holdNamespace(setup: string) {
      const child = spawn('unshare', ['-Urm', 'sh', '-ec', `${setup}\necho ready\nexec sleep 300`],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      const ready = Promise.withResolvers<void>();
      child.stdout!.on('data', (data: Buffer) => { if (data.toString().includes('ready')) ready.resolve(); });
      child.once('exit', code => ready.reject(new Error(`held namespace exited with ${code}`)));
      await ready.promise;
      return {
        pid: child.pid!,
        run(script: string) {
          const result = spawnSync('nsenter', ['-t', String(child.pid), '-U', '-m', '--preserve-credentials', 'sh', '-ec', script],
            { encoding: 'utf8' });
          if (result.status !== 0) throw new Error(`held namespace command failed: ${result.stderr}`);
        },
        close: () => child.kill('SIGKILL'),
      };
    }

    it.runIf(bindMounts)('native-runc: file-only and directory-only role binds that only the role sees go to sandboxOnly', async ctx => {
      requireExt4(ctx);
      const directory = copyOf('sub');
      const file = path.join(directory, 'role.ts');
      await settle(directory);
      for (const [target, source, roleMounts] of [
        [path.join(root, 'sub'), directory, ['sub']],
        [path.join(root, 'sub', 'role.ts'), file, ['sub/role.ts']],
      ] as Array<[string, string, string[]]>) {
        const role = await holdNamespace(`mount --bind ${JSON.stringify(source)} ${JSON.stringify(target)}`);
        try {
          expect(runVerifier({ route: 'native-runc', roleMounts: [] }).reply.contentCheck).toBe('match');
          expect(runVerifier({ route: 'native-runc', roleMounts }).reply).toMatchObject({
            contentCheck: 'sandbox-required', sandboxOnly: ['sub/role.ts'],
          });
        } finally { role.close(); }
      }
    }, 120_000);
  });
});
