import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const censusWorker = fileURLToPath(new URL('./file-difference-census.mjs', import.meta.url));

export const pinned = {
  'github.com/cybermonklabs/legion': ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', '854c264ee3aa8477c7c4077acd9e76796c06094d'],
};

// Public source names Agent Infrastructure but holds none of its commits or sample digests
// (decision O1, ruling 212). The session supplies them in the JSON file that
// CODEGRAPH_PRIVATE_PINS names, keyed by repository:
//   {"REPO": {"from": SHA, "to": SHA,
//     "manifest": {"base": SHA, "historySha256": SHA256, "sha256": SHA256, "old": {"base": SHA, "sha256": SHA256}}}}
// `manifest` is the repository's entry in the form of samples/manifest.json. A repository public source marks as
// privately pinned (Agent Infrastructure) needs it. Another repository that public source does not pin may give only
// "from" and "to": the codegraph rehearsal pins its public canary commit this way (INFRA-6812 lead decision D8), and
// asking for its c-r9 sample is a typed UNKNOWN.
export const privatePinsVariable = 'CODEGRAPH_PRIVATE_PINS';
const privatelyPinned = new Set(['github.com/theorem-labs/agent-infra']);

// A private pin the run needs is missing or unusable: the result is UNKNOWN, never a skip.
export class PrivatePinsUnknown extends Error {
  constructor(message) {
    super(`UNKNOWN: ${message}`);
    this.name = 'PrivatePinsUnknown';
    this.code = 'PRIVATE_PINS_UNKNOWN';
  }
}

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasKeys = (value, keys) => isRecord(value) && Object.keys(value).sort().join() === keys.join();
const isCommit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Reads the private pins file. Refusals name the variable, keys and repositories, never a value.
export function privatePins(env = process.env) {
  const file = env[privatePinsVariable];
  if (!file) return {};
  let pins;
  try {
    pins = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new PrivatePinsUnknown(`${privatePinsVariable} does not name a readable JSON file`);
  }
  if (!isRecord(pins) || !Object.keys(pins).length) {
    throw new PrivatePinsUnknown(`${privatePinsVariable} must name a JSON object keyed by repository`);
  }
  for (const [repo, entry] of Object.entries(pins)) {
    if (Object.hasOwn(pinned, repo)) {
      throw new PrivatePinsUnknown(`${privatePinsVariable} pins ${repo}, which public source already pins`);
    }
    const manifest = entry?.manifest;
    const withManifest = privatelyPinned.has(repo) || (isRecord(entry) && Object.hasOwn(entry, 'manifest'));
    if (!(hasKeys(entry, withManifest ? ['from', 'manifest', 'to'] : ['from', 'to']) && isCommit(entry.from) && isCommit(entry.to) &&
      (!withManifest || (hasKeys(manifest, ['base', 'historySha256', 'old', 'sha256']) && isCommit(manifest.base) &&
      isDigest(manifest.historySha256) && isDigest(manifest.sha256) &&
      hasKeys(manifest.old, ['base', 'sha256']) && isCommit(manifest.old.base) && isDigest(manifest.old.sha256))))) {
      throw new PrivatePinsUnknown(`${privatePinsVariable}: ${repo} needs only "from" and "to" (40-hex commits) and "manifest" `
        + '{"base", "historySha256", "sha256", "old": {"base", "sha256"}} (40-hex commits, 64-hex digests); '
        + `"manifest" may be left out only for a repository other than ${[...privatelyPinned].join(', ')}`);
    }
  }
  return pins;
}

function missingPins(repo, env) {
  return new PrivatePinsUnknown(env[privatePinsVariable]
    ? `the file ${privatePinsVariable} names holds no pins for ${repo}`
    : `${repo} is pinned privately; set ${privatePinsVariable} to the session's pins file`);
}

// The [from, to] pair of a repository: public, or from the private pins file.
export function pinnedPair(repo, env = process.env) {
  const pins = privatePins(env);
  if (Object.hasOwn(pinned, repo)) return pinned[repo];
  if (Object.hasOwn(pins, repo)) return [pins[repo].from, pins[repo].to];
  if (privatelyPinned.has(repo)) throw missingPins(repo, env);
  return undefined;
}

// The c-r9 sample manifest entry of a repository: public, or from the private pins file.
export function sampleManifestEntry(repo, publicEntries = {}, env = process.env) {
  const pins = privatePins(env);
  const isPublic = Object.hasOwn(publicEntries, repo);
  if (Object.hasOwn(pins, repo)) {
    if (isPublic) throw new PrivatePinsUnknown(`${privatePinsVariable} pins ${repo}, which samples/manifest.json already holds`);
    if (!Object.hasOwn(pins[repo], 'manifest')) {
      throw new PrivatePinsUnknown(`the file ${privatePinsVariable} names holds no c-r9 sample manifest for ${repo}`);
    }
    return pins[repo].manifest;
  }
  if (isPublic) return publicEntries[repo];
  if (privatelyPinned.has(repo)) throw missingPins(repo, env);
  return undefined;
}

export function sourcePath(path) {
  assert(typeof path === 'string' && path && !path.startsWith('/') && !path.startsWith('-') &&
    posix.normalize(path) === path && path.split('/').every(part => part && part !== '..' && part !== '.git') &&
    !path.startsWith('.codegraph'), 'invalid fixture source path');
  return path;
}

function requireCommit(git, sha) {
  assert.match(sha ?? '', /^[a-f0-9]{40}$/, 'UNKNOWN: fixture requires a pinned commit SHA');
  assert.equal(git('rev-parse', '--verify', `${sha}^{commit}`), sha);
  return sha;
}

function pullRequestPaths(pr, git) {
  const paths = git('diff', '--no-renames', '--name-only', '-z', pr.parent, pr.merge).split('\0').filter(Boolean);
  assert(paths.length, `UNKNOWN: pull request ${pr.number} has no changed paths`);
  return paths;
}

export function fullScenario(scenario, git, from) {
  requireCommit(git, from);
  assert(Array.isArray(scenario.pullRequests) && scenario.pullRequests.length === 5,
    'UNKNOWN: c-r1 requires five real merged pull requests');
  assert.equal(new Set(scenario.pullRequests.map(pr => pr.number)).size, 5, 'UNKNOWN: need five distinct pull requests');
  for (const pr of scenario.pullRequests) {
    assert(Number.isSafeInteger(pr.number) && pr.number > 0, 'invalid pull request number');
    assert.equal(git('rev-parse', `${requireCommit(git, pr.merge)}^1`), requireCommit(git, pr.parent),
      'pull request parent must be first parent of merge');
    const paths = pullRequestPaths(pr, git);
    const raw = git('--literal-pathspecs', 'diff', '--no-renames', '--no-abbrev', '--raw', '-z', from, pr.merge, '--', ...paths)
      .split('\0').filter(Boolean);
    // A real PR can still be a no-op transplant when the pinned base already
    // has its changes. Catch that before building either full index.
    assert(raw.some((record, index) => {
      if (index % 2) return false;
      const [, , before, after] = record.split(' ');
      return before !== after;
    }), `UNKNOWN: pull request ${pr.number} has no file content changes at the pinned base`);
  }
  sourcePath(scenario.highFanIn);
  assert(Array.isArray(scenario.samples) && scenario.samples.length &&
    ['changed', 'caller', 'third-file', 'unchanged'].every(role => scenario.samples.some(sample => sample.role === role)),
  'UNKNOWN: fixed samples must cover changed, caller, third-file and unchanged symbols');
  return scenario;
}

export function performanceRevisions(git, from, measureFirst, syncGeneration) {
  if (syncGeneration === 'newest') return {};
  const seconds = Number(git('show', '-s', '--format=%ct', requireCommit(git, from)));
  assert(Number.isSafeInteger(seconds) && seconds > 0, 'UNKNOWN: no first-parent fixture timestamp');
  function earlier(delta) {
    const sha = git('rev-list', '--first-parent', '-1', `--before=@${seconds - delta}`, from);
    assert(sha && sha !== from, `UNKNOWN: missing first-parent history at ${delta} seconds before ${from}`);
    return requireCommit(git, sha);
  }
  return {
    ...(syncGeneration ? {} : { delta: earlier(900) }),
    ...(measureFirst ? {} : { old: earlier(86400) }),
  };
}

export function fileDifferences(baseFiles, checkoutDb, schema = 'main') {
  assert(['main', 'temp'].includes(schema));
  assert(baseFiles.length > 0, 'UNKNOWN: base manifest enumerated no indexed files');
  const remaining = new Map(baseFiles.map(({ path, contentHash }) => [path, contentHash]));
  assert.equal(remaining.size, baseFiles.length, 'duplicate base file path');
  const result = new Map();
  let count = 0;
  for (const { path, content_hash } of checkoutDb.prepare(`SELECT path, content_hash FROM ${schema}.files ORDER BY path`).iterate()) {
    count++;
    assert(typeof content_hash === 'string' && content_hash, `UNKNOWN: missing content hash for ${path}`);
    if (!remaining.has(path)) result.set(path, 'A');
    else if (remaining.get(path) !== content_hash) result.set(path, 'M');
    remaining.delete(path);
  }
  assert(count > 0, 'UNKNOWN: checkout enumerated no indexed files');
  for (const path of remaining.keys()) result.set(path, 'D');
  return result;
}

export function freshFileDifferenceCensus({ cli, dist }, base, freshDatabasePath, freshArm) {
  assert(freshArm?.cwd && freshArm.env, 'UNKNOWN: fresh census requires the candidate index arm');
  const bundle = dist ?? join(dirname(dirname(cli)), 'lib', 'dist');
  // Framework detection can run Git. Use the same checkout and environment
  // as the candidate index so the harness's Git configuration cannot leak in.
  const result = spawnSync(process.execPath, [censusWorker, bundle, freshDatabasePath, base.database], {
    cwd: freshArm.cwd, env: freshArm.env, input: JSON.stringify(base.manifest.files),
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  });
  const label = `fresh difference census for ${freshDatabasePath} against ${base.database}`;
  if (result.error) throw new Error(`${label}: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`${label}: exited ${result.status ?? result.signal}\n${result.stderr}${result.stdout}`);
  try {
    const { content, effective } = JSON.parse(result.stdout);
    return { content: new Map(content), effective: new Map(effective) };
  } catch (error) {
    throw new Error(`${label}: invalid census output\n${result.stderr}${result.stdout.slice(0, 1000)}`, { cause: error });
  }
}

export function editableFiles(manifest, checkout, branchFiles = null) {
  const paths = manifest.files.flatMap(({ path }) => {
    if (!/\.(?:js|jsx|ts|tsx|go|rs|java|c|h|cpp|cs|swift|kt|py|rb)$/.test(path) ||
      (branchFiles && !branchFiles.has(path))) return [];
    const file = join(checkout, sourcePath(path));
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file ? [path] : [];
  });
  assert(paths.length >= 100, 'UNKNOWN: fewer than 100 editable indexed source paths');
  return paths;
}

export function applyEdits(checkout, paths, value = 'changed') {
  assert(paths.length && new Set(paths).size === paths.length, 'UNKNOWN: edits lack a nonempty unique population');
  for (const path of paths) {
    const file = join(checkout, sourcePath(path));
    assert(lstatSync(file).isFile() && realpathSync(file) === file, `refusing to mutate aliased fixture path ${path}`);
    appendFileSync(file, `\n${/\.(?:py|rb)$/.test(path) ? '#' : '//'} shared graph fixture ${value}\n`);
  }
}

export function transplantPullRequest(pr, checkout, git, blob) {
  return writeRevisionPaths(pr.merge, pullRequestPaths(pr, git), checkout, git, blob);
}

// Removes a directory that holds only directories. Anything else in it is not
// part of the listed revision paths, so the caller is refused.
function removeEmptyTree(dir, pathname) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = posix.join(pathname, entry.name);
    assert(entry.isDirectory(), `refusing to replace a directory that still holds ${name} with a file`);
    removeEmptyTree(join(dir, entry.name), name);
  }
  rmdirSync(dir);
}

export function writeRevisionPaths(revision, names, checkout, git, blob) {
  if (!names.length) return names;
  const entries = new Map(git('--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', revision, '--', ...names).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    return [row.slice(tab + 1), row.slice(0, tab).split(' ')];
  }));
  // join() normalizes each path, so the walk compares with the normalized root:
  // a root spelled with a trailing slash or .. would never be met.
  const root = resolve(checkout);
  const localPath = (pathname) => {
    const path = join(root, sourcePath(pathname));
    for (let dir = dirname(path); dir !== root; dir = dirname(dir)) {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      assert(!entry?.isSymbolicLink(), `refusing to copy through a symlink: ${pathname}`);
    }
    return path;
  };
  for (const pathname of names) {
    const path = localPath(pathname);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) rmSync(path);
  }
  for (const pathname of names) {
    const entry = entries.get(pathname);
    if (!entry) continue;
    const path = localPath(pathname);
    const [mode, type, oid] = entry;
    assert.equal(type, 'blob', `UNKNOWN: fixture revision ${revision} contains a Git submodule at ${pathname}`);
    // The files listed under a directory the revision replaces with a file are gone by now.
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) removeEmptyTree(path, pathname);
    mkdirSync(dirname(path), { recursive: true });
    const data = blob(oid);
    if (mode === '120000') symlinkSync(data, path);
    else {
      writeFileSync(path, data, { flag: 'wx' });
      chmodSync(path, mode === '100755' ? 0o755 : 0o644);
    }
  }
  const stage = names.filter(path => entries.has(path) || git('--literal-pathspecs', 'ls-files', '-z', '--', path));
  if (stage.length) git('--literal-pathspecs', 'add', '-f', '-A', '--', ...stage);
  return names;
}
